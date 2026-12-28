import {
  DEFAULTS,
  agreedMaxSpeedMps,
  haversineMeters,
  pathDistanceMeters,
  placeAt,
  type FeedEvent,
} from "@hearth/shared"
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm"

import type { Database } from "../db/client"
import {
  circleMembers,
  circles,
  locationPoints,
  placeEvents,
  places,
  trips,
  userPresence,
  users,
} from "../db/schema"
import { broadcastEvent, recordEvent } from "./feed"
import { outingGroup } from "./notification-groups"
import {
  DEFAULT_READER,
  LATE_AFTER_MS,
  PLACE_NEWS_CATCH_UP_MS,
  wordPlaceNews,
  type Wording,
} from "./place-news"
import { preciseStretch } from "./presence"

const MAX_POINTS_PER_PASS = 5000

/**
 * The most the lookback may add to a page. A phone on Live all day by the
 * watermark leaves some twenty thousand fixes in it, and two such phones on
 * one account twice that. Past this the lookback is skipped for the pass
 * rather than allowed to hold the watermark still.
 */
const MAX_LOOKBACK_POINTS = 60_000

const MAX_FRAMES_PER_PASS = 20

/** Faster than an airliner on average. The fixes jumped, the person did not. */
const MAX_AVERAGE_MPS = 300

/**
 * How far behind the watermark every pass re-reads. A device that lost signal
 * uploads its backlog long after the other devices on the account have pushed
 * the watermark past it, and the watermark only ever moves forward, so without
 * this the whole drive is skipped and never looked at again. Re-reading is
 * safe because a breadcrumb that already became a trip carries its trip id and
 * is filtered out below.
 */
const BACKFILL_LOOKBACK_MS = 6 * 60 * 60 * 1000

/**
 * How long after a breadcrumb lands the detector still owes it a pass. A day
 * out of signal drains a queue recorded far below the lookback above, so the
 * floor has to drop to reach it, and `received_at` is what separates those
 * breadcrumbs from the old ones this user has already been scanned on.
 * Generous on purpose: a restart between the upload and the next sweep must
 * not be able to swallow the drive.
 */
const BACKFILL_ARRIVAL_WINDOW_MS = 6 * 60 * 60 * 1000

/**
 * Ingest refuses fixes older than this, so nothing below it can be a late
 * arrival and the probe for one never grows with the retention window.
 */
const MAX_BACKDATE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The fence can notice the arrival a fix or two after the trip's last moving
 * one, when a sharper fix finally puts the phone inside.
 */
const ARRIVAL_AFTER_TRIP_MS = 10 * 60 * 1000

/**
 * The soonest a finished trip can be known, an idle gap with nothing new and
 * then the sweep that notices it.
 */
const TRIP_KNOWN_AFTER_MS = DEFAULTS.tripIdleGapSeconds * 1000 + 60 * 1000

/** Any real journey gets at least this far from where it started. */
const MIN_EXCURSION_METERS = 150

/**
 * How far apart two fixes across a silence have to be, when neither is at a
 * named place, before the silence reads as travel rather than a stop. Well
 * beyond the stop radius, and each fix's own accuracy is added on top.
 */
const MIN_BRIDGED_DISTANCE_METERS = DEFAULTS.tripMinDistanceMeters

/**
 * The longest silence that can still be travel. A parked iPhone is woken
 * every half hour, so a phone quiet for longer than that while it moved is
 * one whose journey is lost, not one still under way. This is also how long
 * a fix too lonely to be a journey is kept for one to grow from.
 */
const MAX_BRIDGED_SILENCE_MS = 30 * 60 * 1000

/**
 * The longest silence between a parked phone's last word at one named place
 * and its first from another that still reads as the journey between them.
 * The half hour above, which is how long the phone may have sat quietly
 * before it left, plus the journey to a place near enough that the tracker
 * saw none of it.
 */
const MAX_DEPARTURE_SILENCE_MS = 45 * 60 * 1000

/**
 * A fix at one place and the next at another, hours apart, says nothing
 * about when the phone moved. Closer to walking pace across the silence, it
 * says the phone went straight there.
 */
const MIN_BRIDGED_PACE_MPS = 1

/**
 * How far apart two receivers riding in one vehicle can look at the same
 * instant. Wide enough for a sparse sampler interpolated across a bend and for
 * the seconds of clock skew between two handsets, far tighter than the gap
 * between two people who merely happened to be moving at the same time.
 */
const SAME_JOURNEY_TOLERANCE_METERS = 250

/** How much of a run has to sit on a recorded path to be the same journey. */
const SAME_JOURNEY_AGREEMENT = 0.8

/** And how much of the run has to fall inside that journey's window at all. */
const SAME_JOURNEY_OVERLAP = 0.6

interface Fix {
  recordedAt: Date
  lat: number
  lon: number
  speedMps: number | null
  accuracyMeters?: number | null
}

/** Where a device was, without the extras a trip's totals are built from. */
type Trace = Pick<Fix, "recordedAt" | "lat" | "lon">

interface Candidate extends Fix {
  id: number
  deviceId: string | null
  accuracyMeters: number | null
}

/**
 * Whether a silence begins and ends somewhere the phone could have travelled
 * between, at a pace a person keeps, without another journey in the way.
 * `movingBefore` is whether the fix before the silence still showed travel;
 * a phone that had stopped and said so ends its journey at the stop.
 */
type Bridges = (from: Candidate, to: Candidate, movingBefore: boolean) => boolean

/**
 * Whether a silence that began at a stop is a journey to somewhere the
 * family named: the phone was parked at one place and next spoke from a
 * different one, soon enough that it went straight there. The tracker
 * cannot see a move shorter than its fence, so the first fix of such a
 * journey is the arrival, and the journey is the silence before it.
 */
type Departs = (from: Candidate, to: Candidate) => boolean

const candidateColumns = {
  id: locationPoints.id,
  deviceId: locationPoints.deviceId,
  recordedAt: locationPoints.recordedAt,
  lat: locationPoints.lat,
  lon: locationPoints.lon,
  speedMps: locationPoints.speedMps,
  accuracyMeters: locationPoints.accuracyMeters,
}

