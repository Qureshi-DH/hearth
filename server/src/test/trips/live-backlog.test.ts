import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { getDb } from "../../db/client"
import { detectTripsForUser } from "../../services/trips"
import { registerUser, startTestApp, type TestContext } from "../helpers"

/**
 * A phone on Live leaves a fix a second. Six hours of those sit in the stretch
 * every pass re-reads, and once they filled the page no trip was ever found
 * again. It stopped a whole family's trips for two months.
 */

let ctx: TestContext

beforeAll(async () => {
  ctx = await startTestApp()
})
afterAll(async () => {
  await ctx.close()
})
beforeEach(async () => {
  await ctx.reset()
})

const LIVE_FROM = "2026-05-04T08:00:00Z"
const NOW = new Date("2026-05-04T14:00:00Z")

/** Two hours lying still on Live, already judged, then a drive. */
async function liveThenDrive(metresPerFix: number): Promise<string> {
  const { user } = await registerUser(ctx.app)
  const db = getDb()
  await db.execute(sql`
    insert into location_points (user_id, device_id, recorded_at, received_at, lat, lon, accuracy_meters, speed_mps, source)
    select ${user.id}::uuid, 'phone', at, at, 51.45, -2.58, 8, 0, 'background'
    from generate_series(${LIVE_FROM}::timestamptz, ${LIVE_FROM}::timestamptz + interval '2 hours', interval '1 second') at`)
  await db.execute(sql`
    insert into location_points (user_id, device_id, recorded_at, received_at, lat, lon, accuracy_meters, speed_mps, source)
    select ${user.id}::uuid, 'phone', at, at, 51.45 + n * ${metresPerFix}::float8 / 111195, -2.58, 8, 12, 'background'
    from generate_series(0, 40) n,
      lateral (select ${LIVE_FROM}::timestamptz + interval '150 minutes' + n * interval '30 seconds' as at) t`)
  await db.execute(sql`
    insert into user_presence (user_id, recorded_at, trips_processed_until)
    values (${user.id}::uuid, ${NOW.toISOString()}::timestamptz, ${LIVE_FROM}::timestamptz + interval '2 hours')
    on conflict (user_id) do update set trips_processed_until = excluded.trips_processed_until`)
  return user.id
}

describe("trips after a long spell on Live", () => {
  it("are still found", async () => {
    const userId = await liveThenDrive(360)
    expect(await detectTripsForUser(getDb(), userId, NOW)).toBe(1)
  })

  it("leave out one no vehicle could have made", async () => {
    const userId = await liveThenDrive(30_000)
    expect(await detectTripsForUser(getDb(), userId, NOW)).toBe(0)
  })

  it("keep a drive that one bad fix jumped out of, at its real length", async () => {
    const userId = await liveThenDrive(360)
    await getDb().execute(sql`
      update location_points set lat = lat + 2 where id = (
        select id from location_points where user_id = ${userId}::uuid and speed_mps = 12
        order by recorded_at offset 20 limit 1)`)
    expect(await detectTripsForUser(getDb(), userId, NOW)).toBe(1)
    const [trip] = (await getDb().execute(
      sql`select distance_meters from trips where user_id = ${userId}::uuid`,
    )) as unknown as Array<{ distance_meters: number }>
    expect(trip!.distance_meters).toBeLessThan(16_000)
  })

  it("are filed once each when pages cut through a dense backlog", async () => {
    const { user } = await registerUser(ctx.app)
    const db = getDb()
    // Ten hours at a fix a second, driving for ten minutes in every forty.
    await db.execute(sql`
      insert into location_points (user_id, device_id, recorded_at, received_at, lat, lon, accuracy_meters, speed_mps, source)
      select ${user.id}::uuid, 'phone', at, at,
        51.45 + (floor(s / 2400) * 600 + least(s % 2400, 600)) * 12 / 111195.0, -2.58, 8,
        case when s % 2400 < 600 then 12 else 0 end, 'background'
      from generate_series(0, 36000) s,
        lateral (select ${LIVE_FROM}::timestamptz - interval '20 hours' + s * interval '1 second' as at) t`)
    await db.execute(sql`
      insert into user_presence (user_id, recorded_at, trips_processed_until)
      values (${user.id}::uuid, ${NOW.toISOString()}::timestamptz, ${LIVE_FROM}::timestamptz - interval '21 hours')
      on conflict (user_id) do update set trips_processed_until = excluded.trips_processed_until`)
    for (let pass = 0; pass < 12; pass += 1) await detectTripsForUser(db, user.id, NOW, [])
    const [row] = (await db.execute(sql`
      select count(*)::int n, (
        select count(*)::int from trips a join trips b on a.id < b.id and a.user_id = b.user_id
          and a.started_at < b.ended_at and b.started_at < a.ended_at
        where a.user_id = ${user.id}::uuid) as crossing
      from trips where user_id = ${user.id}::uuid`)) as unknown as Array<{
      n: number
      crossing: number
    }>
    expect(row).toEqual({ n: 15, crossing: 0 })
  })

  it("find a drive uploaded days late behind a mountain of Live", async () => {
    const { user } = await registerUser(ctx.app)
    const db = getDb()
    await db.execute(sql`
      insert into location_points (user_id, device_id, recorded_at, received_at, lat, lon, accuracy_meters, speed_mps, source)
      select ${user.id}::uuid, 'phone', at, at, 51.45, -2.58, 8, 0, 'background'
      from generate_series(${NOW.toISOString()}::timestamptz - interval '19 hours', ${NOW.toISOString()}::timestamptz - interval '10 minutes', interval '1 second') at`)
    await db.execute(sql`
      insert into location_points (user_id, device_id, recorded_at, received_at, lat, lon, accuracy_meters, speed_mps, source)
      select ${user.id}::uuid, 'phone', ${NOW.toISOString()}::timestamptz - interval '30 hours' + n * interval '30 seconds',
        ${NOW.toISOString()}::timestamptz - interval '12 minutes', 51.5 + n * 360 / 111195.0, -2.58, 8, 12, 'background'
      from generate_series(0, 40) n`)
    await db.execute(sql`
      insert into user_presence (user_id, recorded_at, trips_processed_until)
      values (${user.id}::uuid, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz - interval '10 minutes')
      on conflict (user_id) do update set trips_processed_until = excluded.trips_processed_until`)
    expect(await detectTripsForUser(db, user.id, NOW, [])).toBe(1)
  })
})
