import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { InkstoneAgentPlugin, PROVIDER_ID, _internal } from "../index.mjs"

function makeToken(claims = {}) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url")
  const payload = Buffer.from(JSON.stringify({ jti: "12345678", username: "tester", exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString("base64url")
  return `${header}.${payload}.sig`
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")) } catch (e) { reject(e) } })
    req.on("error", reject)
  })
}

async function startMockOrbit({ token }) {
  const state = { requests: [], mode: "ok", nextChatId: 100, chatNew: 0, turns: 0, messages: 0 }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    const auth = req.headers.authorization || ""
    const entry = { method: req.method, path: url.pathname, headers: req.headers }
    try {
      if (req.method === "POST" || req.method === "PUT") entry.body = await readBody(req)
    } catch { entry.body = null }
    state.requests.push(entry)
    const json = (status, payload) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(payload)) }
    if (req.method === "GET" && url.pathname === "/api/tokenplan/v1/public/models") {
      return json(200, { code: 0, data: { models: [
        { id: "Sage-S2.1-Flash", display_name: "书生-S2.1-Flash", model_type: "multimodal", input_types: ["text", "image"] },
        { id: "书生-Agents-A1", display_name: "书生-Agents-A1", model_type: "multimodal", input_types: ["text", "image"] },
        { id: "GLM-5.3", display_name: "GLM-5.3", model_type: "chat", input_types: ["text"] },
      ] } })
    }
    if (state.mode === "401" || auth !== `Bearer ${token}`) {
      return json(401, { code: 401, msg: "invalid token" })
    }
    if (state.mode === "envelope401") {
      return json(200, { code: 401, msg: "token expired" })
    }
    if (req.method === "GET" && url.pathname === "/api/orbit/v1/local-agent/models") {
      return json(200, { code: 0, msg: "success", data: { supports_output_resource_limits: true, protocol_version: "2.0", models: [
        { id: "Auto", canonical_id: "sage-s2.1-flash", display_name: "Default", context_window: 524288, max_output_tokens: 131072, supports_thinking: true, supports_tools: true, supports_attachments: false },
        { id: "书生-S2.1-Flash", canonical_id: "sage-s2.1-flash", display_name: "书生-S2.1-Flash", context_window: 524288, max_output_tokens: 131072, supports_thinking: true, supports_tools: true, supports_attachments: false },
        { id: "书生-Agents-A1", canonical_id: "agents-a1", display_name: "书生-Agents-A1", context_window: 262144, max_output_tokens: 16384, supports_thinking: false, supports_tools: true, supports_attachments: true },
      ] } })
    }
    if (req.method === "POST" && url.pathname === "/api/orbit/v1/chat/new") {
      state.chatNew++
      return json(200, { code: 0, data: { id: state.nextChatId++ } })
    }
    const turnMatch = url.pathname.match(/^\/api\/orbit\/v1\/chat\/(\d+)\/local-turns$/)
    if (req.method === "POST" && turnMatch) {
      state.turns++
      return json(200, { code: 0, data: {} })
    }
    if (req.method === "POST" && url.pathname === "/api/orbit/v1/local-agent/messages") {
      state.messages++
      const body = entry.body || {}
      const last = (body.messages || []).filter((m) => m.role === "user").pop()
      const text = JSON.stringify(last?.content ?? "")
      res.writeHead(200, { "content-type": "text/event-stream" })
      const send = (event) => res.write(`data: ${JSON.stringify(event)}\n\n`)
      if (text.includes("error-first")) {
        send({ type: "error", message: "token expired", code: 401 })
        res.end()
        return
      }
      send({ type: "message_start", response_id: "resp_test", model: body.model || "m" })
      if (text.includes("error-event")) {
        send({ type: "error", message: "mock upstream exploded" })
        res.end()
        return
      }
      send({ type: "thinking_delta", text: "thinking..." })
      send({ type: "content_delta", text: "hello " })
      send({ type: "content_delta", text: "world" })
      if (Array.isArray(body.tools) && body.tools.length && text.includes("use-tool")) {
        send({ type: "tool_use_start", id: "call_1", name: body.tools[0].name })
        send({ type: "tool_input_delta", id: "call_1", partial_json: "{\"x\":1}" })
        send({ type: "tool_use_end", id: "call_1" })
        send({ type: "usage", usage: { input_tokens: 10, output_tokens: 5 } })
        send({ type: "message_end", stop_reason: "tool_use" })
      } else {
        send({ type: "usage", usage: { input_tokens: 10, output_tokens: 5 } })
        send({ type: "message_end", stop_reason: "end_turn" })
      }
      res.end()
      return
    }
    if (req.method === "GET" && url.pathname === "/api/tokenplan/v1/credits/balance") {
      return json(200, { code: 0, data: { available_credits: "9999.5", usage_windows: {
        "5h": { enabled: true, limit_credits: "10000", used_credits: "500", remaining_credits: "9500", next_recover_at: "2026-11-29 07:36:34" },
        "7d": { enabled: true, limit_credits: "50000", used_credits: "10000", remaining_credits: "40000", next_recover_at: "2026-12-06 02:36:34" },
      } } })
    }
    if (req.method === "GET" && url.pathname === "/api/tokenplan/v1/users/free-grant-status") {
      return json(200, { code: 0, data: { has_received: Boolean(state.freeGrantClaimed) } })
    }
    if (req.method === "POST" && url.pathname === "/api/tokenplan/v1/users/free-grant") {
      state.freeGrantClaimed = true
      return json(200, { code: 0, data: { has_received: true } })
    }
    return json(404, { code: 404, msg: "not found" })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    setMode(mode) { state.mode = mode },
    close() { return new Promise((resolve) => server.close(resolve)) },
  }
}