/**
 * Whether the last fix of a run still showed travel: a lone fix says nothing
 * either way, a fix at speed does, and so does one a stop radius on from the
 * fix before it. A resting fix from the spot the drive ended at says the
 * opposite.
 */
function wasTravelling(prior: Trace | undefined, last: Fix, stopRadiusMeters: number): boolean {
  if (!prior) return true
  if ((last.speedMps ?? 0) >= MIN_BRIDGED_PACE_MPS) return true
  return haversineMeters(prior, last) > stopRadiusMeters
}

interface PlaceRow {
  id: string
  circleId: string
  name: string
  lat: number
  lon: number
  radiusMeters: number
}

/** A frame the caller sends once the transaction it holds has committed. */
export interface PendingBroadcast {
  circleId: string
  event: FeedEvent
}

/** Who may be told a journey finished, and the name to tell them. */
interface Audience {
  name: string
  /** Each circle that may hear about trips, and since when, if not since joining. */
  circles: { circleId: string; since: Date | null }[]
}

/** What one detection pass needs beyond the breadcrumbs themselves. */
interface Pass {
  bridges: Bridges
  userId: string
  now: Date
  gapMs: number
  places: PlaceRow[]
  /** Read on the first trip of the pass, so a quiet pass costs no queries. */
  audience: () => Promise<Audience>
  broadcasts: PendingBroadcast[]
}

type TripColumns = ReturnType<typeof tripColumns>

/**
 * A trip is a run of fixes from one device with no gap longer than
 * `tripIdleGapSeconds` that covers enough ground over enough time. Anything
 * smaller is someone walking around the house with GPS drift, and gets
 * discarded.
 *
 * Only points older than one idle gap are considered, so a journey still under
 * way is never cut in half and then re-detected as two trips.
 */
export async function detectTripsForUser(
  db: Database,
  userId: string,
  now: Date = new Date(),
  /**
   * Where to leave the websocket frames for the journeys this pass announced.
   * The sweep calls this inside a transaction it commits afterwards, and a
   * publish cannot be unsent, so a caller holding one passes an array and
   * flushes it after the commit. Without one the frames go out here.
   */
  deferred?: PendingBroadcast[],
): Promise<number> {
  const gapMs = DEFAULTS.tripIdleGapSeconds * 1000
  const settleBefore = new Date(now.getTime() - gapMs)

  const [presence] = await db
    .select({ processedUntil: userPresence.tripsProcessedUntil })
    .from(userPresence)
    .where(eq(userPresence.userId, userId))
    .limit(1)

  const since = presence?.processedUntil ?? new Date(0)
  // Everything the page re-reads from behind the watermark comes on top of its
  // limit. Counted inside it, a phone that had been on Live filled the page
  // with fixes already judged, the watermark never moved, and the account's
  // trips stopped for good.
  const lateFloor = await scanFloor(db, userId, since, now)
  let scanFrom = lateFloor
  let behind = await unfiledBetween(db, userId, scanFrom, since)
  let lateRows: Candidate[] = []
  if (behind > MAX_LOOKBACK_POINTS) {
    // Too much to read again in one go. A drive uploaded late starts at the
    // floor, so a page from there still finds it, and the ordinary lookback is
    // kept if that alone fits.
    lateRows = await unfiledPage(db, userId, lateFloor, since, MAX_POINTS_PER_PASS)
    scanFrom = new Date(Math.max(lateFloor.getTime(), since.getTime() - BACKFILL_LOOKBACK_MS))
    behind = await unfiledBetween(db, userId, scanFrom, since)
    if (behind > MAX_LOOKBACK_POINTS) {
      scanFrom = since
      behind = 0
    }
    const from = scanFrom
    lateRows = lateRows.filter((row) => row.recordedAt <= from)
  }
  const pageSize = MAX_POINTS_PER_PASS + behind
  const rows = await unfiledPage(db, userId, scanFrom, settleBefore, pageSize)
  if (rows.length === 0 && lateRows.length === 0) return 0

  // A full page was cut wherever the limit fell, so its newest fixes say
  // nothing about whether the device then went quiet.
  const truncated = rows.length === pageSize

  // Silence between two fixes is a stop only if the phone was where it had
  // been. A fix at the door and the next, ten minutes later, a kilometre
  // away at a pace a person could have kept is a journey the tracker did not
  // narrate, and the same goes for two named places however near. A parked
  // phone that drifted a street over an hour has not travelled, a fix a
  // kilometre out with a kilometre of doubt vouches for nothing, a walk
  // across one large place is a walk within it, and a silence with another
  // journey's fixes inside it, which this pass does not read because they
  // are already filed, is not a silence at all.
  const places = await placesVisibleTo(db, userId)
  const filed = await filedIntervals(db, userId, lateFloor, settleBefore)
  const bridges: Bridges = (from, to, movingBefore) => {
    if (!movingBefore) return false
    const ms = to.recordedAt.getTime() - from.recordedAt.getTime()
    if (ms <= 0 || ms > MAX_BRIDGED_SILENCE_MS) return false
    const metres = haversineMeters(from, to)
    if (metres / (ms / 1000) < MIN_BRIDGED_PACE_MPS) return false
    if (metres <= (from.accuracyMeters ?? 0) + (to.accuracyMeters ?? 0)) return false
    if (filedBetween(filed.get(from.deviceId), from.recordedAt, to.recordedAt)) return false
    const origin = placeContaining(places, from)
    const destination = placeContaining(places, to)
    if (origin && destination) return origin !== destination
    return metres >= MIN_BRIDGED_DISTANCE_METERS
  }
  // No pace rule here: a phone parked at home and next heard from at the
  // clinic three hundred metres away, half an hour later, left at some
  // point in that half hour, and nothing in the silence says when.
  const departs: Departs = (from, to) => {
    const ms = to.recordedAt.getTime() - from.recordedAt.getTime()
    if (ms <= 0 || ms > MAX_DEPARTURE_SILENCE_MS) return false
    if (haversineMeters(from, to) <= (from.accuracyMeters ?? 0) + (to.accuracyMeters ?? 0))
      return false
    if (filedBetween(filed.get(from.deviceId), from.recordedAt, to.recordedAt)) return false
    const origin = placeContaining(places, from)
    const destination = placeContaining(places, to)
    return origin != null && destination != null && origin !== destination
  }

  // However short the silence, fixes either side of a journey already filed
  // are not one journey. A page cut can file the start of a drive, and the
  // parked fix before it and the rest of the drive would otherwise be read as
  // a second one over the top.
  const interrupted = (from: Candidate, to: Candidate) =>
    (filed.get(from.deviceId) ?? []).some(
      ([start, end]) => start >= from.recordedAt.getTime() && end <= to.recordedAt.getTime(),
    )
  const segment = (points: Candidate[]) =>
    segmentByStops(
      withoutJumps(points),
      gapMs,
      DEFAULTS.tripStopRadiusMeters,
      bridges,
      departs,
      interrupted,
    )

  let audience: Promise<Audience> | null = null
  const pass: Pass = {
    bridges,
    userId,
    now,
    gapMs,
    places,
    audience: () => (audience ??= loadAudience(db, userId, now)),
    broadcasts: [],
  }

  let created = 0
  // The oldest segment still under way across the account's devices. The
  // watermark has to stop short of it, or the rest of that journey is never
  // read again.
  const open: { from: Date | null } = { from: null }
  const keepOpen = (start: Date) => {
    if (!open.from || start < open.from) open.from = start
  }

  // The late page moves no watermark. It is behind it already, and a drive cut
  // by its end is joined up from there on the next pass.
  for (const [deviceId, points] of groupByDevice(lateRows)) {
    for (const run of segment(points)) {
      if ((await persistSegment(db, pass, deviceId, run.points)) === "filed") created += 1
    }
  }

  const pageEnd = rows[rows.length - 1]?.recordedAt.getTime() ?? 0
  for (const [deviceId, points] of groupByDevice(rows)) {
    const runs = segment(points)
    const last = runs[runs.length - 1]!
    // The run a page cuts through is left whole for the next one, unless that
    // page would start with it and be cut again. That one is closed here, or
    // the watermark would never move and this account's trips would stop for
    // good. Its continuation joins the same trip on the next pass.
    const startsPage = last.points[0]!.recordedAt.getTime() - since.getTime() <= 1000
    const quietInPage =
      pageEnd - last.points[last.points.length - 1]!.recordedAt.getTime() > MAX_BRIDGED_SILENCE_MS
    const lastIsClosed =
      last.closedByStop ||
      (truncated && (startsPage || quietInPage)) ||
      (!truncated && (await hasGoneQuiet(db, userId, deviceId, last.points, gapMs, now, bridges)))
    const closed = lastIsClosed ? runs : runs.slice(0, -1)

    for (const run of closed) {
      const outcome = await persistSegment(db, pass, deviceId, run.points)
      if (outcome === "filed") created += 1
      // A fix at the door and nothing since is too little to be a journey
      // and exactly how one starts on a phone that speaks every ten minutes.
      // It is kept, unfiled, for as long as a silence could still be
      // bridged, and the watermark waits with it.
      const lastAt = run.points[run.points.length - 1]!.recordedAt.getTime()
      if (outcome === "refused" && now.getTime() - lastAt <= MAX_BRIDGED_SILENCE_MS + gapMs) {
        keepOpen(run.points[0]!.recordedAt)
      }
    }

    if (!lastIsClosed) keepOpen(last.points[0]!.recordedAt)
  }

  // Advance only past what actually settled. An open segment is re-read in
  // full next pass, so the watermark stops just before it.
  const watermark = open.from
    ? new Date(open.from.getTime() - 1)
    : rows[rows.length - 1]?.recordedAt
  if (watermark && watermark > since) await advanceWatermark(db, userId, watermark)

  if (deferred) deferred.push(...pass.broadcasts)
  else for (const pending of pass.broadcasts) await broadcastEvent(pending.circleId, pending.event)

  return created
}

