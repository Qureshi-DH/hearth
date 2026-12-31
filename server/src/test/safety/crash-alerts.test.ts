import { RECOMMENDED_APP_VERSION } from "@hearth/shared"
import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

import { getDb } from "../../db/client"
import { askToUpdate } from "../../jobs/scheduler"
import { closeSettledCrashAlerts, remindOpenCrashAlerts } from "../../services/crash-alerts"
import { LEGACY_INCIDENT_NOTE } from "../../services/sos"
import {
  clearOutbox,
  createCircle,
  createPlace,
  joinCircle,
  registerUser,
  sessionIdOf,
  startTestApp,
  uploadFixes,
  type TestContext,
} from "../helpers"

/**
 * Alerts a phone raises by itself. One family's phones raised twenty in two
 * months, all false, and most stood open for days.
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

const STREET = { lat: 51.4545, lon: -2.5879 }
const HOME = { lat: 51.5, lon: -2.6 }
const MINUTE = 60_000
type Registered = Awaited<ReturnType<typeof registerUser>>

async function family(appVersion: string = RECOMMENDED_APP_VERSION) {
  const mum = await registerUser(ctx.app, { displayName: "Mum" })
  const circle = await createCircle(ctx.app, mum.headers)
  const sam = await registerUser(ctx.app, { displayName: "Sam" })
  const invite = await ctx.app.inject({
    method: "POST",
    url: `/api/v1/circles/${circle.id}/invites`,
    headers: mum.headers,
    payload: {},
  })
  await joinCircle(ctx.app, sam.headers, invite.json().code)
  await ctx.app.inject({
    method: "PATCH",
    url: `/api/v1/circles/${circle.id}`,
    headers: mum.headers,
    payload: { settings: { incidentDetection: true } },
  })
  await getDb().execute(
    sql`update sessions set app_version = ${appVersion}, push_token = 'ExponentPushToken[x]', last_used_at = now() where id = ${sessionIdOf(sam.accessToken)}::uuid`,
  )
  await clearOutbox()
  return { mum, sam, circleId: circle.id as string }
}

const raise = (who: Registered, circleId: string, payload: object) =>
  ctx.app.inject({
    method: "POST",
    url: `/api/v1/circles/${circleId}/sos`,
    headers: who.headers,
    payload,
  })
const crash = (who: Registered, circleId: string) =>
  raise(who, circleId, { note: LEGACY_INCIDENT_NOTE })
const rows = async <T>(query: ReturnType<typeof sql>) =>
  (await getDb().execute(query)) as unknown as T[]
const pushes = (type: string) =>
  rows<{ title: string; channel: string; user_id: string }>(
    sql`select title, channel, user_id from notification_outbox where data->>'type' = ${type}`,
  )
const open = () =>
  rows<{ id: string; reason: string }>(
    sql`select id, reason from sos_alerts where resolved_at is null`,
  )
const age = (minutes: number) =>
  getDb().execute(
    sql`update sos_alerts set started_at = started_at - make_interval(mins => ${minutes})`,
  )
const fix = (
  agoSeconds: number,
  at: { lat: number; lon: number },
  speedMps: number,
  activity: "driving" | "walking" | "still" = "driving",
) => ({
  ...at,
  speedMps,
  activity,
  accuracyMeters: 8,
  recordedAt: new Date(Date.now() - agoSeconds * 1000).toISOString(),
})

/** Prompt fixes across the jolt from a phone that is going nowhere. */
const DROPPED = () => [fix(70, STREET, 0.3), fix(50, STREET, 0), fix(30, STREET, 0)]

/** As a phone with signal sends them, each as it is taken. */
const onTime = (who: Registered) =>
  getDb().execute(
    sql`update location_points set received_at = recorded_at + interval '1 second' where user_id = ${who.user.id}::uuid`,
  )

