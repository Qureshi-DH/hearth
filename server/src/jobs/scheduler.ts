import {
  DEFAULTS,
  RECOMMENDED_APP_VERSION,
  batteryRanOut,
  versionBefore,
  type DeviceHealth,
  type FeedEvent,
} from "@hearth/shared"
import { and, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm"
import type { FastifyBaseLogger } from "fastify"

import { getSql, type Database } from "../db/client"
import { CONTROL_FRESH_MS, controlOpenSql, sendControl } from "../services/control"
import {
  circleMembers,
  circles,
  events,
  notificationOutbox,
  serverSettings,
  sessions,
  userPresence,
  users,
} from "../db/schema"
import type { AppConfig } from "../env"
import { getPushDriver } from "../runtime"
import { broadcastEvent, recordEvent } from "../services/feed"
import { phoneGroup } from "../services/notification-groups"
import {
  inACircle,
  pingDueAt,
  sharingSwitchedOffSql,
  silentPastCutoff,
} from "../services/reporting"
import {
  effectiveSharingState,
  preciseSinceOnLapse,
  sharingSwitchedOff,
} from "../services/presence"
import {
  checkPushReceipts,
  drainOutbox,
  enqueuePush,
  listenForOutbox,
  pruneOutbox,
  pushProviderFailedSince,
  requeueStuckSends,
  resolveCircleRecipients,
  type PushDriver,
} from "../services/push"
import { reseedPlaceMemberships } from "../services/geofence"
import { closeSettledCrashAlerts, remindOpenCrashAlerts } from "../services/crash-alerts"
import { getServerSettings } from "../services/settings"
import { detectTripsForUser, type PendingBroadcast } from "../services/trips"

export interface JobReport {
  prunedPoints: number
  prunedOutbox: number
  prunedSessions: number
  pushSent: number
  pushFailed: number
  pushSkipped: number
  deadTokensCleared: number
  tripsDetected: number
  offlineFlagged: number
  phonesWoken: number
  devicesReturned: number
  pausesResumed: number
  crashAlertsClosed: number
  updatesAsked: number
}

/**
 * A user's breadcrumbs are kept for as long as the most generous circle they
 * belong to asks for, capped by the server-wide maximum. Someone in no circle
 * at all falls back to the default window rather than being kept forever.
 */
async function pruneLocationHistory(db: Database, config: AppConfig): Promise<number> {
  // The ceiling an admin set through the API, not the one the process booted
  // with. Reading the env value here meant changing the cap from the app
  // persisted a number that then swept nothing.
  const settings = await getServerSettings(db)
  const ceilingDays = settings.maxHistoryRetentionDays ?? config.MAX_HISTORY_RETENTION_DAYS
  // Bounded batches. One unbounded DELETE over months of breadcrumbs holds
  // locks for minutes and starves everything queued behind it.
  const BATCH = 5000
  const MAX_BATCHES_PER_USER = 20

  // Resolve each household member's window here and sweep one user at a time.
  // Joining the window to the breadcrumbs instead puts the cutoff in the join
  // predicate, where it cannot be an index qual, so the planner seq-scans the
  // whole of location_points on every tick just to learn there is nothing old
  // enough to delete. Users are few, breadcrumbs are not.
  const windows = (await db.execute(sql`
    select
      u.id as user_id,
      least(
        coalesce(max((c.settings ->> 'historyRetentionDays')::int), ${DEFAULTS.historyRetentionDays}),
        ${ceilingDays}
      ) as days
    from users u
    left join circle_members cm on cm.user_id = u.id
    left join circles c on c.id = cm.circle_id
    group by u.id
  `)) as unknown as { user_id: string; days: number }[]

  let total = 0
  for (const row of windows) {
    // Budgeted per user rather than per tick. Shared, one account with years of
    // backlog absorbed the whole tick and everybody behind it in an unordered
    // result waited for it to drain.
    let batches = 0
    const cutoff = new Date(Date.now() - row.days * 24 * 60 * 60 * 1000)
    while (batches < MAX_BATCHES_PER_USER) {
      batches += 1
      const result = await db.execute(sql`
        delete from location_points
        where id in (
          select id
          from location_points
          where user_id = ${row.user_id}::uuid
            and recorded_at < ${cutoff.toISOString()}::timestamptz
          limit ${BATCH}
        )
      `)
      const deleted = readCount(result)
      total += deleted
      if (deleted < BATCH) break
    }
  }
  return total
}

/** Expired and long-revoked sessions are dead weight and a stale attack surface. */
async function pruneSessions(db: Database): Promise<number> {
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
  const deleted = await db
    .delete(sessions)
    .where(
      or(
        lt(sessions.expiresAt, new Date()),
        and(isNotNull(sessions.revokedAt), lt(sessions.revokedAt, cutoff)),
      ),
    )
    .returning({ id: sessions.id })
  return deleted.length
}

/**
 * Enough phones that most of them being quiet at the same moment is evidence
 * about the server rather than a coincidence between households.
 */
const OUTAGE_MIN_REPORTING = 8
/** How long a phone announced offline still counts towards an outage. */
const OUTAGE_WINDOW_HOURS = 6
/**
 * How long offline alerts wait after the push provider could last not be
 * reached, or after the sweep last held them for an outage. Long enough for
 * every phone to get through once the server's own connection is back. The
 * sweep asks each one again within its interval, and its queue goes with it.
 */
const PROVIDER_OUTAGE_HOLD_MS = 30 * 60 * 1000
/**
 * Where the sweep notes that it held its alerts. In the database rather than
 * in memory, so a restart or a quiet half hour of the provider does not lift
 * it the moment the first phone gets back.
 */
const OUTAGE_HOLD_KEY = "offline_alerts_held"

async function noteOutageHold(db: Database): Promise<void> {
  await db
    .insert(serverSettings)
    .values({ key: OUTAGE_HOLD_KEY, value: {}, updatedAt: sql`now()` })
    .onConflictDoUpdate({ target: serverSettings.key, set: { updatedAt: sql`now()` } })
}

async function outageHeldLately(db: Database): Promise<boolean> {
  const [row] = await db
    .select({ key: serverSettings.key })
    .from(serverSettings)
    .where(
      and(
        eq(serverSettings.key, OUTAGE_HOLD_KEY),
        gt(
          serverSettings.updatedAt,
          sql`now() - make_interval(secs => ${PROVIDER_OUTAGE_HOLD_MS / 1000})`,
        ),
      ),
    )
    .limit(1)
  return Boolean(row)
}

/**
 * One lost push is one lost push: FCM defers a data message in Doze, and
 * iOS keeps only the newest undelivered one. Two, an interval apart, is a
 * phone that is not there. The newest ask is not one of them, since it may
 * have gone out in this same tick and the phone not had a second for it.
 */
const UNANSWERED_WAKES_FOR_OFFLINE = 3

/** PING_MOVING_INTERVAL_SECONDS's own default, for a caller with no config to hand. */
const DEFAULT_MOVING_INTERVAL_MS = 2 * 60 * 1000

/**
 * Whether the phone can be reached by a silent push at all. The provider has
 * to carry one and the phone has to have registered for it. A phone that has
 * not reports only when its OS runs the app, and is judged on that.
 */
const wakeable = sql`exists (
  select 1 from ${sessions}
  where ${sessions.userId} = ${userPresence.userId}
    and ${sessions.revokedAt} is null
    and ${sessions.pushToken} is not null
    and ${sessions.pushProvider} = 'expo'
)`

/**
 * The phones' heartbeat. A phone keeps no location request of its own
 * between Live windows, which is what keeps the location indicator off and
 * the battery whole, so the server asks each one for a fix on its circle's
 * interval. Both OSes wake an app for a data-only push, Android even from
 * Doze. Every ask is counted, the count is what the offline sweep reads, and
 * any word from the phone starts it over. Only the expo provider can send one.
 */
export async function wakeQuietPhones(
  db: Database,
  driver: PushDriver | null,
  { movingIntervalMs = DEFAULT_MOVING_INTERVAL_MS }: { movingIntervalMs?: number } = {},
): Promise<number> {
  const canPush = driver?.provider === "expo"
  const now = new Date()
  const dueAt = pingDueAt(movingIntervalMs)
  const channelOpen = controlOpenSql(new Date(now.getTime() - CONTROL_FRESH_MS))
  // Due first, so a server holding more quiet phones than the batch works
  // through the ones whose ask is oldest overdue, and the phones in the slow
  // tail of a week-long silence do not crowd out the ones due now.
  const candidates = await db
    .select({ userId: userPresence.userId, wakeCount: userPresence.wakeCount })
    .from(userPresence)
    .innerJoin(users, eq(users.id, userPresence.userId))
    .where(
      and(
        eq(users.isActive, true),
        isNotNull(userPresence.recordedAt),
        inACircle,
        sql`not ${sharingSwitchedOffSql}`,
        // Over the channel when it has one open, by push when it can be pushed.
        canPush ? or(wakeable, channelOpen) : channelOpen,
        sql`${dueAt} <= ${now.toISOString()}::timestamptz`,
      ),
    )
    .orderBy(dueAt)
    .limit(200)

  let woken = 0
  for (const row of candidates) {
    await db.transaction(async (tx) => {
      // The count is the claim: two replicas ticking together both read the
      // same count and only one of them moves it.
      const claimed = await tx
        .update(userPresence)
        .set({ wakeRequestedAt: now, wakeCount: row.wakeCount + 1 })
        .where(and(eq(userPresence.userId, row.userId), eq(userPresence.wakeCount, row.wakeCount)))
        .returning({ userId: userPresence.userId })
      if (claimed.length === 0) return
      // Marked as the ping, which a phone the motion sensor has seen lying
      // still since its last fix answers with that fix, without location.
      // An ask somebody made, a page opened, wants a fresh one.
      const ask = { command: "wake", ping: true } as const
      if (await sendControl(tx as unknown as Database, row.userId, ask, now)) {
        woken += 1
        return
      }
      if (!canPush) return
      await enqueuePush(tx as unknown as Database, [
        {
          userId: row.userId,
          title: "",
          body: "",
          silent: true,
          data: { type: "wake", ping: true },
        },
      ])
      woken += 1
    })
  }
  return woken
}

/**
 * The first thing the phone said stands between it and reporting, in words.
 * A switch somebody turned off comes before a nearly flat battery, since
 * that is what a parent can put right. A flat battery explains the silence
 * better than anything after it, and a phone running out turns power saving
 * on by itself.
 */
export function healthReason(
  health: DeviceHealth | null | undefined,
  lastFixAt?: Date | null,
  options: { flatBattery?: boolean } = {},
): string | null {
  if (!health) return null
  if (sharingSwitchedOff(health, lastFixAt)) return "location sharing is turned off"
  if (health.locationPermission !== "always" && health.locationPermission !== "unknown") {
    return "location access is not allowed all the time"
  }
  if (!health.locationServices) return "location services are off"
  if (health.backgroundRefresh && health.backgroundRefresh !== "available") {
    return "Background App Refresh is off"
  }
  if (options.flatBattery) return null
  if (health.batteryOptimised) return "battery optimisation is still on"
  if (health.lowPowerMode) return "power saving mode is on"
  if (health.backgroundRestricted) return "background activity is restricted"
  if (health.serviceStopped) return "location service was stopped"
  return null
}

/**
 * A phone that went quiet says more than one that is merely stationary, so
 * this is the alert families care about most. Each circle hears it once per
 * outage: not once per tick, and not never because a sibling circle happened
 * to be paused on the tick that first noticed.
 */
async function flagOfflineDevices(
  db: Database,
  log: FastifyBaseLogger,
  driver: PushDriver | null,
): Promise<number> {
  const now = new Date()
  const quietFor = silentPastCutoff(now)
  // A phone that was never asked cannot have failed to answer. Where no ask
  // can be sent the silence alone has to do, as it always did, and such a
  // phone reports only when its OS runs the app. Where one can, the verdict
  // waits for the asks to go unanswered.
  const askedAndSilent = or(
    sql`not ${wakeable}`,
    gte(userPresence.wakeCount, UNANSWERED_WAKES_FOR_OFFLINE),
  )

  const counts = {
    reporting: sql<number>`count(*) filter (where ${userPresence.recordedAt} is not null)::int`,
    unannounced: sql<number>`count(*) filter (where ${userPresence.recordedAt} is not null and ${userPresence.offlineNotifiedAt} is null)::int`,
    stale: sql<number>`count(*) filter (where ${quietFor})::int`,
    fresh: sql<number>`count(*) filter (where ${userPresence.recordedAt} is not null and not (${quietFor}))::int`,
  }
  const [totals] = await db
    .select(counts)
    .from(userPresence)
    .innerJoin(users, and(eq(users.id, userPresence.userId), eq(users.isActive, true)))
  if (!totals || totals.stale === 0) return 0

  // A home server whose own connection is down hears from no phone and
  // reaches no push provider, and every phone in the family looks dead at
  // once. The provider failing is the surest sign, and the hold outlasts it
  // so the phones can get back through before anyone is judged.
  if (pushProviderFailedSince(new Date(Date.now() - PROVIDER_OUTAGE_HOLD_MS))) {
    await noteOutageHold(db)
    log.warn("offline alerts withheld; the push provider could not be reached")
    return 0
  }

  // Most of the server quiet at once is evidence about the server, not about
  // any one phone, and the first handset to come back is the outage ending
  // rather than proof the rest have broken. So on a big server the guard
  // holds while the quiet outnumber the reporting and lifts as the crowd
  // returns, which is also when a phone still dark has stopped having an
  // excuse. Lifting it at the first phone back would tell every other family
  // their phone was dead. A family-sized server is too small for a majority
  // to mean anything, and there the guard holds only while not one phone is
  // reporting. Every phone past its cutoff at once is far more often the
  // server cut off than a family that lost every phone together. One phone
  // has nothing to be compared with, so its silence is still reported, and
  // a phone already announced is not part of this outage at all.
  // The guard counts the phones that could be part of an outage now: not a
  // deactivated account, and not one whose phone was announced offline long
  // ago and never came back. Those would otherwise outvote the phones that
  // are reporting, on every tick, and no alert would ever go out again. A
  // server that was itself down still counts every phone, since none of them
  // has been announced yet.
  const [outage] = await db
    .select(counts)
    .from(userPresence)
    .innerJoin(users, and(eq(users.id, userPresence.userId), eq(users.isActive, true)))
    .where(
      or(
        isNull(userPresence.offlineNotifiedAt),
        sql`${userPresence.offlineNotifiedAt} > now() - make_interval(hours => ${OUTAGE_WINDOW_HOURS})`,
      ),
    )
  const serverWide =
    outage &&
    (outage.reporting >= OUTAGE_MIN_REPORTING
      ? outage.stale > outage.fresh
      : outage.unannounced >= 2 && outage.fresh === 0)
  if (serverWide) {
    await noteOutageHold(db)
    log.warn(
      { reporting: outage.reporting, stale: outage.stale, fresh: outage.fresh },
      "offline alerts withheld; most of the server has stopped reporting",
    )
    return 0
  }
  // Either guard lifts with the first phone back, before the rest have had
  // their quarter hour to report.
  if (await outageHeldLately(db)) {
    log.info("offline alerts withheld while the phones get back through after an outage")
    return 0
  }

  // Every stale device, not just the ones nothing has been said about yet. The
  // outage outlives the pause that hid it: a circle that was paused during the
  // first sweep is still owed the alert when it comes back, and the row-level
  // mark cannot express "told Friends, still owe Family". Unnotified first, so
  // a server past the batch limit still works through the new outages.
  const stale = await db
    .select({
      userId: userPresence.userId,
      displayName: users.displayName,
      notifiedAt: userPresence.offlineNotifiedAt,
      health: userPresence.health,
      recordedAt: userPresence.recordedAt,
      batteryLevel: userPresence.batteryLevel,
      isCharging: userPresence.isCharging,
    })
    .from(userPresence)
    .innerJoin(users, eq(users.id, userPresence.userId))
    .where(
      and(
        // A deactivated account's sessions are all revoked, so its phone
        // cannot report by design. Telling the circle it stopped reporting
        // describes an admin's decision as a malfunction.
        eq(users.isActive, true),
        isNotNull(userPresence.recordedAt),
        quietFor,
        ...(driver?.provider === "expo" ? [askedAndSilent] : []),
      ),
    )
    .orderBy(sql`${userPresence.offlineNotifiedAt} asc nulls first`, userPresence.userId)
    .limit(200)

  if (stale.length === 0) return 0

  const staleIds = stale.map((row) => row.userId)
  const memberships = await db
    .select({
      userId: circleMembers.userId,
      circleId: circleMembers.circleId,
      sharingState: circleMembers.sharingState,
      pausedUntil: circleMembers.pausedUntil,
      resumeToState: circleMembers.resumeToState,
      allowSharingPause: sql<boolean>`(${circles.settings} ->> 'allowSharingPause')::boolean`,
    })
    .from(circleMembers)
    .innerJoin(circles, eq(circles.id, circleMembers.circleId))
    .where(inArray(circleMembers.userId, staleIds))

  const told = await alreadyToldThisOutage(db, staleIds)

  let flagged = 0

  for (const row of stale) {
    // A circle the member paused sharing with hears nothing. "Their phone went
    // quiet" is still a presence signal about someone who opted out of sharing
    // with them, the way low-battery alerts skip paused circles. Sharing
    // switched off on the phone is a pause wherever the circle allows one.
    const switchedOff = sharingSwitchedOff(row.health, row.recordedAt)
    const visible = memberships.filter(
      (m) =>
        m.userId === row.userId &&
        !(switchedOff && m.allowSharingPause) &&
        effectiveSharingState(m.sharingState, m.pausedUntil, now, m.resumeToState) !== "paused",
    )

    // Not the send latch any more. It marks when this outage was first swept,
    // which is what the per-circle marks below are measured against, and the
    // next fix clears it. Postgres supplies the timestamp because the feed rows
    // compared against it are stamped by Postgres too.
    if (row.notifiedAt === null) {
      const claimed = await db
        .update(userPresence)
        .set({ offlineNotifiedAt: sql`now()` })
        .where(and(eq(userPresence.userId, row.userId), isNull(userPresence.offlineNotifiedAt)))
        .returning({ userId: userPresence.userId })
      flagged += claimed.length
      if (claimed.length > 0) await askOwnerToOpen(db, row)
    }

    const pending = visible.filter((m) => !told.has(outageKey(row.userId, m.circleId)))
    if (pending.length === 0) continue

    // One user at a time, under that user's own lock, with the circles re-read
    // inside it, so two replicas ticking together cannot both announce one
    // outage.
    const broadcasts: { circleId: string; event: FeedEvent }[] = []
    await db.transaction(async (tx) => {
      const [lock] = (await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtext(${"hearth:offline:" + row.userId})) as ok`,
      )) as unknown as { ok: boolean }[]
      if (!lock?.ok) return

      // The phone may have spoken since the stale read, and an upload does
      // not wait for this lock.
      const [stillQuiet] = await tx
        .select({ userId: userPresence.userId })
        .from(userPresence)
        .where(and(eq(userPresence.userId, row.userId), quietFor))
        .limit(1)
      if (!stillQuiet) return

      const confirmed = await alreadyToldThisOutage(tx as unknown as Database, [row.userId])
      for (const membership of pending) {
        if (confirmed.has(outageKey(row.userId, membership.circleId))) continue
        const words = offlineWords(row)
        const event = await recordEvent(tx as unknown as Database, {
          deferBroadcast: true,
          circleId: membership.circleId,
          type: "device_offline",
          actorUserId: row.userId,
          summary: words.summary,
          notify: {
            title: words.title,
            body: words.body,
            channel: "alerts",
            group: phoneGroup(row.userId, row.displayName, words.line),
          },
        })
        broadcasts.push({ circleId: membership.circleId, event })
      }
    })

    for (const { circleId, event } of broadcasts) {
      await broadcastEvent(circleId, event)
    }
  }

  return flagged
}

/**
 * The family hears that the phone went quiet, but the person holding it is
 * the one who can do something. An app the phone has stopped comes back
 * only when somebody opens it, so they are asked to, once an outage. A
 * phone that ran out of battery has nothing to open.
 */
async function askOwnerToOpen(
  db: Database,
  row: { userId: string; batteryLevel: number | null; isCharging: boolean | null },
): Promise<void> {
  if (batteryRanOut(row.batteryLevel, row.isCharging)) return
  await enqueuePush(db, [
    {
      userId: row.userId,
      title: "Hearth can't reach your phone",
      body: "Open Hearth so your family keeps seeing where you are.",
      channel: "alerts",
      data: { type: "self_offline" },
    },
  ])
}

/**
 * The phone may have said why it cannot report, and that is the useful
 * sentence. "Sami's location permission is off" is something a parent can
 * act on, "phone offline" is a worry. A battery nearly flat at the last fix
 * is the next best, since nothing the phone said can be true of a phone
 * that is off.
 */
function offlineWords(row: {
  displayName: string
  health: DeviceHealth | null
  recordedAt: Date | null
  batteryLevel: number | null
  isCharging: boolean | null
}): { summary: string; title: string; body: string; line: string } {
  const name = row.displayName
  const flatBattery = batteryRanOut(row.batteryLevel, row.isCharging)
  const reason = healthReason(row.health, row.recordedAt, { flatBattery })
  if (reason) {
    return {
      summary: `${name}'s phone cannot report: ${reason}`,
      title: "Phone cannot report",
      body: `${name}'s phone says its ${reason}.`,
      line: `Says its ${reason}`,
    }
  }
  if (flatBattery) {
    const percent = Math.round(row.batteryLevel! * 100)
    return {
      summary: `${name}'s phone stopped reporting on ${percent}% battery`,
      title: "Battery likely ran out",
      body: `${name}'s phone stopped reporting on ${percent}% battery. It has most likely run out.`,
      line: `Stopped reporting on ${percent}% battery`,
    }
  }
  return {
    summary: `${name}'s phone stopped reporting`,
    title: "Phone offline",
    body: `${name}'s phone has not reported in for a while.`,
    line: "Has not reported in for a while",
  }
}

const outageKey = (userId: string, circleId: string) => `${userId}:${circleId}`

/**
 * Which circles have already been told about the outage each of these devices
 * is currently in. The feed row is the mark, and offline_notified_at is where
 * the outage starts, so a fix that clears that column retires every mark at
 * once and the next silence is a new outage to announce.
 */
async function alreadyToldThisOutage(db: Database, userIds: string[]): Promise<Set<string>> {
  const rows = await db
    .select({ userId: events.actorUserId, circleId: events.circleId })
    .from(events)
    .innerJoin(userPresence, eq(userPresence.userId, events.actorUserId))
    .where(
      and(
        eq(events.type, "device_offline"),
        inArray(events.actorUserId, userIds),
        gte(events.occurredAt, userPresence.offlineNotifiedAt),
      ),
    )
  return new Set(rows.map((row) => outageKey(row.userId!, row.circleId)))
}

interface OwedReturn {
  circle_id: string
  user_id: string
  display_name: string
  /** The feed row that said the phone had stopped reporting. */
  offline_event_id: string
}

/**
 * Circles whose last word on a phone's connectivity was that it stopped
 * reporting, for phones that are reporting again. Insertion order decides
 * which word came last, not occurred_at: a handset whose clock runs slow
 * stamps its returning fix behind the sweep that announced the silence, and
 * reading the device's own clock would leave the return outstanding forever
 * and re-announce it on every tick. A device still inside its outage is
 * excluded by the offline latch, which ingest clears only for a current fix.
 */
async function circlesOwedReturnNews(db: Database, userIds?: string[]): Promise<OwedReturn[]> {
  const cutoff = new Date(Date.now() - DEFAULTS.offlineAfterSeconds * 1000)
  const only =
    userIds && userIds.length > 0
      ? sql`and p.user_id in (${sql.join(
          userIds.map((id) => sql`${id}::uuid`),
          sql`, `,
        )})`
      : sql``

  return (await db.execute(sql`
    with returned as (
      select p.user_id, u.display_name
      from user_presence p
      join users u on u.id = p.user_id
      where u.is_active
        and p.offline_notified_at is null
        and p.recorded_at >= ${cutoff.toISOString()}::timestamptz
        ${only}
    ),
    latest as (
      select distinct on (e.circle_id, e.actor_user_id) e.id, e.circle_id, e.actor_user_id, e.type
      from events e
      join returned r on r.user_id = e.actor_user_id
      where e.type in ('device_offline', 'device_online')
      order by e.circle_id, e.actor_user_id, e.id desc
    )
    select latest.circle_id, latest.actor_user_id as user_id, returned.display_name,
           latest.id::text as offline_event_id
    from latest
    join returned on returned.user_id = latest.actor_user_id
    where latest.type = 'device_offline'
  `)) as unknown as OwedReturn[]
}

/**
 * Who was actually sent the offline alert in that feed row, and would still
 * be told one now. Somebody whose copy was dropped, because the phone came
 * back before it went out, was never worried and needs no all clear.
 */
async function toldItWentQuiet(db: Database, owed: OwedReturn): Promise<string[]> {
  const sent = (await db.execute(sql`
    select distinct user_id from notification_outbox
    where status in ('sent', 'sending')
      and data->>'type' = 'device_offline'
      and data->>'eventId' = ${owed.offline_event_id}
  `)) as unknown as Array<{ user_id: string }>
  if (sent.length === 0) return []
  // The mute that silenced the alert silences its all clear too, so neither
  // is a notification somebody cannot turn off.
  const listening = new Set(
    await resolveCircleRecipients(db, owed.circle_id, "device_offline", [owed.user_id]),
  )
  return sent.map((row) => row.user_id).filter((userId) => listening.has(userId))
}

/**
 * The other half of the outage alert. Ingest clears the offline latch without
 * saying anything, so a circle told a phone had gone dark otherwise never
 * hears that it came back and the feed ends on bad news indefinitely.
 */
async function announceReturnedDevices(db: Database): Promise<number> {
  const owed = await circlesOwedReturnNews(db)
  if (owed.length === 0) return 0

  const userIds = [...new Set(owed.map((row) => row.user_id))]
  const memberships = await db
    .select({
      userId: circleMembers.userId,
      circleId: circleMembers.circleId,
      sharingState: circleMembers.sharingState,
      pausedUntil: circleMembers.pausedUntil,
      resumeToState: circleMembers.resumeToState,
    })
    .from(circleMembers)
    .where(inArray(circleMembers.userId, userIds))

  const now = new Date()
  let announced = 0

  for (const userId of userIds) {
    // A circle sharing is paused with was never told the phone went quiet, and
    // telling it the phone is back is the same presence signal in reverse.
    const visible = owed.filter(
      (row) =>
        row.user_id === userId &&
        memberships.some(
          (m) =>
            m.userId === userId &&
            m.circleId === row.circle_id &&
            effectiveSharingState(m.sharingState, m.pausedUntil, now, m.resumeToState) !== "paused",
        ),
    )
    if (visible.length === 0) continue

    const broadcasts: { circleId: string; event: FeedEvent }[] = []
    // The same lock the offline sweep takes, so the two halves of one phone's
    // story cannot be written by two replicas at once.
    await db.transaction(async (tx) => {
      const [lock] = (await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtext(${"hearth:offline:" + userId})) as ok`,
      )) as unknown as { ok: boolean }[]
      if (!lock?.ok) return

      const confirmed = new Set(
        (await circlesOwedReturnNews(tx as unknown as Database, [userId])).map(
          (row) => row.circle_id,
        ),
      )
      for (const row of visible) {
        if (!confirmed.has(row.circle_id)) continue
        // Pushed only to whoever the alert reached, joining the notification
        // that said the phone had gone quiet, so it ends on the good news.
        const told = await toldItWentQuiet(tx as unknown as Database, row)
        const event = await recordEvent(tx as unknown as Database, {
          deferBroadcast: true,
          circleId: row.circle_id,
          type: "device_online",
          actorUserId: userId,
          summary: `${row.display_name}'s phone is reporting again`,
          notify:
            told.length === 0
              ? undefined
              : {
                  title: "Phone reporting again",
                  body: `${row.display_name}'s phone is reporting again.`,
                  channel: "alerts",
                  onlyUserIds: told,
                  group: phoneGroup(userId, row.display_name, "Reporting again"),
                },
        })
        broadcasts.push({ circleId: row.circle_id, event })
      }
    })

    for (const { circleId, event } of broadcasts) {
      await broadcastEvent(circleId, event)
    }
    announced += broadcasts.length
  }

  return announced
}