/**
 * Where this pass starts reading. One lookback behind the watermark normally,
 * but a phone that was out of signal hands over breadcrumbs recorded far below
 * that, and the watermark only ever moves forward, so the floor drops to the
 * oldest of those instead. `received_at` is what tells the two apart: a fix
 * recorded yesterday and received today has never been offered a pass, while
 * one received when it was recorded has already been judged and is left alone.
 */
async function scanFloor(db: Database, userId: string, since: Date, now: Date): Promise<Date> {
  const floor = new Date(Math.max(0, since.getTime() - BACKFILL_LOOKBACK_MS))

  const [late] = await db
    .select({ recordedAt: locationPoints.recordedAt })
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        isNull(locationPoints.tripId),
        lte(locationPoints.recordedAt, floor),
        gt(locationPoints.recordedAt, new Date(now.getTime() - MAX_BACKDATE_MS)),
        gt(locationPoints.receivedAt, new Date(now.getTime() - BACKFILL_ARRIVAL_WINDOW_MS)),
        notHeartbeat(),
        notCoarse(),
      ),
    )
    .orderBy(asc(locationPoints.recordedAt))
    .limit(1)

  if (!late) return floor
  // The scan's lower bound is exclusive, so step back off the fix itself.
  return new Date(late.recordedAt.getTime() - 1)
}

/** The oldest fixes in a window that belong to no trip yet. */
function unfiledPage(
  db: Database,
  userId: string,
  after: Date,
  before: Date,
  limit: number,
): Promise<Candidate[]> {
  return db
    .select(candidateColumns)
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        gt(locationPoints.recordedAt, after),
        lt(locationPoints.recordedAt, before),
        isNull(locationPoints.tripId),
        notHeartbeat(),
        notCoarse(),
      ),
    )
    .orderBy(asc(locationPoints.recordedAt))
    .limit(limit)
}

/**
 * Leaves out a fix that jumped somewhere no vehicle could have got to and
 * straight back, which would put hundreds of kilometres on a real drive.
 */
function withoutJumps(points: Candidate[]): Candidate[] {
  const tooFar = (a: Candidate, b: Candidate) => {
    const seconds = Math.max(1, Math.abs(b.recordedAt.getTime() - a.recordedAt.getTime()) / 1000)
    const metres = haversineMeters(a, b) - (a.accuracyMeters ?? 0) - (b.accuracyMeters ?? 0)
    return metres / seconds > MAX_AVERAGE_MPS
  }
  const kept: Candidate[] = []
  points.forEach((point, i) => {
    const before = kept[kept.length - 1]
    const after = points[i + 1]
    if (before && after && tooFar(before, point) && tooFar(point, after)) return
    kept.push(point)
  })
  return kept
}