describe("SOS over an open crash alert", () => {
  it("rings the family for a press, however long the crash alert was open", async () => {
    const { mum, sam, circleId } = await family()
    await crash(sam, circleId)
    expect((await pushes("sos_started"))[0]!.title).toBe("🚨 Possible crash: Sam")
    await clearOutbox()

    const pressed = await raise(sam, circleId, { note: "help" })
    expect(pressed.statusCode).toBe(201)
    expect(pressed.json()).toMatchObject({ reason: "sos", note: "help" })
    const told = await pushes("sos_started")
    expect(told).toEqual([
      expect.objectContaining({ title: "🚨 SOS from Sam", user_id: mum.user.id }),
    ])
    expect(await open()).toEqual([expect.objectContaining({ reason: "sos" })])
  })

  it("rings again for a second crash, but not for a retry of the first", async () => {
    const { sam, circleId } = await family()
    await crash(sam, circleId)
    expect((await crash(sam, circleId)).statusCode).toBe(200)
    expect(await pushes("sos_started")).toHaveLength(1)
    await age(45)
    expect((await crash(sam, circleId)).statusCode).toBe(201)
    expect(await pushes("sos_started")).toHaveLength(2)
    expect(await open()).toHaveLength(1)
  })

  it("never refuses a press because of crash alerts before it", async () => {
    const { sam, circleId } = await family()
    for (let i = 0; i < 6; i += 1) {
      await crash(sam, circleId)
      await getDb().execute(sql`update sos_alerts set resolved_at = now()`)
    }
    expect((await raise(sam, circleId, {})).statusCode).toBe(201)
  })

  it("rings again over an SOS somebody forgot to close", async () => {
    const { sam, circleId } = await family()
    await raise(sam, circleId, {})
    await age(13 * 60)
    expect((await raise(sam, circleId, {})).statusCode).toBe(201)
    expect(await pushes("sos_started")).toHaveLength(2)
  })

  it("leaves a pressed SOS standing when the phone then reports a crash", async () => {
    const { sam, circleId } = await family()
    await raise(sam, circleId, {})
    await age(45)
    expect((await crash(sam, circleId)).statusCode).toBe(200)
    expect(await open()).toEqual([expect.objectContaining({ reason: "sos" })])
  })
})

