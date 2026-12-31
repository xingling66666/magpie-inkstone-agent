#!/usr/bin/env node
// Deterministic local stand-in for the Intern InkStone (书生·端砚) agent channel.
//
// Implements the orbit endpoints the magpie provider plugin talks to, plus the
// TokenPlan credits balance endpoint:
//   GET  /local-agent/models?supports_output_resource_limits=true
//   POST /chat/new
//   POST /chat/{id}/local-turns
//   POST /local-agent/messages        (SSE only)
//   GET  /api/tokenplan/v1/credits/balance
//
// The same paths are accepted under /api/orbit/v1 and /api/tokenplan/v1, and
// at the root, so INKSTONE_ORBIT_BASE_URL / INKSTONE_TOKENPLAN_BASE_URL can
// point at either the mock root or its prefixed sub-paths.
//
// Auth: every route except GET /__health requires
//   Authorization: Bearer <token>
// An id header (the account's ssoUid) is optional unless the server is
// started with --id <ssoUid>, in which case it must be present and equal.
//
// Programmatic use:
//   import { startMockOrbit } from "./test/mock-orbit.mjs"
//   const mock = await startMockOrbit({ port: 0, token: "..." })
//   // mock.url, mock.port, mock.close(), mock.state.requests
//
// CLI use:
//   node test/mock-orbit.mjs --port 0 --token smoke-token --id 12345678 --log req.jsonl
// Prints one line: MOCK_ORBIT_URL=http://127.0.0.1:<port>

import http from "node:http"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export const DEFAULT_TOKEN = "smoke-token-0123456789abcdef"
export const DEFAULT_SSO_UID = "12345678"

export const CATALOG = [
  {
    id: "Mock-Alpha",
    canonical_id: "mock-alpha",
    display_name: "Mock Alpha",
    local_icon: "",
    tags: ["测试", "思考"],
    pro: false,
    context_window: 200000,
    max_output_tokens: 16384,
    supports_thinking: true,
    supports_tools: true,
    supports_attachments: false,
    answer_transport: "native_terminal_content",
  },
  {
    id: "Mock-Beta",
    canonical_id: "mock-beta",
    display_name: "Mock Beta",
    local_icon: "",
    tags: ["工具调用", "长上下文"],
    pro: true,
    context_window: 1000000,
    max_output_tokens: 65536,
    supports_thinking: false,
    supports_tools: true,
    supports_attachments: true,
    answer_transport: "tool_arguments",
  },
]

export const QUOTA = {
  code: 0,
  msg: "success",
  data: {
    available_credits: "9999.851",
    usage_windows: {
      "5h": {
        enabled: true,
        limit_credits: "10000.000",
        used_credits: "0.149",
        remaining_credits: "9999.851",
        next_recover_at: "2026-12-31 23:00:00",
      },
      "7d": {
        enabled: true,
        limit_credits: "50000.000",
        used_credits: "0.149",
        remaining_credits: "49999.851",
        next_recover_at: "2027-01-07 23:00:00",
      },
    },
    calculated_at: "2026-12-31 18:00:00",
  },
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    ...headers,
  })
  res.end(body)
}

function sendEnvelope(res, data, extra = {}) {
  sendJson(res, 200, { code: 0, msg: "success", trace_id: "mock-orbit", data, ...extra })
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error("request body too large"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

async function readJson(req) {
  const text = await readBody(req)
  if (!text.trim()) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, value: null }
  }
}

function checkAuth(req, cfg) {
  const raw = String(req.headers.authorization ?? "").trim()
  const m = /^Bearer\s+(.+)$/i.exec(raw)
  if (!m) return { ok: false, error: "missing Authorization: Bearer <token>" }
  if (m[1] !== cfg.token) return { ok: false, error: "invalid bearer token" }
  const idHeader = req.headers.id !== undefined ? String(req.headers.id).trim() : ""
  if (cfg.id) {
    if (!idHeader) return { ok: false, error: "missing id header" }
    if (idHeader !== cfg.id) return { ok: false, error: "id header mismatch" }
  }
  return { ok: true, id: idHeader || null }
}