async function resumeExpiredPauses(db: Database): Promise<number> {
  const expired = await db
    .update(circleMembers)
    .set({
      sharingState: sql`coalesce(${circleMembers.resumeToState}, 'precise')`,
      preciseSince: preciseSinceOnLapse,
      pausedUntil: null,
      resumeToState: null,
    })
    .where(
      and(
        eq(circleMembers.sharingState, "paused"),
        isNotNull(circleMembers.pausedUntil),
        lte(circleMembers.pausedUntil, new Date()),
      ),
    )
    .returning({
      circleId: circleMembers.circleId,
      userId: circleMembers.userId,
      sharingState: circleMembers.sharingState,
    })

  for (const row of expired) {
    if (row.sharingState === "precise") {
      await reseedPlaceMemberships(db, row.userId, [row.circleId])
    }
    await recordEvent(db, {
      circleId: row.circleId,
      type: "sharing_resumed",
      actorUserId: row.userId,
      summary: "Resumed sharing location",
    })
  }
  return expired.length
}

/**
 * Tells each phone on an app older than the recommended one, once per
 * recommended version. An old app has no notice of its own to show, and one
 * family's phones stayed three releases behind for two months, raising crash
 * alarms the update had already fixed.
 */
export async function askToUpdate(db: Database): Promise<number> {
  const waiting = await db
    .select({
      id: sessions.id,
      userId: sessions.userId,
      appVersion: sessions.appVersion,
      deviceName: sessions.deviceName,
    })
    .from(sessions)
    .innerJoin(users, and(eq(users.id, sessions.userId), eq(users.isActive, true)))
    .where(
      and(
        isNull(sessions.revokedAt),
        isNotNull(sessions.pushToken),
        isNotNull(sessions.appVersion),
        gt(sessions.lastUsedAt, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)),
        sql`${sessions.updateAskedFor} is distinct from ${RECOMMENDED_APP_VERSION}`,
      ),
    )
  let asked = 0
  for (const row of waiting) {
    if (!versionBefore(row.appVersion, RECOMMENDED_APP_VERSION)) continue
    await db.transaction(async (tx) => {
      const claimed = await tx
        .update(sessions)
        .set({ updateAskedFor: RECOMMENDED_APP_VERSION })
        .where(
          and(
            eq(sessions.id, row.id),
            sql`${sessions.updateAskedFor} is distinct from ${RECOMMENDED_APP_VERSION}`,
          ),
        )
        .returning({ id: sessions.id })
      if (claimed.length === 0) return
      await enqueuePush(tx as unknown as Database, [
        {
          userId: row.userId,
          title: "Update Hearth",
          // Named, because a push reaches every phone on the account.
          body: `${row.deviceName ?? "Your phone"} runs Hearth ${row.appVersion}. Version ${RECOMMENDED_APP_VERSION} fixes problems you may be seeing. Get it wherever you got Hearth.`,
          channel: "alerts",
          data: { type: "update_app" },
        },
      ])
      asked += 1
    })
  }
  return asked
}

