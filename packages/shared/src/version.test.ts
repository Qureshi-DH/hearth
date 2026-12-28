import { describe, expect, it } from "vitest"

import { versionBefore } from "./version"

describe("versionBefore", () => {
  it("compares numbers, not text", () => {
    expect(versionBefore("1.3.2", "1.3.5")).toBe(true)
    expect(versionBefore("1.3.10", "1.3.9")).toBe(false)
    expect(versionBefore("1.3.5", "1.3.5")).toBe(false)
    expect(versionBefore("2.0.0", "1.9.9")).toBe(false)
  })

  it("does not call a phone old for want of a version", () => {
    expect(versionBefore(null, "1.3.5")).toBe(false)
    expect(versionBefore("dev", "1.3.5")).toBe(false)
  })
})