const token = makeToken()
const auth = { type: "api", key: token, metadata: { uaaToken: token, ssoUid: "12345678" } }
const makePlugin = (mock, extra = {}) => InkstoneAgentPlugin({ client: { app: { log() {} } } }, { orbitBaseURL: `${mock.url}/api/orbit/v1`, tokenplanBaseURL: `${mock.url}/api/tokenplan/v1`, ...extra })

test("config declares the provider and cold-start models", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const cfg = {}
    await hooks.config(cfg)
    const p = cfg.provider[PROVIDER_ID]
    assert.equal(p.name, "书生·端砚 Agent 通道")
    assert.equal(p.npm, "@ai-sdk/openai-compatible")
    assert.equal(p.api, `${mock.url}/api/orbit/v1`)
    assert.ok(p.models["sage-s2.1-flash"])
  } finally { await mock.close() }
})

test("token parsing accepts raw JWT, cookie and bearer forms, rejects junk", () => {
  assert.equal(_internal.parseToken(token), token)
  assert.equal(_internal.parseToken(`uaa-token=${token}; other=1`), token)
  assert.equal(_internal.parseToken(`Bearer ${token}`), token)
  assert.equal(_internal.parseToken("not a token; foo=bar"), "")
  assert.equal(_internal.decodeJwt(token).jti, "12345678")
})

test("authorize validates the token and returns an account id from the JWT", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const ok = await hooks.auth.methods[0].authorize({ token: `uaa-token=${token}` })
    assert.equal(ok.type, "success")
    assert.equal(ok.key, token)
    assert.equal(ok.accountId, "12345678")
    assert.equal(ok.metadata.uaaToken, token)
    const bad = await hooks.auth.methods[0].authorize({ token: "junk" })
    assert.equal(bad.type, "failed")
  } finally { await mock.close() }
})

test("provider.models returns the live catalog keyed by canonical id", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const models = await hooks.provider.models({ models: {} }, { auth })
    assert.ok(models["sage-s2.1-flash"])
    assert.equal(models["sage-s2.1-flash"].id, "书生-S2.1-Flash")
    assert.ok(models["agents-a1"])
    assert.ok(models["auto"])
    assert.equal(models["sage-s2.1-flash"].attachment, true)
    assert.deepEqual(models["sage-s2.1-flash"].modalities.input, ["text", "image"])
    assert.equal(mock.state.requests[0].headers.authorization, `Bearer ${token}`)
    assert.equal(mock.state.requests[0].headers.id, "12345678")
  } finally { await mock.close() }
})

test("non-stream fetch translates the request and aggregates SSE", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "书生-S2.1-Flash", stream: false, messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }], reasoning_effort: "high" }),
    })
    assert.equal(res.status, 200)
    const reply = await res.json()
    assert.equal(reply.object, "chat.completion")
    assert.equal(reply.choices[0].message.content, "hello world")
    assert.equal(reply.choices[0].message.reasoning_content, "thinking...")
    assert.equal(reply.choices[0].finish_reason, "stop")
    assert.equal(reply.usage.total_tokens, 15)
    const inference = mock.state.requests.find((r) => r.path === "/api/orbit/v1/local-agent/messages")
    assert.equal(inference.headers.accept, "text/event-stream")
    assert.equal(inference.body.protocol_version, "2.0")
    assert.equal(inference.body.chat_id, 100)
    assert.equal(inference.body.inference_kind, "turn")
    assert.deepEqual(inference.body.thinking, { enabled: true })
    assert.deepEqual(inference.body.system, ["be brief"])
    assert.deepEqual(inference.body.tool_choice, { type: "auto" })
    assert.equal(inference.body.metadata.locale, "zh")
    assert.equal(inference.body.metadata.client_version, "0.2.13")
    assert.match(inference.body.turn_id, /^[0-9a-f-]{36}$/)
    assert.match(inference.body.request_id, /^[0-9a-f-]{36}$/)
    assert.notEqual(inference.body.request_id, inference.body.turn_id)
    assert.equal(mock.state.chatNew, 1)
    assert.equal(mock.state.turns, 1)
  } finally { await mock.close() }
})

