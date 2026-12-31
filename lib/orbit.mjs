// HTTP client for the InkStone desktop agent channel (orbit API).
// Protocol notes and review: see docs/protocol-review.md

export const DEFAULT_ORBIT_BASE = "https://discovery.intern-ai.org.cn/api/orbit/v1"
export const DEFAULT_TOKENPLAN_BASE = "https://discovery.intern-ai.org.cn/api/tokenplan/v1"
export const PROTOCOL_VERSION = "2.0"
export const DEFAULT_CLIENT_VERSION = "0.2.13"

export class OrbitError extends Error {
  constructor(message, status = 0, body = "") {
    super(message)
    this.name = "OrbitError"
    this.status = status
    this.body = body
  }
}

export function authHeaders(token, ssoUid, accept = "application/json") {
  const headers = { Accept: accept, Authorization: `Bearer ${token}` }
  if (ssoUid) headers.id = String(ssoUid)
  if (accept === "application/json") headers["Content-Type"] = "application/json"
  return headers
}

export function errorMessageOf(payload, fallback = "") {
  if (payload && typeof payload === "object") {
    const candidates = [
      payload.error?.message,
      payload.error?.error?.message,
      payload.message,
      payload.msg,
      payload.detail,
      payload.error,
    ]
    for (const c of candidates) {
      if (typeof c === "string" && c.trim()) return c.trim()
    }
  }
  if (typeof payload === "string" && payload.trim()) return payload.trim().slice(0, 500)
  return fallback
}

// Orbit wraps almost every response in {code, msg, data}; an HTTP 200 can still be an error.
export function statusForEnvelopeCode(code) {
  const n = Number(code)
  if (n === 401 || n === 403 || n === 404 || n === 429) return n
  if (n === 404002) return 404
  if (n === 40100 || n === 40101) return 401
  if (n === 40300 || n === 40301) return 403
  if (n === 42900) return 429
  return 502
}

export function assertEnvelope(payload, path = "InkStone") {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload
  const code = payload.code
  if (code === undefined || code === null || code === 0 || code === "0") return payload
  const status = statusForEnvelopeCode(code)
  const message = errorMessageOf(payload, `InkStone ${path} answered code ${code}`)
  throw new OrbitError(message, status, JSON.stringify(payload))
}

async function readError(res, path) {
  let text = ""
  try { text = await res.text() } catch { /* ignore */ }
  let payload = null
  try { payload = JSON.parse(text) } catch { /* not JSON */ }
  const message = errorMessageOf(payload, text || `InkStone ${path} answered HTTP ${res.status}`)
  return new OrbitError(message, res.status, text)
}

function ensureFetch(fetchImpl) {
  const f = fetchImpl || globalThis.fetch
  if (typeof f !== "function") throw new Error("fetch is not available")
  return f
}

export async function fetchCatalog({ baseURL, token, ssoUid, fetchImpl, signal }) {
  const f = ensureFetch(fetchImpl)
  const url = `${String(baseURL).replace(/\/+$/, "")}/local-agent/models?supports_output_resource_limits=true`
  const res = await f(url, { method: "GET", headers: authHeaders(token, ssoUid), signal })
  if (!res.ok) throw await readError(res, "/local-agent/models")
  return assertEnvelope(await res.json(), "/local-agent/models")
}

export async function createChat({ baseURL, token, ssoUid, fetchImpl, signal }) {
  const f = ensureFetch(fetchImpl)
  const url = `${String(baseURL).replace(/\/+$/, "")}/chat/new`
  const payload = { scenario: 2, type: 0, provider: 0, agent: "local_agent" }
  const res = await f(url, { method: "POST", headers: authHeaders(token, ssoUid), body: JSON.stringify(payload), signal })
  if (!res.ok) throw await readError(res, "/chat/new")
  const data = assertEnvelope(await res.json().catch(() => null), "/chat/new")
  const row = data && typeof data === "object" ? (data.data && typeof data.data === "object" ? data.data : data) : null
  const id = Number(row?.id)
  if (!Number.isFinite(id) || id <= 0) throw new OrbitError("InkStone /chat/new returned no valid chat id", 502, JSON.stringify(data))
  return id
}

export async function registerTurn({ baseURL, token, ssoUid, chatId, turnId, model, thinking, userPrompt, fetchImpl, signal }) {
  const f = ensureFetch(fetchImpl)
  const url = `${String(baseURL).replace(/\/+$/, "")}/chat/${chatId}/local-turns`
  const payload = {
    protocol_version: PROTOCOL_VERSION,
    turn_id: turnId,
    execution_mode: "instant",
    model,
    thinking_enabled: Boolean(thinking),
    user_prompt: userPrompt || " ",
  }
  const res = await f(url, { method: "POST", headers: authHeaders(token, ssoUid), body: JSON.stringify(payload), signal })
  if (!res.ok) throw await readError(res, "/chat/{id}/local-turns")
  return assertEnvelope(await res.json().catch(() => null), "/chat/{id}/local-turns")
}

export async function openInference({ baseURL, token, ssoUid, body, fetchImpl, signal }) {
  const f = ensureFetch(fetchImpl)
  const url = `${String(baseURL).replace(/\/+$/, "")}/local-agent/messages`
  const headers = authHeaders(token, ssoUid, "text/event-stream")
  headers["Content-Type"] = "application/json"
  return f(url, { method: "POST", headers, body: JSON.stringify(body), signal })
}

export async function fetchQuota({ baseURL, token, ssoUid, fetchImpl, signal }) {
  const f = ensureFetch(fetchImpl)
  const url = `${String(baseURL).replace(/\/+$/, "")}/credits/balance`
  const res = await f(url, { method: "GET", headers: authHeaders(token, ssoUid), signal })
  if (!res.ok) throw await readError(res, "/credits/balance")
  return assertEnvelope(await res.json(), "/credits/balance")
}

export async function fetchPublicModels({ baseURL, fetchImpl, signal }) {
  const f = ensureFetch(fetchImpl)
  const url = `${String(baseURL).replace(/\/+$/, "")}/public/models?page=1&page_size=100`
  const res = await f(url, { method: "GET", headers: { Accept: "application/json" }, signal })
  if (!res.ok) throw await readError(res, "/public/models")
  return assertEnvelope(await res.json(), "/public/models")
}

export async function fetchFreeGrantStatus({ baseURL, token, ssoUid, fetchImpl, signal }) {
  const f = ensureFetch(fetchImpl)
  const url = `${String(baseURL).replace(/\/+$/, "")}/users/free-grant-status`
  const res = await f(url, { method: "GET", headers: authHeaders(token, ssoUid), signal })
  if (!res.ok) throw await readError(res, "/users/free-grant-status")
  return assertEnvelope(await res.json(), "/users/free-grant-status")
}

export async function claimFreeGrant({ baseURL, token, ssoUid, fetchImpl, signal }) {
  const f = ensureFetch(fetchImpl)
  const url = `${String(baseURL).replace(/\/+$/, "")}/users/free-grant`
  const res = await f(url, { method: "POST", headers: authHeaders(token, ssoUid), body: "{}", signal })
  if (!res.ok) throw await readError(res, "/users/free-grant")
  return assertEnvelope(await res.json(), "/users/free-grant")
}

export function sseDataFromRaw(raw) {
  const out = []
  for (const line of String(raw).split(/\r?\n/)) {
    const s = line.trim()
    if (!s.startsWith("data:")) continue
    const payload = s.slice(5).trim()
    if (payload && payload !== "[DONE]") out.push(payload)
  }
  return out
}