/** Fixes a pass would read again from behind the watermark, counted no further than it matters. */
async function unfiledBetween(
  db: Database,
  userId: string,
  after: Date,
  until: Date,
): Promise<number> {
  if (after >= until) return 0
  const unfiled = db
    .select({ id: locationPoints.id })
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        gt(locationPoints.recordedAt, after),
        lte(locationPoints.recordedAt, until),
        isNull(locationPoints.tripId),
        notHeartbeat(),
        notCoarse(),
      ),
    )
    .limit(MAX_LOOKBACK_POINTS + 1)
    .as("unfiled")
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(unfiled)
  return row?.count ?? 0
}

/** A run of fixes and whether the rows themselves show it ended. */
export interface Run {
  points: Candidate[]
  /**
   * The run was followed, in these rows, by a gap longer than the idle gap or
   * by the phone staying inside the stop radius for longer than it. Either is
   * the journey over, whatever came after. A run without this may still be
   * under way and is judged by hasGoneQuiet.
   */
  closedByStop: boolean
}

/**
 * Splits breadcrumbs into journeys. A gap longer than the idle gap is one
 * boundary; the other is a stop the phone kept reporting from. A phone that
 * arrives somewhere and goes on delivering a fix every few minutes from the
 * same spot would otherwise hold the run open all day. A stretch of fixes
 * inside the stop radius for longer than the idle gap ends the journey at its
 * first fix, the fixes inside the stop belong to no journey, and the next
 * journey starts with the first fix that leaves it.
 */
export function segmentByStops(
  points: Candidate[],
  gapMs: number,
  stopRadiusMeters: number,
  /**
   * Whether a gap between two fixes is a journey the phone kept to itself
   * rather than a stop: a fix at the door and the next one, ten minutes
   * later, at a friend's door. The caller knows the places.
   */
  bridges: Bridges = () => false,
  /**
   * Whether a silence after a stop is a journey to another named place.
   * That journey begins with the stop's last fix, the way a stop the phone
   * reported through hands its last fix to the journey that leaves it.
   */
  departs: Departs = () => false,
  /** Whether a journey already filed lies between two fixes, which ends the run however close they are. */
  interrupted: (from: Candidate, to: Candidate) => boolean = () => false,
): Run[] {
  const runs: Run[] = []
  let current: Candidate[] = []
  let i = 0

  while (i < points.length) {
    const point = points[i]!
    const previous = current[current.length - 1]
    if (previous && interrupted(previous, point)) {
      runs.push({ points: current, closedByStop: true })
      current = []
    } else if (previous && point.recordedAt.getTime() - previous.recordedAt.getTime() > gapMs) {
      // Silence ends a journey unless the fix after it shows the phone kept
      // travelling through it, which is the caller's call to make.
      const prior = current[current.length - 2]
      if (!bridges(previous, point, wasTravelling(prior, previous, stopRadiusMeters))) {
        if (departs(previous, point)) {
          const stop = current.slice(0, -1)
          if (stop.length > 0) runs.push({ points: stop, closedByStop: true })
          current = [previous]
        } else {
          runs.push({ points: current, closedByStop: true })
          current = []
        }
      }
    }
    current.push(point)

    // How long the phone then stayed within the stop radius of this fix,
    // reporting all the while. A fix from the same spot after a gap is a
    // gap, and the gap is its own boundary.
    let j = i + 1
    while (
      j < points.length &&
      points[j]!.recordedAt.getTime() - points[j - 1]!.recordedAt.getTime() <= gapMs &&
      haversineMeters(point, points[j]!) <= stopRadiusMeters
    ) {
      j += 1
    }
    const stayedMs = points[j - 1]!.recordedAt.getTime() - point.recordedAt.getTime()
    if (j - 1 > i && stayedMs > gapMs) {
      // The journey ends with the fix that arrived. The last fix inside the
      // stop is the one that left, and it begins the next journey.
      runs.push({ points: current, closedByStop: true })
      current = []
      i = j - 1
      continue
    }
    i += 1
  }
  if (current.length > 0) runs.push({ points: current, closedByStop: false })
  return runs
}

/**
 * One account can hold a session per device, and each of them uploads. Merged
 * into a single sequence, a tablet left at home teleports the driving phone's
 * path across town and back on every fix it sends, which multiplies the trip's
 * distance and its average speed.
 */
function groupByDevice(rows: Candidate[]): Array<[string | null, Candidate[]]> {
  const byDevice = new Map<string | null, Candidate[]>()
  for (const row of rows) {
    const bucket = byDevice.get(row.deviceId)
    if (bucket) bucket.push(row)
    else byDevice.set(row.deviceId, [row])
  }
  // Densest reporter first, so when two devices rode along together the copy
  // that becomes the trip is the better sampled one. The sort is stable, so
  // devices that reported equally often keep earliest-fix-first order.
  return [...byDevice].sort((a, b) => b[1].length - a[1].length)
}

const deviceMatches = (deviceId: string | null) =>
  deviceId === null ? isNull(locationPoints.deviceId) : eq(locationPoints.deviceId, deviceId)

/**
 * A parked phone with the app open reports on a timer. Those fixes say the
 * phone is still there, not that it is going anywhere, so they must neither
 * extend a trip nor keep it from closing: read as candidates they would pad a
 * drive with stationary points, and read as "still reporting" they would hold
 * the idle gap open for as long as the app stayed on screen.
 */
const notHeartbeat = () => ne(locationPoints.source, "heartbeat")

/**
 * A network estimate says roughly where the phone is, and roughly is a few
 * hundred metres. One of them between two fixes at home drew an 880 m trip
 * from home to home, and a night of them on the same spot down the road
 * drew a trip there and a trip back. A real journey has sharper fixes to
 * be read from, so the estimates are left out of the path altogether.
 */
const notCoarse = () =>
  or(
    isNull(locationPoints.accuracyMeters),
    lte(locationPoints.accuracyMeters, DEFAULTS.coarseFixAccuracyMeters),
  )

