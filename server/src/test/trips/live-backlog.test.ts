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
})