describe("a crash alert whose person is back to normal", () => {
  it("closes once they arrive at a saved place, and tells the family", async () => {
    const { mum, sam, circleId } = await family()
    await createPlace(ctx.app, mum.headers, circleId, { name: "Home", ...HOME, radiusMeters: 100 })
    await uploadFixes(ctx.app, sam.headers, [fix(3000, STREET, 0)])
    await crash(sam, circleId)
    await age(50)
    expect(await closeSettledCrashAlerts(getDb())).toBe(0)

    await uploadFixes(ctx.app, sam.headers, [fix(400, HOME, 0, "still"), fix(20, HOME, 0, "still")])
    await clearOutbox()
    expect(await closeSettledCrashAlerts(getDb())).toBe(1)
    expect(await open()).toEqual([])
    expect((await pushes("sos_resolved")).map((row) => row.title)).toContain("Crash alert closed")
  })

  it("stays open while they are only driven past one", async () => {
    const { mum, sam, circleId } = await family()
    await createPlace(ctx.app, mum.headers, circleId, { name: "Home", ...HOME, radiusMeters: 100 })
    await uploadFixes(ctx.app, sam.headers, [fix(3000, STREET, 0)])
    await crash(sam, circleId)
    await age(50)
    await uploadFixes(ctx.app, sam.headers, [fix(30, HOME, 14)])
    expect(await closeSettledCrashAlerts(getDb())).toBe(0)
  })

  it("stays open for a jump of the GPS into a place next door, or one the size of a town", async () => {
    const { mum, sam, circleId } = await family()
    const nextDoor = { lat: STREET.lat + 0.001, lon: STREET.lon }
    const town = { lat: STREET.lat + 0.04, lon: STREET.lon }
    await uploadFixes(ctx.app, sam.headers, [fix(3000, STREET, 0)])
    await crash(sam, circleId)
    await age(50)
    await createPlace(ctx.app, mum.headers, circleId, {
      name: "Shop",
      ...nextDoor,
      radiusMeters: 60,
    })
    await uploadFixes(ctx.app, sam.headers, [fix(500, nextDoor, 0), fix(20, nextDoor, 0)])
    expect(await closeSettledCrashAlerts(getDb())).toBe(0)
    await createPlace(ctx.app, mum.headers, circleId, { name: "Town", ...town, radiusMeters: 5000 })
    const ward = { lat: town.lat + 0.02, lon: town.lon }
    await uploadFixes(ctx.app, sam.headers, [fix(15, ward, 0), fix(5, ward, 0)])
    await getDb().execute(sql`update place_memberships set since = now() - interval '20 minutes'`)
    expect(await closeSettledCrashAlerts(getDb())).toBe(0)
  })

  it("stays open in a circle they have paused since", async () => {
    const { sam, circleId } = await family()
    await uploadFixes(ctx.app, sam.headers, [fix(3000, STREET, 0)])
    await crash(sam, circleId)
    await age(50)
    await getDb().execute(
      sql`update circle_members set sharing_state = 'paused' where user_id = ${sam.user.id}::uuid`,
    )
    const down = { lat: STREET.lat + 0.002, lon: STREET.lon }
    await uploadFixes(
      ctx.app,
      sam.headers,
      [300, 200, 100].map((s) => fix(s, down, 1.3, "walking")),
    )
    expect(await closeSettledCrashAlerts(getDb())).toBe(0)
  })

  it("closes once they have walked away from it", async () => {
    const { sam, circleId } = await family()
    await uploadFixes(ctx.app, sam.headers, [fix(3000, STREET, 0)])
    await crash(sam, circleId)
    await age(50)
    const down = { lat: STREET.lat + 0.002, lon: STREET.lon }
    await uploadFixes(
      ctx.app,
      sam.headers,
      [300, 200, 100].map((s) => fix(s, down, 1.3, "walking")),
    )
    expect(await closeSettledCrashAlerts(getDb())).toBe(1)
  })

  it("stays open for silence, for a drive that may be an ambulance, and for walking round the car", async () => {
    const { sam, circleId } = await family()
    await uploadFixes(ctx.app, sam.headers, [fix(3000, STREET, 0)])
    await crash(sam, circleId)
    await age(50)
    const far = { lat: STREET.lat + 0.05, lon: STREET.lon }
    await uploadFixes(ctx.app, sam.headers, [
      ...[600, 500, 400].map((s) => fix(s, STREET, 1, "walking")),
      ...[300, 200, 100].map((s) => fix(s, far, 14)),
    ])
    expect(await closeSettledCrashAlerts(getDb())).toBe(0)
    expect(await closeSettledCrashAlerts(getDb(), new Date(Date.now() + 48 * 60 * MINUTE))).toBe(0)
  })

  it("never closes an SOS somebody pressed", async () => {
    const { mum, sam, circleId } = await family()
    await createPlace(ctx.app, mum.headers, circleId, { name: "Home", ...HOME, radiusMeters: 100 })
    await uploadFixes(ctx.app, sam.headers, [fix(3000, STREET, 0)])
    await raise(sam, circleId, {})
    await age(50)
    await uploadFixes(ctx.app, sam.headers, [fix(400, HOME, 0, "still"), fix(20, HOME, 0, "still")])
    expect(await closeSettledCrashAlerts(getDb())).toBe(0)
  })

  it("asks the person, and not the family, while it stays open", async () => {
    const { sam, circleId } = await family()
    await crash(sam, circleId)
    expect(await remindOpenCrashAlerts(getDb())).toBe(0)
    await age(31)
    expect(await remindOpenCrashAlerts(getDb())).toBe(1)
    expect(await remindOpenCrashAlerts(getDb())).toBe(0)
    expect((await pushes("sos_reminder")).map((row) => row.user_id)).toEqual([sam.user.id])
  })
})

