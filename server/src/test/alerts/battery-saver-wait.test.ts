import { sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"

import { getDb } from "../../db/client"
import { userPresence } from "../../db/schema"
import { silentPastCutoff } from "../../services/reporting"
import { registerUser, startTestApp, type TestContext } from "../helpers"

/** How long a parked Android phone may be quiet before the family hears of it. */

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

async function quietFor(minutes: number, battery: number, saver: boolean): Promise<boolean> {
  const { user } = await registerUser(ctx.app, { platform: "android" })
  await getDb().execute(sql`
    insert into user_presence (user_id, recorded_at, last_heard_at, activity, battery_level, is_charging, health)
    values (${user.id}::uuid, now() - make_interval(mins => ${minutes}), now() - make_interval(mins => ${minutes}),
      'still', ${battery}, false, ${JSON.stringify({ lowPowerMode: saver })}::jsonb)`)
  const [row] = await getDb()
    .select({ silent: sql<boolean>`${silentPastCutoff(new Date())}` })
    .from(userPresence)
    .where(sql`${userPresence.userId} = ${user.id}::uuid`)
  return row!.silent
}

it("gives a phone on Battery Saver four hours, and any other a hundred minutes", async () => {
  expect(await quietFor(110, 0.6, false)).toBe(true)
  expect(await quietFor(110, 0.6, true)).toBe(false)
  expect(await quietFor(250, 0.6, true)).toBe(true)
})

it("does not wait for one that was running out", async () => {
  expect(await quietFor(110, 0.04, true)).toBe(true)
})