/**
 * The newest segment counts as closed only if this device has been quiet for a
 * full idle gap since. Otherwise the journey may still be under way, and
 * cutting it here would turn one drive into two trips.
 *
 * Breadcrumbs that already belong to a trip do not count as reporting. A
 * retried upload lands the START of a drive whose remainder is already a trip,
 * and treating the fixes on the far side of it as "still to come" holds that
 * segment open on every pass, so it is never merged into the trip it belongs
 * to and its breadcrumbs belong to nothing for good.
 */
async function hasGoneQuiet(
  db: Database,
  userId: string,
  deviceId: string | null,
  segment: Candidate[],
  gapMs: number,
  now: Date,
  bridges: Bridges,
): Promise<boolean> {
  const last = segment[segment.length - 1]!
  const [newer] = await db
    .select(candidateColumns)
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        deviceMatches(deviceId),
        gt(locationPoints.recordedAt, last.recordedAt),
        isNull(locationPoints.tripId),
        notHeartbeat(),
        notCoarse(),
      ),
    )
    .orderBy(asc(locationPoints.recordedAt))
    .limit(1)
  if (!newer) return now.getTime() - last.recordedAt.getTime() > gapMs
  if (newer.recordedAt.getTime() - last.recordedAt.getTime() <= gapMs) return false
  // The next fix has not settled yet, but it already says whether the
  // silence before it was travel. If it was, the run stays open for it.
  const prior = segment[segment.length - 2]
  return !bridges(last, newer, wasTravelling(prior, last, DEFAULTS.tripStopRadiusMeters))
}

/** What became of a closed run: a trip of its own, part of one, or nothing. */
type Outcome = "filed" | "joined" | "refused"

async function persistSegment(
  db: Database,
  pass: Pass,
  deviceId: string | null,
  segment: Candidate[],
): Promise<Outcome> {
  const first = segment[0]!
  const last = segment[segment.length - 1]!
  const stopRadius = DEFAULTS.tripStopRadiusMeters

  // The head of this run may already be a trip. A device draining a backlog
  // hands us the rest of a journey after the sweep that closed it, and a run
  // long enough to fill a whole page is closed early on purpose. Growing that
  // trip keeps one drive one trip instead of cutting it at whichever boundary
  // the upload or the page limit happened to fall on. The seam is judged by
  // the same rule as any other silence: within the idle gap, or travelled
  // through.
  const previous = await lastTrippedPoints(db, pass.userId, deviceId, first.recordedAt)
  const joinsPrevious =
    previous &&
    (first.recordedAt.getTime() - previous.last.recordedAt.getTime() <= pass.gapMs ||
      pass.bridges(previous.last, first, wasTravelling(previous.prior, previous.last, stopRadius)))

  // And so may its tail. The upload holding the first half of a drive can fail
  // while the batches behind it get through, so the retry has to find the trip
  // that already owns the rest of the journey rather than file the beginning
  // of it as a second one.
  const next = await firstTrippedPoint(db, pass.userId, deviceId, last.recordedAt)
  const joinsNext =
    next &&
    (next.recordedAt.getTime() - last.recordedAt.getTime() <= pass.gapMs ||
      pass.bridges(last, next, wasTravelling(segment[segment.length - 2], last, stopRadius)))

  if (joinsPrevious && joinsNext && previous.last.tripId !== next.tripId) {
    // This run closes the gap between two trips, so by the same idle gap that
    // decides every other boundary the three of them are one journey.
    await absorbTrip(db, pass, previous.last.tripId, next.tripId, segment)
    return "joined"
  }
  if (joinsPrevious) {
    await extendTrip(db, pass, previous.last.tripId, segment)
    return "joined"
  }
  if (joinsNext) {
    await extendTrip(db, pass, next.tripId, segment)
    return "joined"
  }

  const columns = tripColumns(segment, pass.places)
  // Three fixes make a path. Two make one only when each is inside a place
  // the family named, and not the same one: a phone that reported at the
  // door and again at a friend's has been somewhere, however little it said
  // on the way.
  const placeToPlace =
    columns.startPlaceId != null &&
    columns.endPlaceId != null &&
    columns.startPlaceId !== columns.endPlaceId
  if (segment.length < 3 && !(segment.length === 2 && placeToPlace)) return "refused"

  const durationSeconds = (columns.endedAt.getTime() - columns.startedAt.getTime()) / 1000
  if (durationSeconds < DEFAULTS.tripMinDurationSeconds) return "refused"
  if (columns.distanceMeters / durationSeconds > MAX_AVERAGE_MPS) return "refused"

  // The length rules keep GPS drift around a house from becoming a trip. A
  // journey from one place the family named to another is what they named
  // them for, and the feed has already called it "left" and "arrived";
  // the trips list agrees with it however short the road between them.
  if (!placeToPlace) {
    if (columns.distanceMeters < DEFAULTS.tripMinDistanceMeters) return "refused"
    // A loop back to its own start is still a trip, but a jittery stationary
    // phone is not. Path length from noise grows with the number of samples,
    // so a limit on it is really a limit on how densely the phone reported.
    // How far the phone ever got from where it started does not grow with
    // sampling.
    if (excursionMeters(segment) < MIN_EXCURSION_METERS) return "refused"
  }

  // An afternoon pottering about a large garden clears everything above too:
  // the path grows with every wander and the excursion can pass 150 m inside
  // a place drawn 200 m wide. A journey that starts inside a place has to
  // leave it. A walk to a friend's house is a journey; a walk to the shed is
  // not.
  if (!leavesStartPlace(segment, pass.places)) return "refused"

  // A phone in the cradle and a tablet in the footwell both report the drive
  // they shared, and one journey is one line in the history. The second copy
  // is left as breadcrumbs rather than filed as a journey of its own.
  if (await duplicatesRecordedJourney(db, pass.userId, segment)) return "refused"

  const [trip] = await db
    .insert(trips)
    .values({ userId: pass.userId, ...columns })
    .returning({ id: trips.id })

  if (!trip) return "refused"

  await claimPoints(db, trip.id, segment)
  // Only here, never on the two merge paths above. A trip that grows when a
  // straggler lands has already been announced, and one drive is one line.
  await announceTrip(db, pass, columns)
  return "filed"
}

