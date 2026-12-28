import { DEFAULTS, haversineMeters, IMPACT, versionBefore } from "@hearth/shared"
import { and, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm"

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
 * for an answer, after several seconds of aftermath, and a locked phone may
 * decide late.
 */
const JOLT_FROM_MS = 90_000
const JOLT_TO_MS = 20_000
/** The same doubted incident sent again, by a phone that lost the reply. */
const SAME_INCIDENT_MS = 10 * 60 * 1000

/**
 * An incident from an app too old to have checked it against GPS, which the
 * family is asked to look into rather than alarmed about. Null when the alarm
 * should go out, because the app is new enough, an alert is already open, or
 * the fixes agree there was a vehicle at speed that then stopped somewhere
 * other than a place they go to.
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

  const recent = await db
    .select()
    .from(sosAlerts)
    .where(
      and(
        eq(sosAlerts.userId, input.userId),
        eq(sosAlerts.circleId, input.circleId),
        or(
          isNull(sosAlerts.resolvedAt),
          and(
            eq(sosAlerts.reason, "incident"),
            gt(sosAlerts.startedAt, new Date(now.getTime() - SAME_INCIDENT_MS)),
          ),
        ),
      ),
    )
  // Somebody who pressed SOS themselves is past doubting.
  if (recent.some((row) => !row.resolvedAt && row.reason === "sos")) return null
  if (await crashedAtSpeed(db, input.userId, now)) return null
  const again = recent.find((row) => row.resolvedAt)
  if (again) return again

  const targets = await db
    .select({ circleId: circleMembers.circleId, settings: circles.settings })
    .from(circleMembers)
    .innerJoin(circles, eq(circles.id, circleMembers.circleId))
    .where(eq(circleMembers.userId, input.userId))
  const circleIds = targets
    .filter((row) => row.circleId === input.circleId || row.settings.incidentDetection)
    .map((row) => row.circleId)
  const rows = await db
    .insert(sosAlerts)
    .values(
      circleIds.map((circleId) => ({
        circleId,
        userId: input.userId,
        note: input.note,
        reason: "incident" as const,
        resolvedAt: now,
      })),
    )
    .returning()

  const name = await nameOf(db, input.userId)
  for (const row of rows) {
    await recordEvent(db, {
      circleId: row.circleId,
      type: "possible_incident",
      actorUserId: input.userId,
      payload: { at: now.toISOString() },
      summary: `${name}'s phone felt a knock and got no answer`,
      notify: {
        title: `Check on ${name}`,
        body: "Their phone felt a knock and got no answer. It wasn't seen driving, so it was most likely dropped.",
        channel: "alerts",
      },
    })
  }
  return rows.find((row) => row.circleId === input.circleId) ?? null
}

async function crashedAtSpeed(db: Database, userId: string, now: Date): Promise<boolean> {
  const fixes = await db
    .select({
      recordedAt: locationPoints.recordedAt,
      lat: locationPoints.lat,
      lon: locationPoints.lon,
      speedMps: locationPoints.speedMps,
    })
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        gt(locationPoints.recordedAt, new Date(now.getTime() - JOLT_FROM_MS)),
        sql`coalesce(${locationPoints.accuracyMeters}, 0) <= ${IMPACT.speedAccuracyMeters}`,
      ),
    )
    .orderBy(locationPoints.recordedAt)
  const cut = now.getTime() - JOLT_TO_MS
  const before = fixes.filter((fix) => fix.recordedAt.getTime() <= cut)
  const after = fixes.filter((fix) => fix.recordedAt.getTime() > cut)
  if (!before.some((fix) => (fix.speedMps ?? 0) >= IMPACT.drivingSpeedMps)) return false
  if (after.some((fix) => (fix.speedMps ?? 0) >= IMPACT.droveOnSpeedMps)) return false

  // Pulling up at a place the family named is what those places are for.
  const last = fixes[fixes.length - 1]!
  const named = await db
    .select({ lat: places.lat, lon: places.lon, radiusMeters: places.radiusMeters })
    .from(places)
    .innerJoin(circleMembers, eq(circleMembers.circleId, places.circleId))
    .where(eq(circleMembers.userId, userId))
  return !named.some(
    (place) =>
      haversineMeters(place, last) <= place.radiusMeters + DEFAULTS.geofenceExitBufferMeters,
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
/** Further than a phone carried around the wreck. */
const WALKED_METERS = 100
/** One walking label is a guess, and this many inside ten minutes is a walk. */
const WALKING_FIXES = 3
const WALK_LOOKBACK_HOURS = 6

/**
 * Closes crash alerts whose person has plainly gone back to their day. That
 * is walking about away from where it happened, or arriving and staying at a
 * place the family named. Being driven somewhere is not enough, because an ambulance
 * does that, and neither is time passing. A phone that says nothing after a
 * crash is the one case the alert is for, so without a sign it stays open.
 */
export async function closeSettledCrashAlerts(db: Database, now = new Date()): Promise<number> {
  const settled = (await db.execute(sql`
    select a.id from sos_alerts a
    where a.resolved_at is null and a.reason = 'incident'
      and a.started_at < ${now.toISOString()}::timestamptz - make_interval(mins => ${SETTLED_AFTER_MINUTES})
      and (
        exists (
          select 1 from place_memberships m
          where m.user_id = a.user_id and m.is_inside
            and m.since > a.started_at + make_interval(mins => ${SETTLED_AFTER_MINUTES})
            and m.since < ${now.toISOString()}::timestamptz - make_interval(mins => ${STAYED_MINUTES})
        )
        or exists (
          select 1 from (
            select p.lat, p.lon from location_points p
            where p.user_id = a.user_id and p.recorded_at <= a.started_at
            order by p.recorded_at desc limit 1
          ) crash
          join lateral (
            select count(*) over (
              order by w.recorded_at range between interval '10 minutes' preceding and current row
            ) as steps
            from location_points w
            where w.user_id = a.user_id and w.activity = 'walking' and w.accuracy_meters <= 50
              and w.recorded_at > greatest(
                a.started_at + make_interval(mins => ${SETTLED_AFTER_MINUTES}),
                ${now.toISOString()}::timestamptz - make_interval(hours => ${WALK_LOOKBACK_HOURS})
              )
              and 12742000 * asin(least(1, sqrt(
                power(sin(radians(w.lat - crash.lat) / 2), 2)
                + cos(radians(w.lat)) * cos(radians(crash.lat))
                  * power(sin(radians(w.lon - crash.lon) / 2), 2)
              ))) > ${WALKED_METERS}
          ) walk on walk.steps >= ${WALKING_FIXES}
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
    const members = await db
      .select({ circleId: circleMembers.circleId, userId: circleMembers.userId })
      .from(circleMembers)
      .where(
        inArray(
          circleMembers.circleId,
          theirs.map((row) => row.circleId),
        ),
      )
    const notices = assignRecipients(theirs, members, new Set())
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
