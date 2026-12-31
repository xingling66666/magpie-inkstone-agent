import test from "node:test"
import assert from "node:assert/strict"
import {
  adaptToolSchema,
  aggregateStream,
  buildInferenceBody,
  convertMessages,
  convertSystem,
  convertToolChoice,
  convertTools,
  hasImageContent,
  ImageInputError,
  inlineImages,
  mapFinishReason,
  translateEvent,
  wantsThinking,
} from "../lib/convert.mjs"

test("mapFinishReason covers orbit stop reasons", () => {
  assert.equal(mapFinishReason("end_turn"), "stop")
  assert.equal(mapFinishReason("tool_use"), "tool_calls")
  assert.equal(mapFinishReason("max_tokens"), "length")
  assert.equal(mapFinishReason("unknown"), "stop")
})

test("buildInferenceBody follows the strict orbit schema", () => {
  const body = buildInferenceBody({
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi", tool_calls: [{ id: "c1", type: "function", function: { name: "get", arguments: "{\"x\":1}" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
    ],
    tools: [{ type: "function", function: { name: "get", description: "get x", parameters: { type: "object", properties: { x: { type: "number" } }, required: [] } } }],
    tool_choice: "required",
    reasoning_effort: "high",
  }, { model: "书生-S2.1-Flash", chatId: 42, turnId: "t-1", thinking: true, clientVersion: "0.2.13" })
  assert.equal(body.protocol_version, "2.0")
  assert.equal(body.chat_id, 42)
  assert.equal(body.turn_id, "t-1")
  assert.equal(body.inference_kind, "turn")
  assert.deepEqual(body.thinking, { enabled: true })
  assert.deepEqual(body.system, ["be brief"])
  assert.deepEqual(body.messages[0], { role: "user", content: [{ type: "text", text: "hello" }] })
  assert.equal(body.messages[1].content[1].type, "tool_use")
  assert.equal(body.messages[1].content[1].input.x, 1)
  assert.equal(body.messages[2].content[0].type, "tool_result")
  assert.equal(body.messages[2].content[0].content, "ok")
  assert.equal(body.messages[2].content[0].is_error, false)
  assert.equal(body.tools[0].name, "get")
  assert.equal(body.tools[0].input_schema.required, undefined)
  assert.deepEqual(body.tool_choice, { type: "any" })
  assert.equal(body.metadata.locale, "zh")
})

test("convertMessages converts data URL and Anthropic image blocks to orbit image blocks", () => {
  const out = convertMessages([{ role: "user", content: [
    { type: "text", text: "a" },
    { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } },
    { type: "text", text: "b" },
  ] }])
  assert.deepEqual(out[0].content, [
    { type: "text", text: "a" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQ" } },
    { type: "text", text: "b" },
  ])
})

test("convertMessages refuses unsupported image media types", () => {
  assert.throws(() => convertMessages([{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/svg+xml;base64,PHN2Zz4=" } }] }]), (e) => e instanceof ImageInputError && e.shapeRefused === true)
})

test("inlineImages fetches remote image URLs into base64 image blocks", async () => {
  const calls = []
  const fakeFetch = async (url) => {
    calls.push(url)
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } })
  }
  const messages = [{ role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url: "https://example.test/a.png" } }] }]
  const inlined = await inlineImages(messages, { fetchImpl: fakeFetch })
  assert.deepEqual(calls, ["https://example.test/a.png"])
  assert.equal(inlined[0].content[1].type, "image")
  assert.equal(inlined[0].content[1].source.type, "base64")
  assert.equal(inlined[0].content[1].source.media_type, "image/png")
  assert.equal(inlined[0].content[1].source.data, Buffer.from([1, 2, 3]).toString("base64"))
})