function knownModelIds() {
  const ids = new Set()
  for (const row of CATALOG) {
    if (row.id) ids.add(row.id)
    if (row.canonical_id) ids.add(row.canonical_id)
  }
  return ids
}

// Mirrors the strict orbit schema: reports the first missing/invalid field.
export function validateInferenceBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, msg: "invalid JSON request" }
  if (body.protocol_version === undefined) return { ok: false, msg: 'field "protocol_version" is not set' }
  if (body.protocol_version !== "2.0") return { ok: false, msg: "protocol_version must be 2.0" }
  if (!Number.isInteger(body.chat_id) || body.chat_id <= 0) return { ok: false, msg: "chat_id must be a positive integer" }
  if (typeof body.turn_id !== "string" || !UUID_RE.test(body.turn_id)) return { ok: false, msg: "turn_id must be a lowercase canonical UUID" }
  if (typeof body.request_id !== "string" || !body.request_id.trim()) return { ok: false, msg: 'field "request_id" is not set' }
  if (body.inference_kind !== "turn" && body.inference_kind !== "detached") return { ok: false, msg: "inference_kind must be turn or detached" }
  if (typeof body.model !== "string" || !body.model.trim()) return { ok: false, msg: 'field "model" is not set' }
  if (!body.thinking || typeof body.thinking !== "object" || Array.isArray(body.thinking) || typeof body.thinking.enabled !== "boolean") {
    return { ok: false, msg: "thinking must be an object with a boolean enabled" }
  }
  if (!Array.isArray(body.system) || body.system.some((s) => typeof s !== "string")) {
    return { ok: false, msg: "system must be an array of strings" }
  }
  if (!Array.isArray(body.tools)) return { ok: false, msg: "tools must be an array" }
  if (!body.tool_choice || typeof body.tool_choice !== "object" || Array.isArray(body.tool_choice)) {
    return { ok: false, msg: "tool_choice must be an object" }
  }
  if (!body.metadata || typeof body.metadata !== "object" || Array.isArray(body.metadata)) {
    return { ok: false, msg: "metadata must be an object" }
  }
  if (body.metadata.locale !== "zh" && body.metadata.locale !== "en") return { ok: false, msg: "metadata.locale must be zh or en" }
  if (typeof body.metadata.client_version !== "string" || !body.metadata.client_version.trim()) {
    return { ok: false, msg: "metadata.client_version is required" }
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) return { ok: false, msg: "messages must be a non-empty array" }
  for (const [i, msg] of body.messages.entries()) {
    if (!msg || typeof msg !== "object" || typeof msg.role !== "string") return { ok: false, msg: "messages[" + i + "].role is required" }
    if (!Array.isArray(msg.content)) return { ok: false, msg: "messages[" + i + "].content must be an array" }
    for (const [j, block] of msg.content.entries()) {
      if (!block || typeof block !== "object" || typeof block.type !== "string") {
        return { ok: false, msg: "messages[" + i + "].content[" + j + "] must be an object with a type" }
      }
    }
  }
  return { ok: true }
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || msg.role !== "user" || !Array.isArray(msg.content)) continue
    const texts = msg.content
      .filter((b) => b && (b.type === "text" || b.type === "input_text") && typeof b.text === "string")
      .map((b) => b.text)
    if (texts.length) return texts.join("")
    const results = msg.content.filter((b) => b && b.type === "tool_result").map((b) => String(b.content ?? ""))
    if (results.length) return results.join("")
  }
  return ""
}

function countInputTokens(body) {
  const chars = JSON.stringify(body.messages ?? []).length + JSON.stringify(body.system ?? []).length
  return Math.max(1, Math.floor(chars / 4))
}

function chunkText(text, size = 16) {
  const out = []
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size))
  return out.length ? out : [""]
}

function mockArgsFor(tool) {
  const schema = tool && typeof tool === "object" ? tool.input_schema ?? tool.parameters : null
  const props = schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object" ? schema.properties : null
  const keys = props ? Object.keys(props) : []
  if (keys.length) return { [keys[0]]: "mock" }
  return {}
}