/** For each device, when the trips already filed in the window began and ended. */
async function filedIntervals(
  db: Database,
  userId: string,
  after: Date,
  before: Date,
): Promise<Map<string | null, Array<[number, number]>>> {
  const rows = await db
    .select({
      deviceId: locationPoints.deviceId,
      from: sql<string | Date>`min(${locationPoints.recordedAt})`,
      to: sql<string | Date>`max(${locationPoints.recordedAt})`,
    })
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        gt(locationPoints.recordedAt, after),
        lt(locationPoints.recordedAt, before),
        isNotNull(locationPoints.tripId),
      ),
    )
    .groupBy(locationPoints.deviceId, locationPoints.tripId)
  const byDevice = new Map<string | null, Array<[number, number]>>()
  for (const row of rows) {
    const span: [number, number] = [new Date(row.from).getTime(), new Date(row.to).getTime()]
    const bucket = byDevice.get(row.deviceId)
    if (bucket) bucket.push(span)
    else byDevice.set(row.deviceId, [span])
  }
  return byDevice
}

function filedBetween(spans: Array<[number, number]> | undefined, from: Date, to: Date): boolean {
  if (!spans) return false
  return spans.some(([start, end]) => end > from.getTime() && start < to.getTime())
}

/**
 * The last breadcrumb from this device that already belongs to a trip, and
 * the one before it, which is what says whether the trip ended at a stop or
 * mid-drive.
 */
async function lastTrippedPoints(
  db: Database,
  userId: string,
  deviceId: string | null,
  before: Date,
): Promise<{ last: Candidate & { tripId: string }; prior: Candidate | undefined } | null> {
  const rows = await db
    .select({ ...candidateColumns, tripId: locationPoints.tripId })
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        deviceMatches(deviceId),
        lt(locationPoints.recordedAt, before),
        // Nothing further off is ever joined, and the index has no trip in it,
        // so an open end walks weeks of unfiled fixes to learn that.
        gte(locationPoints.recordedAt, new Date(before.getTime() - MAX_BRIDGED_SILENCE_MS)),
        isNotNull(locationPoints.tripId),
      ),
    )
    .orderBy(desc(locationPoints.recordedAt))
    .limit(2)
  const [last, prior] = rows
  if (!last?.tripId) return null
  const owner = last.tripId
  // The fix before counts only when it belongs to the same trip.
  return {
    last: { ...last, tripId: owner },
    prior: prior && prior.tripId === owner ? prior : undefined,
  }
}

/** The first breadcrumb from this device, after `after`, that belongs to a trip. */
async function firstTrippedPoint(
  db: Database,
  userId: string,
  deviceId: string | null,
  after: Date,
): Promise<(Candidate & { tripId: string }) | null> {
  const [row] = await db
    .select({ ...candidateColumns, tripId: locationPoints.tripId })
    .from(locationPoints)
    .where(
      and(
        eq(locationPoints.userId, userId),
        deviceMatches(deviceId),
        gt(locationPoints.recordedAt, after),
        lte(locationPoints.recordedAt, new Date(after.getTime() + MAX_BRIDGED_SILENCE_MS)),
        isNotNull(locationPoints.tripId),
      ),
    )
    .orderBy(asc(locationPoints.recordedAt))
    .limit(1)
  return row?.tripId ? { ...row, tripId: row.tripId } : null
}

async function extendTrip(
  db: Database,
  pass: Pass,
  tripId: string,
  segment: Candidate[],
): Promise<void> {
  await claimPoints(db, tripId, segment)
  await recomputeTrip(db, pass, tripId)
}

/**
 * Folds `victim` into `target` and drops it. The breadcrumbs move first, so a
 * pass interrupted between the two statements leaves every fix on a trip that
 * exists rather than on one that does not.
 */
async function absorbTrip(
  db: Database,
  pass: Pass,
  targetId: string,
  victimId: string,
  segment: Candidate[],
): Promise<void> {
  await claimPoints(db, targetId, segment)
  await db
    .update(locationPoints)
    .set({ tripId: targetId })
    .where(and(eq(locationPoints.userId, pass.userId), eq(locationPoints.tripId, victimId)))
  await db.delete(trips).where(eq(trips.id, victimId))
  await recomputeTrip(db, pass, targetId)
}

/**
 * Recompute from every breadcrumb the trip now owns rather than patching the
 * stored totals, so the summary matches the path the detail screen draws.
 */
async function recomputeTrip(db: Database, pass: Pass, tripId: string): Promise<void> {
  const points = await db
    .select({
      recordedAt: locationPoints.recordedAt,
      lat: locationPoints.lat,
      lon: locationPoints.lon,
      speedMps: locationPoints.speedMps,
      accuracyMeters: locationPoints.accuracyMeters,
    })
    .from(locationPoints)
    .where(eq(locationPoints.tripId, tripId))
    .orderBy(asc(locationPoints.recordedAt))
  if (points.length === 0) return

  await db.update(trips).set(tripColumns(points, pass.places)).where(eq(trips.id, tripId))
}

async function claimPoints(db: Database, tripId: string, segment: Candidate[]): Promise<void> {
  await db
    .update(locationPoints)
    .set({ tripId })
    .where(
      inArray(
        locationPoints.id,
        segment.map((p) => p.id),
      ),
    )
}

/**
 * Tells the circles that may hear it that a journey finished.
 *
 * A distance, a top speed and "Home to School" are all things derived from
 * where somebody was, so this goes only to circles they shared precisely with
 * for the whole journey, and only where the circle keeps history at all.
 *
 * Its ends are the ones the fence recorded in that circle, never a radius of
 * its own, which can call a stop "School" a few metres short of where the
 * fence would and say so before any arrival does. A journey that ended at a
 * named place is the arrival's news, and the arrival already says how far and
 * how long, so that trip goes to the feed only. One that ended anywhere else
 * still tells the family the journey is over.
 */