test("streaming fetch emits OpenAI chunks and [DONE]", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "书生-S2.1-Flash", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type"), /text\/event-stream/)
    const text = await res.text()
    assert.match(text, /data: \[DONE\]/)
    const chunks = text.split("\n\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(5).trim()))
    assert.equal(chunks[0].choices[0].delta.role, "assistant")
    assert.equal(chunks.some((c) => c.choices?.[0]?.delta?.content === "hello "), true)
    assert.equal(chunks.some((c) => c.choices?.[0]?.finish_reason === "stop"), true)
  } finally { await mock.close() }
})

test("tool calls are translated to OpenAI tool_calls", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "书生-S2.1-Flash", stream: true, messages: [{ role: "user", content: "use-tool" }], tools: [{ type: "function", function: { name: "get_x", description: "get x", parameters: { type: "object", properties: { x: { type: "number" } } } } }], tool_choice: "auto" }),
    })
    const text = await res.text()
    const chunks = text.split("\n\n").filter((l) => l.startsWith("data:") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(5).trim()))
    const toolStart = chunks.find((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name === "get_x")
    assert.ok(toolStart)
    const args = chunks.map((c) => c.choices?.[0]?.delta?.tool_calls?.[0]?.function?.arguments || "").join("")
    assert.equal(args, "{\"x\":1}")
    assert.equal(chunks.some((c) => c.choices?.[0]?.finish_reason === "tool_calls"), true)
    const inference = mock.state.requests.find((r) => r.path === "/api/orbit/v1/local-agent/messages")
    assert.equal(inference.body.tools[0].name, "get_x")
    assert.equal(inference.body.tool_choice.type, "auto")
  } finally { await mock.close() }
})

test("chat pool reuses a chat across requests", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    for (let i = 0; i < 2; i++) {
      const res = await loader.fetch("http://mock/v1/chat/completions", { method: "POST", headers: { "x-inkstone-session": "sess-1" }, body: JSON.stringify({ model: "书生-S2.1-Flash", stream: false, messages: [{ role: "user", content: `hi ${i}` }] }) })
      assert.equal(res.status, 200)
      await res.json()
    }
    assert.equal(mock.state.chatNew, 1)
    assert.equal(mock.state.turns, 2)
    const turns = mock.state.requests.filter((r) => r.path.endsWith("/local-turns"))
    assert.notEqual(turns[0].body.turn_id, turns[1].body.turn_id)
  } finally { await mock.close() }
})

test("usage maps TokenPlan 5h/7d windows", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const usage = await hooks.auth.usage(async () => auth)
    assert.equal(usage.plan, "TokenPlan")
    assert.equal(usage.windows.length, 2)
    assert.equal(usage.windows[0].name, "5 小时")
    assert.equal(usage.windows[0].used, 5)
    assert.equal(usage.windows[1].used, 20)
    assert.equal(usage.windows[0].resetsAt, "2026-11-28T23:36:34.000Z")
    assert.equal(usage.windows[0].amount, 500)
    assert.equal(usage.windows[0].limit, 10000)
    assert.equal(usage.windows[0].unit, "墨点")
    assert.match(usage.windows[0].display, /500 \/ 10000 墨点/)
    assert.equal(usage.windows[0].balance, undefined)
  } finally { await mock.close() }
})

test("401 catalog marks sign-in expired; 401 inference returns an error response", async () => {
  const mock = await startMockOrbit({ token })
  try {
    mock.setMode("401")
    const hooks = await makePlugin(mock)
    await assert.rejects(() => hooks.provider.models({ models: {} }, { auth }), (e) => e.signIn === "expired")
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "书生-S2.1-Flash", stream: false, messages: [{ role: "user", content: "hi" }] }) })
    assert.equal(res.status, 401)
    const payload = await res.json()
    assert.equal(payload.error.type, "authentication_error")
  } finally { await mock.close() }
})

