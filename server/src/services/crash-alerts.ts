import { DEFAULTS, haversineMeters, IMPACT, versionBefore } from "@hearth/shared"
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm"

import type { Database } from "../db/client"
import {
  circleMembers,
  circles,
  locationPoints,
  places,
  sessions,
  sosAlerts,
  users,
} from "../db/schema"
import { circleTopic } from "../lib/bus"
import { getBus } from "../runtime"
import { recordEvent } from "./feed"
import { effectiveSharingState } from "./presence"
import { enqueuePush } from "./push"
import { assignRecipients, type SosAlertRow } from "./sos"

/**
 * What the server does about an alert a phone raised by itself. Two months of
 * one family's phones raised twenty and every one was false. Left open, they
 * stood for up to a month.
 */

/** The first app whose detector asks GPS whether there was a vehicle at speed. */
const ASKS_GPS_SINCE = "1.3.3"

/**
 * Where the jolt can be, back from the request. Those apps wait half a minute
 * for an answer, after several seconds of aftermath.
 */
const JOLT_FROM_MS = 90_000
const JOLT_TO_MS = 20_000
/** Fixes it takes across that stretch before the server knows better than the phone. */
const WITNESSES = 3
/**
 * A fix that took longer than this to arrive came from a phone short of
 * signal, whose alarm may be about a crash minutes ago.
 */
const PROMPT_MS = 30_000
/** The same incident sent again, by a phone that lost the reply. */
const SAME_INCIDENT_MS = 10 * 60 * 1000
/** An alarm this recent is the one a phone is still asking about. */
const SAME_ALARM_MS = 60 * 60 * 1000
/** A place drawn round a whole town says nothing about where a car stopped. */
const PLACE_RADIUS_CAP_METERS = 200

/**
 * An incident from an app too old to have checked it against GPS, which the
 * family is asked to look into rather than alarmed about. Null means the alarm
 * goes out, and that is the answer whenever the server is not sure. It takes
 * fixes that cover the jolt, came in as they were taken, and show no vehicle
 * at speed. Missing fixes are what a real crash leaves behind too.
 *
 * It answers with an alert that is already closed, since the app waits for
 * one and would otherwise ask again until it got it.
 */