export function buildReplyEvents(body, seq) {
  const events = []
  const responseId = "resp_mock_" + seq
  const model = String(body.model ?? "")
  events.push({ type: "message_start", response_id: responseId, model })

  if (body.thinking && body.thinking.enabled === true) {
    events.push({ type: "thinking_delta", text: "mock thinking: " })
  }

  const tools = Array.isArray(body.tools) ? body.tools : []
  if (tools.length > 0) {
    const tool = tools[0] ?? {}
    const name = String(tool.name ?? "mock_tool")
    const callId = "call_mock_" + seq
    const argsJson = JSON.stringify(mockArgsFor(tool))
    const cut = Math.max(1, Math.floor(argsJson.length / 2))
    events.push({ type: "tool_use_start", id: callId, name })
    events.push({ type: "tool_input_delta", id: callId, partial_json: argsJson.slice(0, cut) })
    events.push({ type: "tool_input_delta", id: callId, partial_json: argsJson.slice(cut) })
    events.push({ type: "tool_use_end", id: callId })
    events.push({
      type: "usage",
      usage: { input_tokens: countInputTokens(body), output_tokens: Math.max(1, Math.ceil(argsJson.length / 4)) },
    })
    events.push({ type: "message_end", stop_reason: "tool_use" })
    return { events, text: "", stopReason: "tool_use" }
  }

  const reply = "mock-orbit reply to: " + (lastUserText(body.messages) || "(empty)")
  for (const part of chunkText(reply, 16)) events.push({ type: "content_delta", text: part })
  events.push({
    type: "usage",
    usage: { input_tokens: countInputTokens(body), output_tokens: Math.max(1, Math.ceil(reply.length / 4)) },
  })
  events.push({ type: "message_end", stop_reason: "end_turn" })
  return { events, text: reply, stopReason: "end_turn" }
}

function writeSse(res, events) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  })
  for (const event of events) res.write("data: " + JSON.stringify(event) + "\n\n")
  res.write("data: [DONE]\n\n")
  res.end()
}