test("upstream SSE error event becomes an OpenAI error frame", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "书生-S2.1-Flash", stream: true, messages: [{ role: "user", content: "error-event" }] }) })
    const text = await res.text()
    assert.match(text, /"error":\{"message":"mock upstream exploded"/)
    assert.doesNotMatch(text, /data: \[DONE\]/)
  } finally { await mock.close() }
})
test("chat pool isolates conversations and models", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    const call = (session, model) => loader.fetch("http://mock/v1/chat/completions", { method: "POST", headers: { "x-inkstone-session": session }, body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }) }).then((r) => r.json())
    await call("sess-a", "书生-S2.1-Flash")
    await call("sess-b", "书生-S2.1-Flash")
    await call("sess-a", "书生-Agents-A1")
    assert.equal(mock.state.chatNew, 3)
    await call("sess-a", "书生-S2.1-Flash")
    assert.equal(mock.state.chatNew, 3)
  } finally { await mock.close() }
})

test("first-frame SSE error becomes a non-2xx response with sign-in header", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "书生-S2.1-Flash", stream: true, messages: [{ role: "user", content: "error-first" }] }) })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
    const payload = await res.json()
    assert.equal(payload.error.type, "authentication_error")
    assert.match(payload.error.message, /token expired/)
  } finally { await mock.close() }
})

test("image requests are converted to orbit base64 image blocks", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "书生-S2.1-Flash", stream: false, messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] }] }) })
    assert.equal(res.status, 200)
    const inference = mock.state.requests.find((r) => r.path === "/api/orbit/v1/local-agent/messages")
    assert.ok(inference)
    const blocks = inference.body.messages[0].content
    assert.equal(blocks[0].type, "text")
    assert.equal(blocks[1].type, "image")
    assert.equal(blocks[1].source.type, "base64")
    assert.equal(blocks[1].source.media_type, "image/png")
    assert.equal(blocks[1].source.data, "iVBORw0KGgo=")
  } finally { await mock.close() }
})

test("unsupported image media types are refused with shape-refused", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "书生-S2.1-Flash", stream: false, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/svg+xml;base64,PHN2Zz4=" } }] }] }) })
    assert.equal(res.status, 400)
    assert.equal(res.headers.get("x-magpie-shape-refused"), "1")
    assert.equal(mock.state.messages, 0)
  } finally { await mock.close() }
})

test("HTTP 200 envelope errors map to sign-in and error responses", async () => {
  const mock = await startMockOrbit({ token })
  try {
    mock.setMode("envelope401")
    const hooks = await makePlugin(mock)
    await assert.rejects(() => hooks.provider.models({ models: {} }, { auth }), (e) => e.signIn === "expired")
    const usage = await hooks.auth.usage(async () => auth)
    assert.equal(usage.signIn, "expired")
    const loader = await hooks.auth.loader(async () => auth)
    const res = await loader.fetch("http://mock/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "书生-S2.1-Flash", stream: false, messages: [{ role: "user", content: "hi" }] }) })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "expired")
  } finally { await mock.close() }
})

test("checkin claims the monthly free grant once and then reports done", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const first = await hooks.auth.checkin(async () => auth)
    assert.equal(first.outcome, "claimed")
    const second = await hooks.auth.checkin(async () => auth)
    assert.equal(second.outcome, "done")
  } finally { await mock.close() }
})

test("auth.import reads tokens from lines and credential JSON", async () => {
  const mock = await startMockOrbit({ token })
  try {
    const hooks = await makePlugin(mock)
    const results = await hooks.auth.import([`uaa-token=${token}; other=1`])
    assert.equal(results.length, 1)
    assert.equal(results[0].type, "success")
    assert.equal(results[0].key, token)
    assert.equal(results[0].metadata.source, "import")
    const json = await hooks.auth.import([JSON.stringify({ credential: { token } })])
    assert.equal(json[0].type, "success")
    const none = await hooks.auth.import(["nothing here"])
    assert.equal(none[0].type, "failed")
  } finally { await mock.close() }
})

test("chat.headers hook adds the conversation session id", async () => {
  const hooks = await makePlugin({ url: "http://127.0.0.1:1" })
  const output = { headers: {} }
  await hooks["chat.headers"]({ sessionID: "sess-9", model: { providerID: PROVIDER_ID } }, output)
  assert.equal(output.headers["x-inkstone-session"], "sess-9")
  const other = { headers: {} }
  await hooks["chat.headers"]({ sessionID: "sess-9", model: { providerID: "other" } }, other)
  assert.deepEqual(other.headers, {})
})
