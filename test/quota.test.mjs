import test from "node:test"
import assert from "node:assert/strict"
import { beijingTimeToIso, toMagpieUsage } from "../lib/quota.mjs"

const payload = (windows) => ({ code: 0, data: { usage_windows: windows } })

test("toMagpieUsage maps concurrent 5h/7d allowance windows", () => {
  const usage = toMagpieUsage(payload({
    "5h": { enabled: true, limit_credits: "10000", used_credits: "500", remaining_credits: "9500", next_recover_at: "2026-11-29 07:36:34" },
    "7d": { enabled: true, limit_credits: "50000", used_credits: "10000", remaining_credits: "40000", next_recover_at: "2026-12-06 02:36:34" },
  }))
  assert.equal(usage.plan, "TokenPlan")
  assert.equal(usage.windows.length, 2)
  assert.equal(usage.windows[0].used, 5)
  assert.equal(usage.windows[0].amount, 500)
  assert.equal(usage.windows[0].limit, 10000)
  assert.equal(usage.windows[0].unit, "墨点")
  assert.equal(usage.windows[0].display, "500 / 10000 墨点")
  assert.equal(usage.windows[0].balance, undefined)
  assert.equal(usage.windows[0].resetsAt, "2026-11-28T23:36:34.000Z")
  assert.equal(usage.windows[0].span, 5 * 3600)
  assert.equal(usage.windows[1].span, 7 * 86400)
})

test("toMagpieUsage leaves overspend above 100 percent unclamped", () => {
  const usage = toMagpieUsage(payload({
    "5h": { enabled: true, limit_credits: "10000", used_credits: "12000", remaining_credits: "-2000", next_recover_at: "2026-11-29 07:36:34" },
  }))
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].used, 120)
  assert.equal(usage.windows[0].amount, 12000)
  assert.equal(usage.windows[0].balance, undefined)
})

test("toMagpieUsage skips disabled windows and omits invalid reset times", () => {
  const usage = toMagpieUsage(payload({
    "5h": { enabled: false, limit_credits: "10000", used_credits: "0" },
    "7d": { enabled: true, limit_credits: "50000", used_credits: "1", next_recover_at: "not a date" },
  }))
  assert.equal(usage.windows.length, 1)
  assert.equal(usage.windows[0].name, "7 天")
  assert.equal(usage.windows[0].resetsAt, undefined)
})

test("beijingTimeToIso parses Beijing wall-clock time as +08:00", () => {
  assert.equal(beijingTimeToIso("2026-11-29 07:36:34"), "2026-11-28T23:36:34.000Z")
  assert.equal(beijingTimeToIso("2026-11-29T07:36:34+08:00"), "2026-11-28T23:36:34.000Z")
  assert.equal(beijingTimeToIso("bogus"), undefined)
})