/**
 * How long one tick may spend on trips. A caught up account costs
 * milliseconds. One with weeks of dense fixes to work through takes seconds a
 * page, and the pings and alerts wait for the tick, so the rest of the backlog
 * waits for the next one instead.
 */
const TRIPS_BUDGET_MS = 10_000
/** Where a tick that ran out of time left off, so the accounts after it are not always last. */
let tripsResumeAfter: string | null = null

/** Only people who have moved recently are worth scanning. */
async function detectRecentTrips(db: Database): Promise<number> {
  const since = new Date(Date.now() - 6 * 60 * 60 * 1000)
  const stopAt = Date.now() + TRIPS_BUDGET_MS
  const PAGE = 200
  let detected = 0
  let cursor: string | null = tripsResumeAfter
  tripsResumeAfter = null

  for (;;) {
    const active: { userId: string }[] = await db
      .select({ userId: userPresence.userId })
      .from(userPresence)
      .where(
        and(
          isNotNull(userPresence.recordedAt),
          gt(userPresence.recordedAt, since),
          cursor ? gt(userPresence.userId, cursor) : undefined,
        ),
      )
      .orderBy(userPresence.userId)
      .limit(PAGE)

    for (const row of active) {
      // Per-user advisory lock. Two replicas ticking together must not both
      // sessionise the same breadcrumbs into duplicate trips.
      const pending: PendingBroadcast[] = []
      detected += await db.transaction(async (tx) => {
        const [lock] = (await tx.execute(
          sql`select pg_try_advisory_xact_lock(hashtext(${"hearth:trips:" + row.userId})) as ok`,
        )) as unknown as { ok: boolean }[]
        if (!lock?.ok) return 0
        return detectTripsForUser(tx as unknown as Database, row.userId, new Date(), pending)
      })
      // Outside the transaction on purpose. A frame cannot be unsent, so a
      // rollback after publishing would tell the family about a journey the
      // database never kept.
      for (const frame of pending) await broadcastEvent(frame.circleId, frame.event)
      if (Date.now() > stopAt) {
        tripsResumeAfter = row.userId
        return detected
      }
    }

    if (active.length < PAGE) break
    cursor = active[active.length - 1]!.userId
  }
  return detected
}