async function announceTrip(db: Database, pass: Pass, columns: TripColumns): Promise<void> {
  const audience = await pass.audience()
  // A circle hears about a journey only if it was allowed to watch all of it.
  // One that was paused or approximate when the trip began would otherwise be
  // told where it started and how far it went.
  const circleIds = audience.circles
    .filter((circle) => !circle.since || circle.since.getTime() <= columns.startedAt.getTime())
    .map((circle) => circle.circleId)
  if (circleIds.length === 0) return

  // Pushing a drive that finished hours ago would announce a backlog as if it
  // were happening now. The feed still gets the line, dated when it happened.
  const fresh = pass.now.getTime() - columns.endedAt.getTime() < PLACE_NEWS_CATCH_UP_MS
  const durationSeconds = Math.max(
    0,
    Math.round((columns.endedAt.getTime() - columns.startedAt.getTime()) / 1000),
  )

  for (const circleId of circleIds) {
    const ends = await fenceEnds(db, pass.userId, circleId, columns)
    // Where it began names nothing the family was told otherwise, so a start
    // the fence never saw them leave, such as the first fix it ever judged,
    // is named by the rule every reader uses.
    const from =
      ends.from ??
      placeAt(
        pass.places.filter((place) => place.circleId === circleId),
        { lat: columns.startLat, lon: columns.startLon },
      )?.name ??
      null
    const to = ends.to
    const summary = `${audience.name} travelled ${journey(columns.distanceMeters, from, to)}`

    let notify: Parameters<typeof recordEvent>[1]["notify"]
    if (fresh && !to) {
      const wording: Wording = {
        who: audience.name,
        kind: "stop",
        place: null,
        journey: { from, meters: columns.distanceMeters, seconds: durationSeconds },
        at: columns.endedAt.toISOString(),
        lateAfter: new Date(
          columns.endedAt.getTime() + TRIP_KNOWN_AFTER_MS + LATE_AFTER_MS,
        ).toISOString(),
      }
      const { body, line } = wordPlaceNews(wording, DEFAULT_READER, columns.endedAt)
      notify = {
        title: "Trip finished",
        body,
        group: outingGroup(pass.userId, audience.name, line),
        data: { userId: pass.userId, occurredAt: columns.endedAt.toISOString(), wording },
      }
    }

    const event = await recordEvent(db, {
      circleId,
      type: "trip_completed",
      actorUserId: pass.userId,
      occurredAt: columns.endedAt,
      deferBroadcast: true,
      payload: {
        distanceMeters: columns.distanceMeters,
        durationSeconds,
        startPlaceName: from,
        endPlaceName: to,
        endedAt: columns.endedAt.toISOString(),
      },
      summary,
      notify,
    })
    // A backlog can hold hundreds, and an open app has no use for a frame each.
    if (pass.broadcasts.length < MAX_FRAMES_PER_PASS) pass.broadcasts.push({ circleId, event })
  }
}

/**
 * Where the fence saw this journey begin and end in one circle, the first
 * departure during it and the last arrival it did not then leave again. Two
 * places crossed on the same fix are the one that fix is most specifically
 * at, the same rule the fence tells the family by.
 */
async function fenceEnds(
  db: Database,
  userId: string,
  circleId: string,
  columns: Pick<TripColumns, "startedAt" | "endedAt">,
): Promise<{ from: string | null; to: string | null }> {
  const rows = await db
    .select({
      type: placeEvents.type,
      placeId: placeEvents.placeId,
      occurredAt: placeEvents.occurredAt,
      name: places.name,
      radiusMeters: places.radiusMeters,
    })
    .from(placeEvents)
    .innerJoin(places, eq(places.id, placeEvents.placeId))
    .where(
      and(
        eq(placeEvents.userId, userId),
        eq(placeEvents.circleId, circleId),
        gte(placeEvents.occurredAt, columns.startedAt),
        lte(placeEvents.occurredAt, new Date(columns.endedAt.getTime() + ARRIVAL_AFTER_TRIP_MS)),
      ),
    )
    .orderBy(asc(placeEvents.occurredAt), asc(placeEvents.id))

  const ended = columns.endedAt.getTime()
  const departures = rows.filter((row) => row.type === "leave" && row.occurredAt.getTime() <= ended)
  const arrivals = rows.filter(
    (row) =>
      row.type === "arrive" &&
      !rows.some(
        (other) =>
          other.type === "leave" &&
          other.placeId === row.placeId &&
          other.occurredAt > row.occurredAt &&
          other.occurredAt.getTime() <= ended,
      ),
  )
  const specific = (candidates: typeof rows, at: Date | undefined) =>
    candidates
      .filter((row) => row.occurredAt.getTime() === at?.getTime())
      .sort((a, b) => a.radiusMeters - b.radiusMeters || (a.placeId < b.placeId ? -1 : 1))[0]
      ?.name ?? null

  return {
    from: specific(departures, departures[0]?.occurredAt),
    to: specific(arrivals, arrivals.at(-1)?.occurredAt),
  }
}

function distanceText(distanceMeters: number): string {
  return distanceMeters >= 1000 ? `${(distanceMeters / 1000).toFixed(1)} km` : `${distanceMeters} m`
}

/** "4.2 km from Home to Work", naming whichever ends were saved places. */
function journey(distanceMeters: number, from: string | null, to: string | null): string {
  const distance = distanceText(distanceMeters)
  if (from && to) return `${distance} from ${from} to ${to}`
  if (to) return `${distance} to ${to}`
  if (from) return `${distance} from ${from}`
  return distance
}

async function loadAudience(db: Database, userId: string, now: Date): Promise<Audience> {
  const [actor] = await db
    .select({ displayName: users.displayName })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)

  const rows = await db
    .select({
      circleId: circleMembers.circleId,
      sharingState: circleMembers.sharingState,
      pausedUntil: circleMembers.pausedUntil,
      resumeToState: circleMembers.resumeToState,
      preciseSince: circleMembers.preciseSince,
      settings: circles.settings,
    })
    .from(circleMembers)
    .innerJoin(circles, eq(circles.id, circleMembers.circleId))
    .where(eq(circleMembers.userId, userId))

  return {
    name: actor?.displayName ?? "Someone",
    circles: rows.flatMap((row) => {
      const stretch = row.settings.allowHistory ? preciseStretch(row, now) : null
      return stretch ? [{ circleId: row.circleId, since: stretch.since }] : []
    }),
  }
}

