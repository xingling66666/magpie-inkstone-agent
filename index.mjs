// magpie provider plugin: Intern InkStone (书生·端砚) desktop agent channel.
//
// Reverse-proxies the InkStone desktop app's private inference gateway
// (https://discovery.intern-ai.org.cn/api/orbit/v1) into magpie as an
// OpenAI-chat-compatible provider. The login credential is the InkStone
// SSO token (uaa-token), not a TokenPlan API key.

import { createHash, randomUUID } from "node:crypto"
import {
  DEFAULT_CLIENT_VERSION,
  DEFAULT_ORBIT_BASE,
  DEFAULT_TOKENPLAN_BASE,
  OrbitError,
  claimFreeGrant,
  createChat,
  errorMessageOf,
  fetchCatalog,
  fetchFreeGrantStatus,
  fetchPublicModels,
  fetchQuota,
  openInference,
  registerTurn,
} from "./lib/orbit.mjs"
import { buildInferenceBody, aggregateStream, inlineImages, iterateSse, lastPromptText, translateEvent, wantsThinking } from "./lib/convert.mjs"
import { declareModels, mergeImageCapabilities, parseCatalog, parsePublicModels, toMagpieModels } from "./lib/catalog.mjs"
import { toMagpieUsage } from "./lib/quota.mjs"

export const PROVIDER_ID = "inkstone-agent"
export const NAME = "书生·端砚 Agent 通道"
export const NPM = "@ai-sdk/openai-compatible"

const TOKEN_FIELDS = ["uaaToken", "uaa_token", "consoleToken", "key", "access"]
const hash12 = (value) => createHash("sha256").update(String(value)).digest("hex").slice(0, 12)