export async function startMockOrbit(options = {}) {
  const cfg = {
    host: options.host || "127.0.0.1",
    port: Number.isInteger(options.port) ? options.port : 0,
    token: options.token || DEFAULT_TOKEN,
    id: options.id || "",
    log: options.log || "",
    quiet: options.quiet === true,
  }
  if (!cfg.token) throw new Error("token is required")
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error("port must be 0..65535")

  const state = {
    chats: new Map(),
    turns: new Map(),
    nextChatId: 1001,
    messages: 0,
    requests: [],
  }

  function note(entry) {
    state.requests.push(entry)
    if (cfg.log) appendFileSync(cfg.log, JSON.stringify(entry) + "\n")
    if (!cfg.quiet) {
      const detail = entry.note ? " " + entry.note : ""
      console.error("[mock-orbit] " + entry.method + " " + entry.path + " -> " + entry.status + detail)
    }
  }

  const known = knownModelIds()

  async function handle(req, res) {
    const url = new URL(req.url || "/", "http://mock.local")
    let path = url.pathname.replace(/\/+$/, "") || "/"
    if (path === "/__health" && req.method === "GET") {
      sendJson(res, 200, { ok: true, service: "mock-orbit", models: CATALOG.map((m) => m.id) })
      return
    }
    if (path.startsWith("/api/orbit/v1")) path = path.slice("/api/orbit/v1".length) || "/"
    else if (path.startsWith("/api/tokenplan/v1")) path = path.slice("/api/tokenplan/v1".length) || "/"

    const isPublic = path === "/public/models" && req.method === "GET"
    const auth = isPublic ? { ok: true, id: undefined } : checkAuth(req, cfg)
    const base = {
      method: req.method,
      path: url.pathname,
      auth: auth.ok ? "ok" : auth.error,
      id: auth.id ?? null,
    }
    if (!auth.ok) {
      note({ ...base, status: 401 })
      sendJson(res, 401, { code: 401, msg: "unauthorized: " + auth.error })
      return
    }

    if (path === "/local-agent/models" && req.method === "GET") {
      note({ ...base, status: 200, note: "models=" + CATALOG.length })
      sendEnvelope(res, {
        supports_output_resource_limits: true,
        protocol_version: "2.0",
        models: CATALOG,
      })
      return
    }

    if (path === "/chat/new" && req.method === "POST") {
      const parsed = await readJson(req)
      if (!parsed.ok) {
        note({ ...base, status: 422, note: "invalid JSON" })
        sendJson(res, 422, { code: 422, msg: "invalid JSON request" })
        return
      }
      const id = state.nextChatId++
      state.chats.set(id, { id, createdAt: new Date().toISOString() })
      state.turns.set(id, new Set())
      note({ ...base, status: 200, note: "chat_id=" + id })
      sendEnvelope(res, { id })
      return
    }

    const turnMatch = /^\/chat\/(\d+)\/local-turns$/.exec(path)
    if (turnMatch && req.method === "POST") {
      const chatId = Number(turnMatch[1])
      if (!state.chats.has(chatId)) {
        note({ ...base, status: 404, note: "chat_id=" + chatId + " not found" })
        sendJson(res, 404, { code: 404001, msg: "chat not found" })
        return
      }
      const parsed = await readJson(req)
      if (!parsed.ok) {
        note({ ...base, status: 422, note: "invalid JSON" })
        sendJson(res, 422, { code: 422, msg: "invalid JSON request" })
        return
      }
      const body = parsed.value
      if (body.protocol_version !== "2.0") {
        note({ ...base, status: 422, note: "protocol_version" })
        sendJson(res, 422, { code: 422, msg: "protocol_version must be 2.0" })
        return
      }
      if (typeof body.turn_id !== "string" || !UUID_RE.test(body.turn_id)) {
        note({ ...base, status: 422, note: "turn_id" })
        sendJson(res, 422, { code: 422, msg: "turn_id must be a lowercase canonical UUID" })
        return
      }
      if (typeof body.model !== "string" || !body.model.trim()) {
        note({ ...base, status: 422, note: "model" })
        sendJson(res, 422, { code: 422, msg: 'field "model" is not set' })
        return
      }
      if (typeof body.thinking_enabled !== "boolean") {
        note({ ...base, status: 422, note: "thinking_enabled" })
        sendJson(res, 422, { code: 422, msg: "thinking_enabled must be a boolean" })
        return
      }
      if (typeof body.user_prompt !== "string") {
        note({ ...base, status: 422, note: "user_prompt" })
        sendJson(res, 422, { code: 422, msg: "user_prompt must be a string" })
        return
      }
      state.turns.get(chatId).add(body.turn_id)
      note({ ...base, status: 200, note: "chat_id=" + chatId + " turn_id=" + body.turn_id })
      sendEnvelope(res, { chat_id: chatId, turn_id: body.turn_id })
      return
    }

    if (path === "/local-agent/messages" && req.method === "POST") {
      const accept = String(req.headers.accept ?? "")
      if (!accept.includes("text/event-stream")) {
        note({ ...base, status: 406, note: "SSE_ACCEPT_REQUIRED" })
        sendJson(res, 406, { code: 406, msg: "SSE_ACCEPT_REQUIRED" })
        return
      }
      const parsed = await readJson(req)
      if (!parsed.ok) {
        note({ ...base, status: 422, note: "invalid JSON" })
        sendJson(res, 422, { code: 422, msg: "invalid JSON request" })
        return
      }
      const body = parsed.value
      const valid = validateInferenceBody(body)
      if (!valid.ok) {
        note({ ...base, status: 422, note: valid.msg })
        sendJson(res, 422, { code: 422, msg: valid.msg })
        return
      }
      if (!state.chats.has(body.chat_id)) {
        note({ ...base, status: 404, note: "chat_id=" + body.chat_id + " not found" })
        sendJson(res, 404, { code: 404001, msg: "chat not found" })
        return
      }
      const registered = state.turns.get(body.chat_id)
      if (!registered || !registered.has(body.turn_id)) {
        note({ ...base, status: 404, note: "turn not found" })
        sendJson(res, 404, { code: 404002, msg: "turn not found" })
        return
      }
      if (!known.has(body.model)) {
        note({ ...base, status: 422, note: "unknown model " + body.model })
        sendJson(res, 422, { code: 422, msg: "unknown model: " + body.model })
        return
      }
      const imageBlocks = []
      for (const msg of body.messages) {
        for (const block of msg.content ?? []) {
          if (!block || block.type !== "image") continue
          imageBlocks.push(block)
          if (block.source?.type !== "base64" || !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(block.source?.media_type) || typeof block.source?.data !== "string" || !block.source.data) {
            note({ ...base, status: 422, note: "invalid image block" })
            sendJson(res, 422, { code: 422, msg: "invalid image block" })
            return
          }
        }
      }
      const seq = ++state.messages
      const reply = buildReplyEvents(body, seq)
      note({
        ...base,
        status: 200,
        note:
          "model=" + body.model +
          " chat_id=" + body.chat_id +
          " tools=" + (Array.isArray(body.tools) ? body.tools.length : 0) +
          " images=" + imageBlocks.length +
          " stop=" + reply.stopReason,
      })
      writeSse(res, reply.events)
      return
    }

    if (path === "/public/models" && req.method === "GET") {
      note({ ...base, status: 200, note: "public-models=" + CATALOG.length })
      sendJson(res, 200, { code: 0, data: { models: CATALOG.map((row) => ({ id: row.id, display_name: row.display_name, model_type: row.supports_attachments ? "multimodal" : "chat", input_types: row.supports_attachments ? ["text", "image"] : ["text"] })) } })
      return
    }

    if (path === "/credits/balance" && req.method === "GET") {
      note({ ...base, status: 200 })
      sendJson(res, 200, QUOTA)
      return
    }

    note({ ...base, status: 404 })
    sendJson(res, 404, { code: 404, msg: "not found: " + url.pathname })
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const message = err && err.message ? err.message : String(err)
      try {
        if (!res.headersSent) sendJson(res, 500, { code: 500, msg: message })
        else res.end()
      } catch { /* socket already gone */ }
    })
  })

  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(cfg.port, cfg.host, () => {
      server.removeListener("error", reject)
      resolve()
    })
  })

  const address = server.address()
  const port = address && typeof address === "object" ? address.port : cfg.port
  const displayHost = cfg.host === "0.0.0.0" || cfg.host === "::" ? "127.0.0.1" : cfg.host
  return {
    server,
    url: "http://" + displayHost + ":" + port,
    host: cfg.host,
    port,
    token: cfg.token,
    id: cfg.id,
    state,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        if (typeof server.closeAllConnections === "function") server.closeAllConnections()
      }),
  }
}