/**
 * A receipt that is not ready is asked about again on the next pass, so
 * asking every tick would ask Expo about the same tickets once a minute.
 */
const RECEIPTS_EVERY_MS = 15 * 60 * 1000
let receiptsDueAt = 0

/** Steps are isolated, so one failing job never stops the rest of the pass. */
export async function runJobs(
  db: Database,
  config: AppConfig,
  log: FastifyBaseLogger,
): Promise<JobReport> {
  const report: JobReport = {
    prunedPoints: 0,
    prunedOutbox: 0,
    prunedSessions: 0,
    pushSent: 0,
    pushFailed: 0,
    pushSkipped: 0,
    deadTokensCleared: 0,
    tripsDetected: 0,
    offlineFlagged: 0,
    phonesWoken: 0,
    devicesReturned: 0,
    pausesResumed: 0,
    crashAlertsClosed: 0,
    updatesAsked: 0,
  }

  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn()
    } catch (error) {
      log.error({ err: error, job: name }, "background job failed")
    }
  }

  await step("push.drain", async () => {
    const driver = getPushDriver()
    if (!driver) return
    await requeueStuckSends(db, new Date(Date.now() - 10 * 60 * 1000))
    let summary
    do {
      summary = await drainOutbox(db, driver, { batchSize: 100, log })
      report.pushSent += summary.sent
      report.pushFailed += summary.failed
      report.pushSkipped += summary.skipped
    } while (summary.waiting)
  })

  await step("push.receipts", async () => {
    const driver = getPushDriver()
    if (!driver?.readReceipts || Date.now() < receiptsDueAt) return
    receiptsDueAt = Date.now() + RECEIPTS_EVERY_MS
    report.deadTokensCleared = (await checkPushReceipts(db, driver, { log })).cleared
  })

  await step("pauses.resume", async () => {
    report.pausesResumed = await resumeExpiredPauses(db)
  })

  await step("crashAlerts", async () => {
    report.crashAlertsClosed = await closeSettledCrashAlerts(db)
    await remindOpenCrashAlerts(db)
  })

  await step("updates.ask", async () => {
    report.updatesAsked = await askToUpdate(db)
  })

  await step("devices.wake", async () => {
    report.phonesWoken = await wakeQuietPhones(db, getPushDriver(), {
      movingIntervalMs: config.PING_MOVING_INTERVAL_SECONDS * 1000,
    })
  })

  await step("devices.offline", async () => {
    report.offlineFlagged = await flagOfflineDevices(db, log, getPushDriver())
  })

  await step("devices.online", async () => {
    report.devicesReturned = await announceReturnedDevices(db)
  })

  await step("trips.detect", async () => {
    report.tripsDetected = await detectRecentTrips(db)
  })

  await step("history.prune", async () => {
    report.prunedPoints = await pruneLocationHistory(db, config)
  })

  await step("outbox.prune", async () => {
    report.prunedOutbox = await pruneOutbox(db, new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
  })

  await step("sessions.prune", async () => {
    report.prunedSessions = await pruneSessions(db)
  })

  return report
}