export async function doubtedIncident(
  db: Database,
  input: { userId: string; sessionId: string; circleId: string; note: string | null },
  now: Date,
): Promise<SosAlertRow | null> {
  const [session] = await db
    .select({ appVersion: sessions.appVersion })
    .from(sessions)
    .where(eq(sessions.id, input.sessionId))
    .limit(1)
  if (!versionBefore(session?.appVersion, ASKS_GPS_SINCE)) return null
  if (!(await seenNotCrashing(db, input.userId, now))) return null

  const { rows, repeated } = await db.transaction(async (tx) => {
    // The same lock a raise takes, so two copies of one request queue here.
    const targets = (
      await tx
        .select({
          circleId: circleMembers.circleId,
          settings: circles.settings,
          sharingState: circleMembers.sharingState,
          pausedUntil: circleMembers.pausedUntil,
          resumeToState: circleMembers.resumeToState,
        })
        .from(circleMembers)
        .innerJoin(circles, eq(circles.id, circleMembers.circleId))
        .where(eq(circleMembers.userId, input.userId))
        .orderBy(asc(circleMembers.circleId))
        .for("update", { of: circleMembers })
    ).filter((row) => row.circleId === input.circleId || row.settings.incidentDetection)
    // Only an alarm gets through to a circle sharing is turned down in, and
    // doubt is no reason to leave one uninformed.
    const heard = targets.every(
      (row) =>
        effectiveSharingState(row.sharingState, row.pausedUntil, now, row.resumeToState) ===
        "precise",
    )
    if (!heard) return { rows: [], repeated: false }

    const recent = await tx
      .select()
      .from(sosAlerts)
      .where(
        and(
          eq(sosAlerts.userId, input.userId),
          or(
            and(isNull(sosAlerts.resolvedAt), eq(sosAlerts.reason, "sos")),
            gt(sosAlerts.startedAt, new Date(now.getTime() - SAME_ALARM_MS)),
          ),
        ),
      )
    // An alarm that has gone out is not then talked down by its own retry.
    if (recent.some((row) => !row.resolvedAt)) return { rows: [], repeated: false }
    const again = recent.filter(
      (row) =>
        row.reason === "incident" && now.getTime() - row.startedAt.getTime() < SAME_INCIDENT_MS,
    )
    if (again.length > 0) return { rows: again, repeated: true }
    return {
      rows: await tx
        .insert(sosAlerts)
        .values(
          targets.map((row) => ({
            circleId: row.circleId,
            userId: input.userId,
            note: input.note,
            reason: "incident" as const,
            resolvedAt: now,
          })),
        )
        .returning(),
      repeated: false,
    }
  })
  const answer = rows.find((row) => row.circleId === input.circleId) ?? null
  if (repeated || !answer) return answer

  const name = await nameOf(db, input.userId)
  const notices = assignRecipients(rows, await membersOf(db, rows), new Set([input.userId]))
  for (const row of rows) {
    await recordEvent(db, {
      circleId: row.circleId,
      type: "possible_incident",
      actorUserId: input.userId,
      payload: { at: now.toISOString() },
      summary: `${name}'s phone felt a jolt it took for a crash`,
      notify: {
        title: `Check on ${name}`,
        body: "Their phone felt a jolt it took for a crash. It wasn't seen driving, so it may only have been dropped. Give them a call.",
        channel: "alerts",
        onlyUserIds: notices.get(row.id) ?? [],
      },
    })
  }
  return answer
}

async function membersOf(db: Database, rows: SosAlertRow[]) {
  return db
    .select({ circleId: circleMembers.circleId, userId: circleMembers.userId })
    .from(circleMembers)
    .where(
      inArray(
        circleMembers.circleId,
        rows.map((row) => row.circleId),
      ),
    )
}

/** Whether the fixes say, rather than fail to say, that no vehicle stopped dead. */
async function seenNotCrashing(db: Database, userId: string, now: Date): Promise<boolean> {
  const fixes = await db
    .select({
      recordedAt: locationPoints.recordedAt,
      receivedAt: locationPoints.receivedAt,
      lat: locationPoints.lat,
      lon: locationPoints.lon,
      speedMps: locationPoints.speedMps,
    })
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        gt(locationPoints.recordedAt, new Date(now.getTime() - JOLT_FROM_MS)),
        isNotNull(locationPoints.speedMps),
        lte(locationPoints.accuracyMeters, IMPACT.speedAccuracyMeters),
      ),
    )
    .orderBy(locationPoints.recordedAt)
  const cut = now.getTime() - JOLT_TO_MS
  const during = fixes.filter((fix) => fix.recordedAt.getTime() <= cut)
  const prompt = during.filter(
    (fix) => fix.receivedAt.getTime() - fix.recordedAt.getTime() <= PROMPT_MS,
  )
  if (prompt.length < WITNESSES) return false
  if (!during.some((fix) => fix.speedMps! >= IMPACT.drivingSpeedMps)) return true
  const after = fixes.filter((fix) => fix.recordedAt.getTime() > cut)
  if (after.some((fix) => fix.speedMps! >= IMPACT.droveOnSpeedMps)) return true

  // At speed and then still, which is a crash or pulling up at a place the
  // family named, and those are what a place is for.
  const last = fixes[fixes.length - 1]!
  const named = await db
    .select({ lat: places.lat, lon: places.lon, radiusMeters: places.radiusMeters })
    .from(places)
    .innerJoin(circleMembers, eq(circleMembers.circleId, places.circleId))
    .where(eq(circleMembers.userId, userId))
  return named.some(
    (place) =>
      haversineMeters(place, last) <=
      Math.min(place.radiusMeters, PLACE_RADIUS_CAP_METERS) + DEFAULTS.geofenceExitBufferMeters,
  )
}

