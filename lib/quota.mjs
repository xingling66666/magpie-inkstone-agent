// TokenPlan credit windows for the account behind the agent channel.

const toNumber = (v) => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim())
  return Number.isFinite(n) ? n : undefined
}

const fmt = (n) => {
  if (!Number.isFinite(n)) return String(n)
  return String(Number(n.toFixed(3)))
}

// Upstream gives Beijing wall-clock time without a zone, e.g. "2026-11-29 07:36:34".
export function beijingTimeToIso(value) {
  if (typeof value !== "string" || !value.trim()) return undefined
  const s = value.trim()
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s)) {
    const ms = Date.parse(s)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
  }
  const iso = s.replace(" ", "T") + "+08:00"
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined
}

function windowOf(name, raw, spanSeconds) {
  if (!raw || typeof raw !== "object" || raw.enabled === false) return null
  const limit = toNumber(raw.limit_credits)
  const used = toNumber(raw.used_credits)
  const remaining = toNumber(raw.remaining_credits)
  const usedAmount = used !== undefined ? used : (limit !== undefined && remaining !== undefined ? limit - remaining : undefined)
  const w = { name }
  // 5h and 7d are concurrent allowance windows, not a prepaid wallet:
  // send used/amount/limit/unit (used may exceed 100 when overspent), never balance.
  if (limit !== undefined && limit > 0 && usedAmount !== undefined) {
    w.used = (usedAmount / limit) * 100
    w.amount = usedAmount
    w.limit = limit
    w.unit = "墨点"
    w.display = `${fmt(usedAmount)} / ${fmt(limit)} 墨点`
  } else if (usedAmount !== undefined) {
    w.amount = usedAmount
    w.unit = "墨点"
  }
  const resetsAt = beijingTimeToIso(raw.next_recover_at)
  if (resetsAt) w.resetsAt = resetsAt
  w.span = spanSeconds
  return w
}

export function toMagpieUsage(payload) {
  const data = payload && typeof payload === "object" ? (payload.data && typeof payload.data === "object" ? payload.data : payload) : {}
  const windows = data.usage_windows && typeof data.usage_windows === "object" ? data.usage_windows : {}
  const out = []
  const w5 = windowOf("5 小时", windows["5h"], 5 * 3600)
  const w7 = windowOf("7 天", windows["7d"], 7 * 86400)
  if (w5) out.push(w5)
  if (w7) out.push(w7)
  return { plan: "TokenPlan", windows: out }
}