export interface Scheduler {
  /** Settles once no drain is mid-send, so shutting down does not strand a claimed row. */
  stop(): Promise<void>
}

/**
 * The longest the drain sleeps on a timer before it looks again. A row held
 * until the morning is still sent then, it just costs a cheap read every so
 * often until it is.
 */
const MAX_TIMER_MS = 10 * 60 * 1000

/**
 * Drains the outbox until it is empty, and once more if a wake-up arrived
 * while a pass was running. Wake-ups coalesce: a burst of arrivals raises one
 * extra pass, not one per row.
 *
 * A row held back for a moment, or a retry, falls due with nothing in the
 * database to say so, and the minute's tick made a held arrival up to a
 * minute late. So after every pass the drain sets a timer for the earliest
 * row still waiting. Every replica keeps its own and the claim stops two of
 * them sending one row, and the scheduler wakes it once on boot so a restart
 * picks up whatever was waiting.
 */
export function createOutboxDrainer(
  db: Database,
  log: FastifyBaseLogger,
  batchSize = 100,
): { wake(): void; idle(): Promise<void>; stop(): void } {
  let draining: Promise<void> | null = null
  let again = false
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let timerAt = Infinity

  const arm = async () => {
    const [next] = await db
      .select({ at: sql<string | Date | null>`min(${notificationOutbox.nextAttemptAt})` })
      .from(notificationOutbox)
      .where(
        and(
          eq(notificationOutbox.status, "pending"),
          gt(notificationOutbox.nextAttemptAt, sql`now()`),
        ),
      )
    if (stopped || !next?.at) return
    const at = new Date(next.at).getTime()
    if (timer && timerAt <= at) return
    if (timer) clearTimeout(timer)
    timerAt = at
    timer = setTimeout(
      () => {
        timer = null
        timerAt = Infinity
        wake()
      },
      Math.min(Math.max(0, at - Date.now()) + 20, MAX_TIMER_MS),
    )
    timer.unref?.()
  }

  const run = async () => {
    do {
      again = false
      const driver = getPushDriver()
      if (!driver) return
      let summary
      do {
        summary = await drainOutbox(db, driver, { batchSize, log })
      } while (summary.processed === batchSize || summary.waiting)
    } while (again)
    await arm()
  }

  const wake = () => {
    if (stopped) return
    if (draining) {
      again = true
      return
    }
    draining = run()
      .catch((error) => log.error({ err: error, job: "push.wake" }, "outbox drain failed"))
      .finally(() => {
        draining = null
      })
  }

  return {
    wake,
    idle: () => draining ?? Promise.resolve(),
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    },
  }
}