describe("a crash reported by an app that never asked GPS", () => {
  it("is something to check on, not an SOS, when nothing was driving", async () => {
    const { sam, circleId } = await family("1.3.2")
    await uploadFixes(ctx.app, sam.headers, DROPPED())
    await onTime(sam)
    const answer = await crash(sam, circleId)
    // The old app needs an alert back, or it asks again until it gets one.
    expect(answer.statusCode).toBe(200)
    expect(answer.json().resolvedAt).not.toBeNull()
    expect(await open()).toEqual([])
    expect(await pushes("sos_started")).toEqual([])
    expect(await pushes("possible_incident")).toEqual([
      expect.objectContaining({ title: "Check on Sam", channel: "alerts" }),
    ])
    await crash(sam, circleId)
    expect(await pushes("possible_incident")).toHaveLength(1)
  })

  it("still raises the alarm when the car was at speed and stopped dead", async () => {
    const { sam, circleId } = await family("1.3.2")
    await uploadFixes(ctx.app, sam.headers, [
      fix(60, STREET, 17),
      fix(45, STREET, 0),
      fix(5, STREET, 0),
    ])
    expect((await crash(sam, circleId)).statusCode).toBe(201)
    expect(await pushes("sos_started")).toHaveLength(1)
  })

  it("raises the alarm when the fixes are missing, late, or few", async () => {
    const none = await family("1.3.2")
    expect((await crash(none.sam, none.circleId)).statusCode).toBe(201)
    const few = await family("1.3.2")
    await uploadFixes(ctx.app, few.sam.headers, [fix(40, STREET, 0)])
    expect((await crash(few.sam, few.circleId)).statusCode).toBe(201)
    const late = await family("1.3.2")
    await uploadFixes(ctx.app, late.sam.headers, DROPPED())
    await getDb().execute(
      sql`update location_points set received_at = now() where user_id = ${late.sam.user.id}::uuid`,
    )
    expect((await crash(late.sam, late.circleId)).statusCode).toBe(201)
  })

  it("raises the alarm for a crash inside a place drawn round a town", async () => {
    const { mum, sam, circleId } = await family("1.3.2")
    await createPlace(ctx.app, mum.headers, circleId, { name: "Town", ...HOME, radiusMeters: 5000 })
    const outside = { lat: HOME.lat + 0.02, lon: HOME.lon }
    await uploadFixes(ctx.app, sam.headers, [
      fix(70, outside, 17),
      fix(50, outside, 15),
      fix(30, outside, 0),
    ])
    await onTime(sam)
    expect((await crash(sam, circleId)).statusCode).toBe(201)
  })

  it("does not talk down an alarm that already went out", async () => {
    const { sam, circleId } = await family("1.3.2")
    expect((await crash(sam, circleId)).statusCode).toBe(201)
    await uploadFixes(ctx.app, sam.headers, DROPPED())
    await onTime(sam)
    await crash(sam, circleId)
    expect(await pushes("possible_incident")).toEqual([])
    expect(await open()).toHaveLength(1)
  })

  it("takes a newer app, and a press on any app, at its word", async () => {
    const newer = await family("1.3.5")
    expect((await crash(newer.sam, newer.circleId)).statusCode).toBe(201)
    const older = await family("1.3.2")
    expect((await raise(older.sam, older.circleId, {})).statusCode).toBe(201)
  })
})

describe("phones on an old app", () => {
  it("are asked to update once", async () => {
    await family("1.3.2")
    expect(await askToUpdate(getDb())).toBe(1)
    expect(await askToUpdate(getDb())).toBe(0)
    expect(await pushes("update_app")).toHaveLength(1)
  })

  it("does not ask one that is up to date", async () => {
    await family(RECOMMENDED_APP_VERSION)
    expect(await askToUpdate(getDb())).toBe(0)
  })
})