function tripColumns(points: Fix[], placeRows: PlaceRow[]) {
  const first = points[0]!
  const last = points[points.length - 1]!
  const distance = pathDistanceMeters(points.map((p) => ({ lat: p.lat, lon: p.lon })))
  const durationSeconds = (last.recordedAt.getTime() - first.recordedAt.getTime()) / 1000

  return {
    startedAt: first.recordedAt,
    endedAt: last.recordedAt,
    distanceMeters: Math.round(distance),
    // The same rule the speed alert quotes, so the card can never deny the
    // number the family was already told.
    maxSpeedMps: agreedMaxSpeedMps(points, DEFAULTS.tripIdleGapSeconds * 1000),
    avgSpeedMps: durationSeconds > 0 ? distance / durationSeconds : null,
    pointCount: points.length,
    startLat: first.lat,
    startLon: first.lon,
    endLat: last.lat,
    endLon: last.lon,
    startPlaceId: placeContaining(placeRows, first) ?? null,
    endPlaceId: placeContaining(placeRows, last) ?? null,
  }
}

/**
 * Whether this run is a second device's copy of a journey already on record.
 *
 * Time overlap alone would be wrong: a phone in a car and a tablet somebody
 * else took on a bus move at the same moment and are two journeys. So the run
 * is compared against where the recorded journey actually was at each of these
 * instants, and only a run that travelled with it counts as the same drive.
 */
async function duplicatesRecordedJourney(
  db: Database,
  userId: string,
  segment: Candidate[],
): Promise<boolean> {
  const first = segment[0]!
  const last = segment[segment.length - 1]!
  const spanMs = last.recordedAt.getTime() - first.recordedAt.getTime()

  const overlapping = await db
    .select({ id: trips.id, startedAt: trips.startedAt, endedAt: trips.endedAt })
    .from(trips)
    .where(
      and(
        eq(trips.userId, userId),
        lt(trips.startedAt, last.recordedAt),
        gt(trips.endedAt, first.recordedAt),
      ),
    )

  for (const trip of overlapping) {
    const shared =
      Math.min(last.recordedAt.getTime(), trip.endedAt.getTime()) -
      Math.max(first.recordedAt.getTime(), trip.startedAt.getTime())
    // A brush past the end of an earlier drive is a different journey, however
    // close the two happened to pass.
    if (spanMs > 0 && shared / spanMs < SAME_JOURNEY_OVERLAP) continue

    const path = await db
      .select({
        recordedAt: locationPoints.recordedAt,
        lat: locationPoints.lat,
        lon: locationPoints.lon,
      })
      .from(locationPoints)
      .where(eq(locationPoints.tripId, trip.id))
      .orderBy(asc(locationPoints.recordedAt))

    if (rodeAlong(segment, path)) return true
  }

  return false
}

/**
 * Whether these fixes sit on that path at the same instants. Each one is
 * measured against where the path was between the two fixes either side of it,
 * not against the nearest recorded fix: two receivers in one car sample on
 * their own schedules, and at motorway speed the nearest recorded fix can be
 * half a sampling interval down the road.
 */
function rodeAlong(segment: Candidate[], path: Trace[]): boolean {
  if (path.length < 2) return false
  const from = path[0]!.recordedAt.getTime()
  const to = path[path.length - 1]!.recordedAt.getTime()

  let bracket = 0
  let compared = 0
  let agreed = 0

  for (const fix of segment) {
    const at = fix.recordedAt.getTime()
    if (at < from || at > to) continue
    while (bracket + 2 < path.length && path[bracket + 1]!.recordedAt.getTime() < at) bracket += 1
    compared += 1
    const where = positionBetween(path[bracket]!, path[bracket + 1]!, at)
    if (haversineMeters(fix, where) <= SAME_JOURNEY_TOLERANCE_METERS) agreed += 1
  }

  if (compared < 3) return false
  return agreed / compared >= SAME_JOURNEY_AGREEMENT
}

function positionBetween(from: Trace, to: Trace, atMs: number): { lat: number; lon: number } {
  const span = to.recordedAt.getTime() - from.recordedAt.getTime()
  const travelled =
    span > 0 ? Math.min(1, Math.max(0, (atMs - from.recordedAt.getTime()) / span)) : 0
  return {
    lat: from.lat + (to.lat - from.lat) * travelled,
    lon: from.lon + (to.lon - from.lon) * travelled,
  }
}

/** The furthest any fix in the segment got from where the segment started. */
function excursionMeters(points: Fix[]): number {
  const first = points[0]!
  let farthest = 0
  for (const point of points) {
    const distance = haversineMeters(first, point)
    if (distance > farthest) farthest = distance
  }
  return farthest
}

/**
 * Whether a run that began inside a place ever got clear of it. The buffer
 * is the one the arrival detector uses on the way out, so a run the feed
 * never called "left" cannot be filed as a trip either.
 */
function leavesStartPlace(points: Fix[], placeRows: PlaceRow[]): boolean {
  const first = points[0]!
  const startPlaceId = placeContaining(placeRows, first)
  if (!startPlaceId) return true
  const place = placeRows.find((row) => row.id === startPlaceId)
  if (!place) return true
  const clear = place.radiusMeters + DEFAULTS.geofenceExitBufferMeters
  return points.some((point) => haversineMeters(point, { lat: place.lat, lon: place.lon }) > clear)
}

function placeContaining(placeRows: PlaceRow[], point: { lat: number; lon: number }) {
  return placeAt(placeRows, point)?.id
}

async function placesVisibleTo(db: Database, userId: string) {
  return db
    .select({
      id: places.id,
      circleId: places.circleId,
      name: places.name,
      lat: places.lat,
      lon: places.lon,
      radiusMeters: places.radiusMeters,
    })
    .from(places)
    .innerJoin(circleMembers, eq(circleMembers.circleId, places.circleId))
    .where(eq(circleMembers.userId, userId))
}

async function advanceWatermark(db: Database, userId: string, until: Date): Promise<void> {
  await db
    .insert(userPresence)
    .values({ userId, tripsProcessedUntil: until })
    .onConflictDoUpdate({
      target: userPresence.userId,
      set: {
        tripsProcessedUntil: sql`greatest(coalesce(${userPresence.tripsProcessedUntil}, to_timestamp(0)), excluded.trips_processed_until)`,
      },
    })
}