function parseToken(input) {
  let raw = String(input ?? "").trim()
  if (!raw) return ""
  raw = raw.replace(/^["']|["']$/g, "").trim()
  if (/^bearer\s+/i.test(raw)) raw = raw.replace(/^bearer\s+/i, "").trim()
  const cookie = raw.match(/(?:^|[;\s])uaa-token=([^;\s]+)/i)
  if (cookie) {
    try { return decodeURIComponent(cookie[1]).replace(/^["']|["']$/g, "").trim() } catch { return cookie[1].trim() }
  }
  // A bare token must be one value: no spaces, semicolons or other cookie names.
  if (/^[A-Za-z0-9._~+/=-]{16,}$/.test(raw)) return raw
  return ""
}

function decodeJwt(token) {
  const parts = String(token ?? "").split(".")
  if (parts.length !== 3) return null
  try {
    const json = Buffer.from(parts[1], "base64url").toString("utf8")
    const claims = JSON.parse(json)
    return claims && typeof claims === "object" ? claims : null
  } catch { return null }
}

function ssoUidOfClaims(claims) {
  if (!claims || typeof claims !== "object") return ""
  for (const v of [claims.jti, claims.ssoUid, claims.sso_uid, claims.user?.ssoUid, claims.user?.sso_uid, claims.uid]) {
    if (typeof v === "string" && v.trim()) return v.trim()
    if (typeof v === "number" && Number.isFinite(v)) return String(v)
  }
  return ""
}

function tokenOf(auth) {
  if (!auth || typeof auth !== "object") return ""
  for (const source of [auth, auth.metadata]) {
    if (!source || typeof source !== "object") continue
    for (const field of TOKEN_FIELDS) {
      const v = source[field]
      if (typeof v === "string" && v.trim()) return v.trim()
    }
  }
  return ""
}

function ssoUidOf(auth, token) {
  if (auth && typeof auth === "object") {
    for (const source of [auth, auth.metadata]) {
      if (!source || typeof source !== "object") continue
      for (const field of ["ssoUid", "sso_uid", "uid", "accountId"]) {
        const v = source[field]
        if (typeof v === "string" && v.trim() && /^\d+$/.test(v.trim())) return v.trim()
      }
    }
  }
  return ssoUidOfClaims(decodeJwt(token))
}

function collectTokensFromJson(value, out) {
  if (value === null || value === undefined) return
  if (typeof value === "string") { const t = parseToken(value); if (t) out.add(t); return }
  if (Array.isArray(value)) { for (const v of value) collectTokensFromJson(v, out); return }
  if (typeof value !== "object") return
  for (const key of ["credential", "token", "uaaToken", "uaa_token", "access", "key"]) {
    if (Object.prototype.hasOwnProperty.call(value, key)) collectTokensFromJson(value[key], out)
  }
  for (const v of Object.values(value)) {
    if (typeof v === "string" && v.split(".").length === 3) { const t = parseToken(v); if (t) out.add(t) }
  }
}

function tokensFromText(text) {
  const out = new Set()
  const raw = String(text ?? "").trim()
  if (!raw) return []
  try { collectTokensFromJson(JSON.parse(raw), out); if (out.size) return [...out] } catch { /* not JSON */ }
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    const t = parseToken(s)
    if (t) { out.add(t); continue }
    const cookie = s.match(/uaa-token=([^;\s"']+)/i)
    if (cookie) { const ct = parseToken(cookie[1]); if (ct) out.add(ct); continue }
    const jwt = s.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)
    if (jwt) out.add(jwt[0])
  }
  return [...out]
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json; charset=utf-8" } })
}

function errorResponse(status, message, type = "upstream_error", code, extraHeaders = {}) {
  const error = { message: String(message || `InkStone answered HTTP ${status}`), type }
  if (code) error.code = code
  return new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders } })
}

function typeForStatus(status) {
  if (status === 401) return "authentication_error"
  if (status === 403) return "permission_error"
  if (status === 404) return "not_found_error"
  if (status === 429) return "rate_limit_error"
  if (status === 400) return "invalid_request_error"
  return "upstream_error"
}

function signInForStatus(status, message = "") {
  if (status === 401) return "expired"
  if (status === 403) {
    const m = String(message || "")
    if (/model|permission|not allowed|not available|quota/i.test(m) && !/token|auth|sign|login|expired|disabled|forbidden|invalid/i.test(m)) return "kept"
    return "expired"
  }
  return ""
}

function orbitEventStatus(event, fallback = 502) {
  const code = Number(event?.code ?? event?.status ?? 0)
  if (code === 401 || code === 403 || code === 404 || code === 429) return code
  if (code === 404002) return 404
  if (code === 40100 || code === 40101) return 401
  if (code === 40300 || code === 40301) return 403
  if (code === 42900) return 429
  const msg = String(event?.message ?? "")
  if (/quota|rate.?limit|too many/i.test(msg)) return 429
  if (/unauth|invalid token|token.*expired|login|sign.?in/i.test(msg)) return 401
  return fallback
}

function headerValue(headers, name) {
  if (!headers) return ""
  if (typeof headers.get === "function") { try { return String(headers.get(name) ?? "") } catch { /* ignore */ } }
  if (typeof headers === "object") {
    for (const key of Object.keys(headers)) if (key.toLowerCase() === name.toLowerCase()) return String(headers[key] ?? "")
  }
  return ""
}

async function bodyText(body) {
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (body && typeof body.text === "function") return await body.text()
  if (body == null) return "{}"
  return String(body)
}

function createChatPool({ maxTurns, maxChats }) {
  const free = new Map()
  let total = 0
  return {
    async acquire(ctx, { key = "", fresh = false } = {}) {
      if (!fresh && key) {
        const list = free.get(key)
        while (list && list.length) {
          const chat = list.pop()
          total--
          if (chat && chat.uses < maxTurns) return chat
        }
      }
      const id = await createChat(ctx)
      return { id, uses: 0, key }
    },
    release(chat, ok) {
      if (!chat || !ok) return
      chat.uses += 1
      if (!chat.key || chat.uses >= maxTurns || total >= maxChats) return
      let list = free.get(chat.key)
      if (!list) { list = []; free.set(chat.key, list) }
      list.push(chat)
      total++
    },
  }
}

export async function InkstoneAgentPlugin({ client, magpie } = {}, options = {}) {
  const log = (level, message) => {
    try {
      const text = message === undefined ? String(level ?? "") : String(message ?? "")
      const lvl = message === undefined ? "info" : String(level ?? "info")
      client?.app?.log?.({ body: { service: PROVIDER_ID, level: lvl, message: text.slice(0, 800) } })
    } catch { /* logging is best effort */ }
  }

  const orbitBase = () => options.orbitBaseURL || process.env.INKSTONE_ORBIT_BASE_URL || DEFAULT_ORBIT_BASE
  const tokenplanBase = () => options.tokenplanBaseURL || process.env.INKSTONE_TOKENPLAN_BASE_URL || DEFAULT_TOKENPLAN_BASE
  const fetchImpl = () => options.fetchImpl || globalThis.fetch
  const clientVersion = () => options.clientVersion || process.env.INKSTONE_CLIENT_VERSION || DEFAULT_CLIENT_VERSION
  const maxTurns = Number.isFinite(options.chatTurnsPerChat) && options.chatTurnsPerChat > 0 ? Math.trunc(options.chatTurnsPerChat) : 4
  const maxChats = Number.isFinite(options.maxChats) && options.maxChats > 0 ? Math.trunc(options.maxChats) : 8
  const catalogTtlMs = Number.isFinite(options.catalogTtlMs) && options.catalogTtlMs >= 0 ? options.catalogTtlMs : 10 * 60 * 1000

  // Per-account catalog cache: keyed by a hash of the token, never shared across accounts.
  const catalogCache = new Map()
  const catalogInflight = new Map()
  let publicCache = { at: 0, rows: [] }
  let publicInflight = null
  async function publicCatalogFor(signal) {
    if (publicCache.rows.length && Date.now() - publicCache.at < catalogTtlMs) return publicCache.rows
    if (publicInflight) return publicInflight
    publicInflight = (async () => {
      try {
        const payload = await fetchPublicModels({ baseURL: tokenplanBase(), fetchImpl: fetchImpl(), signal })
        const rows = parsePublicModels(payload)
        if (rows.length) publicCache = { at: Date.now(), rows }
        return publicCache.rows
      } catch (e) {
        log("warn", `inkstone-agent: public model metadata failed (${e?.message ?? e})`)
        return publicCache.rows
      } finally { publicInflight = null }
    })()
    return publicInflight
  }
  async function catalogFor(token, ssoUid, signal) {
    const key = hash12(token)
    const cached = catalogCache.get(key)
    if (cached && Date.now() - cached.at < catalogTtlMs) return cached.rows
    const pending = catalogInflight.get(key)
    if (pending) return pending
    const task = (async () => {
      try {
        const payload = await fetchCatalog({ baseURL: orbitBase(), token, ssoUid, fetchImpl: fetchImpl(), signal })
        const parsed = parseCatalog(payload)
        const pub = await publicCatalogFor(signal)
        const rows = mergeImageCapabilities(parsed, pub)
        if (rows.length) { catalogCache.set(key, { at: Date.now(), rows }); return rows }
        if (cached?.rows?.length) return cached.rows
        return []
      } catch (e) {
        if (e?.status === 401 || e?.status === 403) throw e
        if (cached?.rows?.length) { log("warn", `inkstone-agent: catalog refresh failed, keeping cached list (${e?.message ?? e})`); return cached.rows }
        throw e
      } finally { catalogInflight.delete(key) }
    })()
    catalogInflight.set(key, task)
    return task
  }

  function successResult(token, claims, source) {
    const ssoUid = ssoUidOfClaims(claims)
    const accountId = ssoUid || String(claims?.jti ?? claims?.sub ?? "") || `inkstone-${hash12(token)}`
    const username = String(claims?.username ?? claims?.nickname ?? claims?.name ?? "").trim() || accountId
    return {
      type: "success",
      key: token,
      uaaToken: token,
      accountId,
      username,
      metadata: { uaaToken: token, accountId, username, email: username || accountId, ssoUid, source },
    }
  }

  async function probeToken(token, claims, signal) {
    const ssoUid = ssoUidOfClaims(claims)
    const probeSignal = signal || (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(15000) : undefined)
    try {
      await fetchCatalog({ baseURL: orbitBase(), token, ssoUid, fetchImpl: fetchImpl(), signal: probeSignal })
      return ""
    } catch (e) {
      if (e?.status === 401 || e?.status === 403) return `端砚拒绝了该令牌（HTTP ${e.status}）：${e.message}`
      log("warn", `inkstone-agent: token probe did not finish (${e?.message ?? e})`)
      return ""
    }
  }

  const methods = [
    {
      type: "api",
      label: "书生·端砚登录令牌（uaa-token）",
      prompts: [
        {
          type: "password",
          key: "token",
          message: "粘贴端砚登录令牌（uaa-token 值，或包含 uaa-token=… 的 Cookie 串）",
          placeholder: "eyJhbGciOi...",
          validate: (v) => (parseToken(v) ? undefined : "请粘贴 uaa-token 值或含 uaa-token 的 Cookie"),
        },
      ],
      async authorize(inputs, { signal } = {}) {
        const token = parseToken(inputs?.token)
        if (!token) return { type: "failed", error: "没有读到 uaa-token：请粘贴 token 值或包含 uaa-token=… 的 Cookie。" }
        const claims = decodeJwt(token)
        if (claims?.exp && Number(claims.exp) * 1000 <= Date.now()) {
          return { type: "failed", error: "这个 uaa-token 已过期，请在端砚 / discovery.intern-ai.org.cn 重新登录后复制新的令牌。" }
        }
        const error = await probeToken(token, claims, signal)
        if (error) return { type: "failed", error }
        return successResult(token, claims, "manual")
      },
    },
  ]

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const p = (cfg.provider[PROVIDER_ID] ??= {})
      p.name ??= NAME
      p.npm ??= NPM
      p.api ??= orbitBase()
      p.models = { ...declareModels(), ...(p.models ?? {}) }
    },

    "chat.headers": async (input, output) => {
      try {
        if (input?.model?.providerID && input.model.providerID !== PROVIDER_ID) return
        const sid = input?.sessionID
        if (typeof sid === "string" && sid) {
          output.headers ??= {}
          output.headers["x-inkstone-session"] = sid
        }
      } catch { /* best effort */ }
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth, signal } = {}) {
        const declared = provider?.models && Object.keys(provider.models).length > 0 ? provider.models : declareModels()
        const token = tokenOf(auth)
        if (!token) return declared
        try {
          const rows = await catalogFor(token, ssoUidOf(auth, token), signal)
          if (!rows.length) return declared
          return toMagpieModels(rows)
        } catch (e) {
          if (e?.status === 401 || e?.status === 403) {
            throw Object.assign(new Error(`书生·端砚登录令牌无效或已过期（HTTP ${e.status}），请重新登录。`), { signIn: "expired" })
          }
          log("warn", `inkstone-agent: model catalog failed (${e?.message ?? e})`)
          const fallback = { ...declared }
          Object.defineProperty(fallback, Symbol.for("magpie.fellBack"), { value: true, enumerable: false })
          Object.defineProperty(fallback, Symbol.for("magpie.fellBackWhy"), { value: "端砚 agent 通道暂时读不到模型目录；已保留上次的列表。", enumerable: false })
          return fallback
        }
      },
    },

    auth: {
      provider: PROVIDER_ID,
      methods,
      importFrom: "选择包含端砚 uaa-token 的文本文件（每行一个令牌，或端砚 credential JSON）",
      async import(texts, { signal } = {}) {
        const tokens = []
        const seen = new Set()
        for (const text of Array.isArray(texts) ? texts : []) {
          for (const t of tokensFromText(text)) if (!seen.has(t)) { seen.add(t); tokens.push(t) }
        }
        if (!tokens.length) return [{ type: "failed", error: "文件里没有找到 uaa-token（每行一个令牌，或端砚 credential JSON）" }]
        const results = []
        for (const token of tokens) {
          const claims = decodeJwt(token)
          if (claims?.exp && Number(claims.exp) * 1000 <= Date.now()) {
            results.push({ type: "failed", error: "这个 uaa-token 已过期，请重新登录后复制新的令牌。" })
            continue
          }
          const error = await probeToken(token, claims, signal)
          if (error) { results.push({ type: "failed", error }); continue }
          results.push(successResult(token, claims, "import"))
        }
        return results
      },
      async loader(getAuth) {
        const auth = await getAuth()
        const token = tokenOf(auth)
        if (!token) return {}
        const ssoUid = ssoUidOf(auth, token)
        const base = orbitBase()
        const pool = createChatPool({ maxTurns, maxChats })

        async function fetchOrbit(input, init = {}) {
          const signal = init?.signal
          let body
          try {
            const text = await bodyText(init?.body)
            body = JSON.parse(text || "{}")
          } catch {
            return errorResponse(400, "request body is not valid JSON", "invalid_request_error")
          }
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return errorResponse(400, "request body must be a JSON object", "invalid_request_error")
          }
          let model = String(body.model ?? "").trim()
          if (model.startsWith(`${PROVIDER_ID}/`)) model = model.slice(PROVIDER_ID.length + 1)
          if (!model) return errorResponse(400, "model is required", "invalid_request_error")
          const thinking = wantsThinking(body)
          const sessionId = headerValue(init?.headers, "x-inkstone-session").trim()
          const poolKey = sessionId ? `${model}\u0000${sessionId}` : ""
          const ctx = { baseURL: base, token, ssoUid, fetchImpl: fetchImpl(), signal }
          let chat
          let released = false
          const release = (ok) => { if (!released) { released = true; pool.release(chat, ok) } }
          try {
            const messages = await inlineImages(body.messages, { fetchImpl: fetchImpl(), signal })
            chat = await pool.acquire(ctx, { key: poolKey, fresh: !poolKey })
            let turnId = randomUUID()
            try {
              await registerTurn({ ...ctx, chatId: chat.id, turnId, model, thinking, userPrompt: lastPromptText(body.messages) })
            } catch (e) {
              // A chat deleted on the InkStone side (or a stale pool entry): retry once on a fresh chat.
              if (e?.status === 404 || /turn not found|chat.*not found/i.test(String(e?.message ?? ""))) {
                release(false)
                chat = await pool.acquire(ctx, { key: poolKey, fresh: true })
                released = false
                turnId = randomUUID()
                await registerTurn({ ...ctx, chatId: chat.id, turnId, model, thinking, userPrompt: lastPromptText(body.messages) })
              } else throw e
            }
            const upstreamBody = buildInferenceBody({ ...body, messages }, { model, chatId: chat.id, turnId, requestId: randomUUID(), thinking, clientVersion: clientVersion() })
            const res = await openInference({ ...ctx, body: upstreamBody })
            if (!res.ok) {
              let text = ""
              try { text = await res.text() } catch { /* ignore */ }
              let payload = null
              try { payload = JSON.parse(text) } catch { /* not JSON */ }
              const message = errorMessageOf(payload, text || `InkStone agent channel answered HTTP ${res.status}`)
              release(false)
              const signIn = signInForStatus(res.status, message)
              return errorResponse(res.status, message, typeForStatus(res.status), undefined, signIn ? { "x-magpie-sign-in": signIn } : {})
            }
            const contentType = String(res.headers?.get?.("content-type") || "")
            if (!contentType.includes("text/event-stream")) {
              let text = ""
              try { text = await res.text() } catch { /* ignore */ }
              let payload = null
              try { payload = JSON.parse(text) } catch { /* not JSON */ }
              release(false)
              return errorResponse(502, errorMessageOf(payload, text || "InkStone agent channel did not return an SSE stream"))
            }
            const events = iterateSse(res.body, signal)
            let first
            try { first = await events.next() } catch (e) {
              release(false)
              try { await res.body?.cancel?.() } catch { /* ignore */ }
              throw e
            }
            if (first.done) {
              release(false)
              try { await res.body?.cancel?.() } catch { /* ignore */ }
              return errorResponse(502, "InkStone agent channel returned an empty stream")
            }
            const firstEvent = first.value
            if (firstEvent?.type === "error") {
              const message = String(firstEvent.message || firstEvent.code || "InkStone upstream error")
              const status = orbitEventStatus(firstEvent, 502)
              const signIn = signInForStatus(status, message)
              release(false)
              try { await events.return?.() } catch { /* ignore */ }
              try { await res.body?.cancel?.() } catch { /* ignore */ }
              return errorResponse(status, message, typeForStatus(status), undefined, signIn ? { "x-magpie-sign-in": signIn } : {})
            }
            if (body.stream) {
              const encoder = new TextEncoder()
              const state = { model, created: Math.floor(Date.now() / 1000) }
              const stream = new ReadableStream({
                async start(controller) {
                  let ok = false
                  let errored = false
                  let sawEnd = false
                  const emit = (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
                  try {
                    let next = first
                    while (next && !next.done) {
                      const event = next.value
                      if (event?.type === "error") {
                        const message = String(event.message || event.code || "InkStone upstream error")
                        emit({ error: { message, type: "upstream_error", ...(event.code !== undefined ? { code: event.code } : {}) } })
                        state.error = message
                        errored = true
                        break
                      }
                      for (const chunk of translateEvent(event, state)) emit(chunk)
                      if (event?.type === "message_end") { sawEnd = true; break }
                      next = await events.next()
                    }
                    if (!errored && !sawEnd) {
                      emit({ error: { message: "InkStone stream ended before message_end", type: "upstream_error" } })
                      errored = true
                    }
                    if (!errored) {
                      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
                      ok = true
                    }
                  } catch (e) {
                    if (e?.name !== "AbortError") {
                      const message = e?.message ?? String(e)
                      try { emit({ error: { message, type: "upstream_error" } }) } catch { /* client already gone */ }
                    }
                  } finally {
                    release(ok)
                    try { await events.return?.() } catch { /* ignore */ }
                    try { await res.body?.cancel?.() } catch { /* ignore */ }
                    try { controller.close() } catch { /* already closed */ }
                  }
                },
                cancel() { release(false); try { events.return?.() } catch { /* ignore */ }; try { res.body?.cancel?.() } catch { /* ignore */ } },
              })
              return new Response(stream, {
                status: 200,
                headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", "x-accel-buffering": "no" },
              })
            }
            // Upstream only supports SSE; aggregate it into a whole Chat Completions reply.
            const chunks = []
            const state = { model, created: Math.floor(Date.now() / 1000) }
            let sawEnd = false
            try {
              let next = first
              while (next && !next.done) {
                const event = next.value
                if (event?.type === "error") {
                  const message = String(event.message || event.code || "InkStone upstream error")
                  const status = orbitEventStatus(event, 502)
                  const signIn = signInForStatus(status, message)
                  release(false)
                  return errorResponse(status, message, typeForStatus(status), undefined, signIn ? { "x-magpie-sign-in": signIn } : {})
                }
                chunks.push(...translateEvent(event, state))
                if (event?.type === "message_end") { sawEnd = true; break }
                next = await events.next()
              }
            } finally {
              try { await events.return?.() } catch { /* ignore */ }
              try { await res.body?.cancel?.() } catch { /* ignore */ }
            }
            if (!sawEnd) { release(false); return errorResponse(502, "InkStone stream ended before message_end") }
            release(true)
            return jsonResponse(aggregateStream(chunks, model))
          } catch (e) {
            release(false)
            if (e?.name === "AbortError") throw e
            if (e?.isImageError) {
              return errorResponse(e.status || 400, e.message, "invalid_request_error", undefined, e.shapeRefused ? { "x-magpie-shape-refused": "1" } : {})
            }
            const status = e?.status || 502
            const message = e?.message ?? String(e)
            const signIn = signInForStatus(status, message)
            return errorResponse(status, message, typeForStatus(status), undefined, signIn ? { "x-magpie-sign-in": signIn } : {})
          }
        }

        return {
          baseURL: base,
          apiKey: token,
          headers: ssoUid ? { id: ssoUid } : {},
          fetch: fetchOrbit,
        }
      },
      async usage(getAuth, provider, options = {}) {
        const auth = await getAuth()
        const token = tokenOf(auth)
        if (!token) return { error: "not signed in", windows: [] }
        try {
          const payload = await fetchQuota({ baseURL: tokenplanBase(), token, ssoUid: ssoUidOf(auth, token), fetchImpl: fetchImpl(), signal: options?.signal })
          return toMagpieUsage(payload)
        } catch (e) {
          const status = e?.status || 0
          const signIn = signInForStatus(status, e?.message || "")
          return { error: e?.message ?? String(e), windows: [], ...(signIn ? { signIn } : {}) }
        }
      },
      async checkin(getAuth, provider, options = {}) {
        const auth = await getAuth()
        const token = tokenOf(auth)
        if (!token) return { outcome: "failed", message: "not signed in" }
        const ssoUid = ssoUidOf(auth, token)
        try {
          const status = await fetchFreeGrantStatus({ baseURL: tokenplanBase(), token, ssoUid, fetchImpl: fetchImpl(), signal: options?.signal })
          const data = status && typeof status === "object" ? (status.data && typeof status.data === "object" ? status.data : status) : {}
          if (data.has_received === true) return { outcome: "done" }
          const claimed = await claimFreeGrant({ baseURL: tokenplanBase(), token, ssoUid, fetchImpl: fetchImpl(), signal: options?.signal })
          const cdata = claimed && typeof claimed === "object" ? (claimed.data && typeof claimed.data === "object" ? claimed.data : claimed) : {}
          if (cdata.has_received === true) return { outcome: "claimed" }
          const reason = cdata.grant_check?.reason
          return { outcome: "ineligible", message: typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 200) : "InkStone gave this account no free credits this month." }
        } catch (e) {
          if (e?.status === 401 || e?.status === 403) return { outcome: "failed", message: `sign in again: ${e.message}`, signIn: "expired" }
          return { outcome: "failed", message: e?.message ?? String(e) }
        }
      },
    },
  }
}

export const _internal = {
  PROVIDER_ID,
  NAME,
  NPM,
  parseToken,
  decodeJwt,
  ssoUidOfClaims,
  tokenOf,
  ssoUidOf,
  tokensFromText,
  createChatPool,
  signInForStatus,
  orbitEventStatus,
}