/**
 * Overlapping runs are skipped rather than queued. When a pass outlasts the
 * interval, usually a big retention sweep, doubling up only makes it worse.
 */
export function startScheduler(db: Database, config: AppConfig, log: FastifyBaseLogger): Scheduler {
  let running = false

  const tick = async () => {
    if (running) {
      log.debug("skipping job tick; previous pass still running")
      return
    }
    running = true
    const startedAt = Date.now()
    try {
      const report = await runJobs(db, config, log)
      const didSomething = Object.values(report).some((value) => value > 0)
      if (didSomething) {
        log.info({ ...report, durationMs: Date.now() - startedAt }, "background jobs completed")
      }
    } finally {
      running = false
    }
  }

  // A short delay lets the server finish booting before the first sweep.
  const timer = setInterval(() => void tick(), config.JOB_INTERVAL_SECONDS * 1000)
  const kickoff = setTimeout(() => void tick(), 5_000)
  timer.unref?.()
  kickoff.unref?.()

  // Alerts go out the moment they commit, or the moment a held one falls
  // due, rather than on the next tick. The tick keeps running as the fallback
  // if the listen drops.
  const drainer = createOutboxDrainer(db, log)
  let listener: { stop(): Promise<void> } | null = null
  if (getPushDriver()) {
    listenForOutbox(getSql(), drainer.wake)
      .then((handle) => {
        listener = handle
      })
      .catch((error) => log.error({ err: error }, "outbox listen failed; falling back to the tick"))
    drainer.wake()
  }

  return {
    async stop() {
      clearInterval(timer)
      clearTimeout(kickoff)
      drainer.stop()
      await listener?.stop()
      await drainer.idle()
    },
  }
}

/** postgres.js returns the affected-row count in different shapes across versions. */
function readCount(result: unknown): number {
  if (typeof result === "object" && result !== null) {
    const candidate = result as { count?: number; rowCount?: number; length?: number }
    return candidate.count ?? candidate.rowCount ?? candidate.length ?? 0
  }
  return 0
}