test("inlineImages rejects non-image remote content", async () => {
  const fakeFetch = async () => new Response("not an image", { status: 200, headers: { "content-type": "text/plain" } })
  await assert.rejects(() => inlineImages([{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test/x" } }] }], { fetchImpl: fakeFetch }), (e) => e instanceof ImageInputError && e.shapeRefused === true)
})

test("convertMessages preserves assistant thinking blocks", () => {
  const out = convertMessages([{ role: "assistant", reasoning_content: "why", content: "answer" }])
  assert.equal(out[0].content[0].type, "thinking")
  assert.equal(out[0].content[0].thinking, "why")
  assert.equal(out[0].content[1].type, "text")
})

test("convertSystem and convertTools handle empty and malformed inputs", () => {
  assert.deepEqual(convertSystem(null), [])
  assert.deepEqual(convertSystem([{ role: "system", content: [{ type: "text", text: "s" }] }]), ["s"])
  assert.deepEqual(convertTools([{ type: "function", function: { name: "n" } }])[0].input_schema, { type: "object", properties: {} })
  assert.deepEqual(convertToolChoice({ type: "function", function: { name: "f" } }), { type: "tool", name: "f" })
  assert.deepEqual(convertToolChoice("required"), { type: "any" })
  assert.deepEqual(convertToolChoice("none"), { type: "none" })
  assert.deepEqual(convertToolChoice({ type: "any" }), { type: "any" })
  assert.deepEqual(convertSystem([{ role: "developer", content: "dev" }]), ["dev"])
  assert.equal(convertMessages([{ role: "developer", content: "dev" }, { role: "user", content: "u" }]).length, 1)
  assert.deepEqual(adaptToolSchema({ required: [], nested: { required: [] } }), { nested: {} })
})

test("wantsThinking recognizes the common request spellings", () => {
  assert.equal(wantsThinking({ reasoning_effort: "high" }), true)
  assert.equal(wantsThinking({ reasoning_effort: "none" }), false)
  assert.equal(wantsThinking({ thinking: { enabled: true } }), true)
  assert.equal(wantsThinking({ thinking: false }), false)
  assert.equal(wantsThinking({ reasoning: { effort: "low" } }), true)
  assert.equal(wantsThinking({ enable_thinking: true }), true)
})

test("translateEvent maps orbit SSE to OpenAI chunks", () => {
  const state = { model: "m", created: 1 }
  assert.deepEqual(translateEvent({ type: "message_start", response_id: "r1", model: "m" }, state)[0].choices[0].delta, { role: "assistant" })
  assert.equal(translateEvent({ type: "thinking_delta", text: "think" }, state)[0].choices[0].delta.reasoning_content, "think")
  assert.equal(translateEvent({ type: "content_delta", text: "hello" }, state)[0].choices[0].delta.content, "hello")
  const start = translateEvent({ type: "tool_use_start", id: "c1", name: "get" }, state)[0]
  assert.equal(start.choices[0].delta.tool_calls[0].function.name, "get")
  assert.equal(translateEvent({ type: "tool_input_delta", id: "c1", partial_json: "{\"x\":" }, state)[0].choices[0].delta.tool_calls[0].function.arguments, "{\"x\":")
  assert.equal(translateEvent({ type: "usage", usage: { input_tokens: 3, output_tokens: 4 } }, state).length, 0)
  const end = translateEvent({ type: "message_end", stop_reason: "tool_use" }, state)[0]
  assert.equal(end.choices[0].finish_reason, "tool_calls")
  assert.deepEqual(end.usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 })
  assert.equal(state.finished, true)
})

test("aggregateStream builds a whole chat.completion", () => {
  const state = { model: "m", created: 1 }
  const chunks = []
  for (const ev of [
    { type: "message_start", response_id: "r1", model: "m" },
    { type: "thinking_delta", text: "t" },
    { type: "content_delta", text: "he" },
    { type: "content_delta", text: "llo" },
    { type: "tool_use_start", id: "c1", name: "get" },
    { type: "tool_input_delta", id: "c1", partial_json: "{\"x\":1}" },
    { type: "usage", usage: { input_tokens: 3, output_tokens: 4 } },
    { type: "message_end", stop_reason: "tool_use" },
  ]) chunks.push(...translateEvent(ev, state))
  const reply = aggregateStream(chunks, "m")
  assert.equal(reply.object, "chat.completion")
  assert.equal(reply.choices[0].message.content, "hello")
  assert.equal(reply.choices[0].message.reasoning_content, "t")
  assert.equal(reply.choices[0].message.tool_calls[0].function.arguments, "{\"x\":1}")
  assert.equal(reply.choices[0].finish_reason, "tool_calls")
  assert.equal(reply.usage.total_tokens, 7)
})
test("hasImageContent detects image blocks in Chat, Responses and Anthropic shapes", () => {
  assert.equal(hasImageContent([{ role: "user", content: "hi" }]), false)
  assert.equal(hasImageContent([{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }]), true)
  assert.equal(hasImageContent([{ role: "user", content: [{ type: "input_image", image_url: "x" }] }]), true)
  assert.equal(hasImageContent([{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "x" } }] }]), true)
})

test("consecutive tool results are grouped into one user message", () => {
  const out = convertMessages([
    { role: "user", content: "do two things" },
    { role: "assistant", content: null, tool_calls: [
      { id: "a", type: "function", function: { name: "f", arguments: "{}" } },
      { id: "b", type: "function", function: { name: "g", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "a", content: "one" },
    { role: "tool", tool_call_id: "b", content: "two" },
  ])
  assert.equal(out.length, 3)
  assert.equal(out[2].role, "user")
  assert.equal(out[2].content.length, 2)
  assert.equal(out[2].content[0].type, "tool_result")
  assert.equal(out[2].content[0].tool_use_id, "a")
  assert.equal(out[2].content[1].tool_use_id, "b")
})

test("tool calls without ids get stable generated ids and deltas map by id", () => {
  const state = { model: "m", created: 1 }
  const first = translateEvent({ type: "tool_use_start", name: "a" }, state)[0]
  const second = translateEvent({ type: "tool_use_start", name: "b" }, state)[0]
  assert.equal(first.choices[0].delta.tool_calls[0].id, "call_1")
  assert.equal(second.choices[0].delta.tool_calls[0].id, "call_2")
  const delta = translateEvent({ type: "tool_input_delta", id: "call_1", partial_json: "{}" }, state)[0]
  assert.equal(delta.choices[0].delta.tool_calls[0].index, 0)
  const fallback = translateEvent({ type: "tool_input_delta", partial_json: "{}" }, state)[0]
  assert.equal(fallback.choices[0].delta.tool_calls[0].index, 1)
  const end = translateEvent({ type: "message_end", stop_reason: "end_turn" }, state)[0]
  assert.equal(end.choices[0].finish_reason, "tool_calls")
})