async function nameOf(db: Database, userId: string): Promise<string> {
  const [row] = await db
    .select({ displayName: users.displayName })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return row?.displayName.replace(/\s+/g, " ").trim() || "Someone"
}

/** What follows sooner than this may still be the crash itself. */
const SETTLED_AFTER_MINUTES = 10
/** An ambulance on its way past the house is inside its fence for a moment too. */
const STAYED_MINUTES = 5
/** A place this near is where it happened, or as good as. */
const PLACE_AWAY_METERS = 300
/** Further than a phone carried around the wreck. */
const WALKED_METERS = 100
/** One walking label is a guess, and this many inside ten minutes is a walk. */
const WALKING_FIXES = 3
const WALK_LOOKBACK_HOURS = 6
/** Slower than this is somebody on foot or standing. */
const AT_REST_MPS = 2

const metersBetween = (a: SQL, b: SQL) => sql`(12742000 * asin(least(1, sqrt(
  power(sin(radians(${a}.lat - ${b}.lat) / 2), 2)
  + cos(radians(${a}.lat)) * cos(radians(${b}.lat)) * power(sin(radians(${a}.lon - ${b}.lon) / 2), 2)
))))`

/**
 * Closes crash alerts whose person has plainly gone back to their day. That
 * is walking about away from where it happened, or being at a place the family
 * named, somewhere else, and still there on foot five minutes on. Being driven
 * somewhere is not enough, because an ambulance does that, and neither is time
 * passing. A phone that says nothing after a crash is the one case the alert
 * is for, so without a sign it stays open. It also stays open where no sharp
 * fix says where the crash was, since then nothing says they left it, and in
 * a circle sharing was turned down in since, which is not to be told.
 */