function parseArgs(argv) {
  const opts = { port: 18080, host: "127.0.0.1", token: DEFAULT_TOKEN, id: "", log: "", quiet: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--port") opts.port = Number(argv[++i])
    else if (arg === "--host") opts.host = String(argv[++i] ?? "")
    else if (arg === "--token") opts.token = String(argv[++i] ?? "")
    else if (arg === "--id") opts.id = String(argv[++i] ?? "")
    else if (arg === "--log") opts.log = String(argv[++i] ?? "")
    else if (arg === "--quiet") opts.quiet = true
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node test/mock-orbit.mjs [--port N] [--host HOST] [--token TOKEN] [--id SSO_UID] [--log FILE] [--quiet]\n" +
          "prints MOCK_ORBIT_URL=http://HOST:PORT once listening; port 0 picks a free port."
      )
      process.exit(0)
    } else {
      throw new Error("unknown argument: " + arg)
    }
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) throw new Error("--port must be 0..65535")
  if (!opts.token) throw new Error("--token must not be empty")
  return opts
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error("mock-orbit: " + err.message)
    process.exit(2)
  }
  const mock = await startMockOrbit(opts)
  console.log("MOCK_ORBIT_URL=" + mock.url)
  if (!opts.quiet) console.error("[mock-orbit] listening on " + mock.url)
  const shutdown = () => {
    mock.close().finally(() => process.exit(0))
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}