export async function closeSettledCrashAlerts(db: Database, now = new Date()): Promise<number> {
  const at = sql`${now.toISOString()}::timestamptz`
  const c = sql.raw("crash")
  const settled = (await db.execute(sql`
    select a.id from sos_alerts a
    join circle_members cm on cm.circle_id = a.circle_id and cm.user_id = a.user_id
    join lateral (
      select p.lat, p.lon from location_points p
      where p.user_id = a.user_id and p.accuracy_meters <= 50
        and p.recorded_at between a.started_at - interval '2 minutes' and a.started_at + interval '2 minutes'
      order by abs(extract(epoch from p.recorded_at - a.started_at)) limit 1
    ) crash on true
    where a.resolved_at is null and a.reason = 'incident'
      and a.started_at < ${at} - make_interval(mins => ${SETTLED_AFTER_MINUTES})
      and cm.sharing_state = 'precise'
      and (cm.precise_since is null or cm.precise_since <= a.started_at + interval '1 minute')
      and (
        exists (
          select 1 from place_memberships m
          join places on places.id = m.place_id
          join lateral (
            select f.lat, f.lon, f.speed_mps, f.activity, f.recorded_at from location_points f
            where f.user_id = a.user_id and f.accuracy_meters <= ${DEFAULTS.coarseFixAccuracyMeters}
              and f.recorded_at <= ${at}
            order by f.recorded_at desc limit 1
          ) latest on true
          where m.user_id = a.user_id and m.is_inside
            and m.since > a.started_at + make_interval(mins => ${SETTLED_AFTER_MINUTES})
            and latest.recorded_at >= m.since + make_interval(mins => ${STAYED_MINUTES})
            and coalesce(latest.speed_mps, 0) < ${AT_REST_MPS}
            and coalesce(latest.activity, 'unknown') <> 'driving'
            and ${metersBetween(sql.raw("latest"), sql.raw("places"))}
              <= least(places.radius_meters, ${PLACE_RADIUS_CAP_METERS}) + ${DEFAULTS.geofenceExitBufferMeters}
            and ${metersBetween(sql.raw("latest"), c)} > ${PLACE_AWAY_METERS}
        )
        or exists (
          select 1 from (
            select count(*) over (
              order by w.recorded_at range between interval '10 minutes' preceding and current row
            ) as steps
            from location_points w
            where w.user_id = a.user_id and w.activity = 'walking' and w.accuracy_meters <= 50
              and w.recorded_at > greatest(
                a.started_at + make_interval(mins => ${SETTLED_AFTER_MINUTES}),
                ${at} - make_interval(hours => ${WALK_LOOKBACK_HOURS})
              )
              and ${metersBetween(sql.raw("w"), c)} > ${WALKED_METERS} + w.accuracy_meters
          ) walk where walk.steps >= ${WALKING_FIXES}
        )
      )
  `)) as unknown as Array<{ id: string }>
  if (settled.length === 0) return 0

  const closed = await db
    .update(sosAlerts)
    .set({ resolvedAt: now })
    .where(
      and(
        inArray(
          sosAlerts.id,
          settled.map((row) => row.id),
        ),
        isNull(sosAlerts.resolvedAt),
      ),
    )
    .returning()

  for (const userId of new Set(closed.map((row) => row.userId))) {
    const theirs = closed.filter((row) => row.userId === userId)
    const notices = assignRecipients(theirs, await membersOf(db, theirs), new Set())
    const name = await nameOf(db, userId)
    for (const row of theirs) {
      await recordEvent(db, {
        circleId: row.circleId,
        type: "sos_resolved",
        actorUserId: userId,
        payload: { alertId: row.id, automatic: true },
        summary: `${name}'s crash alert closed by itself. They've been out and about since`,
        notify: {
          title: "Crash alert closed",
          body: `${name} has been out and about since, so Hearth closed it.`,
          channel: "alerts",
          excludeActor: false,
          data: { alertId: row.id },
          onlyUserIds: notices.get(row.id) ?? [],
        },
      })
      await getBus()?.publish(circleTopic(row.circleId), {
        type: "sos",
        circleId: row.circleId,
        alertId: row.id,
        userId,
      })
    }
  }
  return closed.length
}

/** Asked half an hour in, a few more times that day, and then once a day. */
const REMIND_AFTER_MS = 30 * 60 * 1000
const REMIND_AGAIN_MS = 3 * 60 * 60 * 1000
const REMIND_DAILY_AFTER_MS = 12 * 60 * 60 * 1000
const REMIND_DAILY_MS = 24 * 60 * 60 * 1000

/** Asks whoever's phone raised a crash alert to say they are okay, while it stays open. */
export async function remindOpenCrashAlerts(db: Database, now = new Date()): Promise<number> {
  const ago = (ms: number) => new Date(now.getTime() - ms)
  const due = await db
    .update(sosAlerts)
    .set({ remindedAt: now })
    .where(
      and(
        isNull(sosAlerts.resolvedAt),
        eq(sosAlerts.reason, "incident"),
        lt(sosAlerts.startedAt, ago(REMIND_AFTER_MS)),
        or(
          isNull(sosAlerts.remindedAt),
          lt(sosAlerts.remindedAt, ago(REMIND_DAILY_MS)),
          and(
            gt(sosAlerts.startedAt, ago(REMIND_DAILY_AFTER_MS)),
            lt(sosAlerts.remindedAt, ago(REMIND_AGAIN_MS)),
          ),
        ),
      ),
    )
    .returning()
  const byUser = new Map(due.map((row) => [row.userId, row]))
  await enqueuePush(
    db,
    [...byUser.values()].map((row) => ({
      userId: row.userId,
      title: "Are you okay?",
      body: "Your phone thought you were in a crash and your family is still alerted. Open Hearth and tap I'm safe now.",
      channel: "alerts" as const,
      data: { type: "sos_reminder", alertId: row.id, circleId: row.circleId },
    })),
  )
  return byUser.size
}
