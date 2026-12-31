// OpenAI Chat Completions <-> InkStone agent-channel (orbit) protocol conversion.
// Pure conversion functions plus async image inlining; no credentials.

import { randomUUID } from "node:crypto"

const FINISH_REASONS = {
  end_turn: "stop",
  stop: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  max_output_tokens: "length",
  content_filter: "content_filter",
}

export const MAX_IMAGES = 100
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_TOTAL_IMAGE_BYTES = 40 * 1024 * 1024
const IMAGE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

export class ImageInputError extends Error {
  constructor(message, status = 400, shapeRefused = true) {
    super(message)
    this.name = "ImageInputError"
    this.isImageError = true
    this.status = status
    this.shapeRefused = shapeRefused
  }
}

export function mapFinishReason(reason) {
  return FINISH_REASONS[String(reason ?? "").trim()] ?? "stop"
}

export function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== "object") continue
    if ((block.type === "text" || block.type === "input_text") && typeof block.text === "string") parts.push(block.text)
  }
  return parts.join("")
}

export function parseDataUrl(value) {
  if (typeof value !== "string") return null
  const m = value.match(/^data:([^;,]+);base64,([\s\S]+)$/i)
  if (!m) return null
  return { mediaType: m[1].trim().toLowerCase(), data: m[2].replace(/\s+/g, "") }
}

function base64Bytes(data) {
  const s = String(data ?? "")
  if (!s) return 0
  const padding = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0
  return Math.max(0, Math.floor((s.length * 3) / 4) - padding)
}

function imageBlockFromUrl(url, ctx) {
  const parsed = parseDataUrl(url)
  if (!parsed) throw new ImageInputError("Image input must be a base64 data URL or an http(s) URL that can be fetched.", 400, true)
  return imageBlockFromBase64(parsed.mediaType, parsed.data, ctx)
}

function imageBlockFromBase64(mediaType, data, ctx) {
  const mt = String(mediaType ?? "").toLowerCase()
  if (!IMAGE_MEDIA_TYPES.has(mt)) {
    throw new ImageInputError(`Unsupported image media type "${mt || "unknown"}"; InkStone accepts image/png, image/jpeg, image/webp and image/gif.`, 400, true)
  }
  if (typeof data !== "string" || !data.trim()) throw new ImageInputError("Image data is empty.", 400, true)
  const bytes = base64Bytes(data)
  if (bytes > MAX_IMAGE_BYTES) throw new ImageInputError(`An image is larger than ${Math.floor(MAX_IMAGE_BYTES / 1048576)} MB.`, 400, true)
  if (ctx) {
    ctx.images += 1
    ctx.totalBytes += bytes
    if (ctx.images > MAX_IMAGES) throw new ImageInputError(`Too many images in one request (limit ${MAX_IMAGES}).`, 400, true)
    if (ctx.totalBytes > MAX_TOTAL_IMAGE_BYTES) throw new ImageInputError(`Total image bytes exceed ${Math.floor(MAX_TOTAL_IMAGE_BYTES / 1048576)} MB.`, 400, true)
  }
  return { type: "image", source: { type: "base64", media_type: mt, data } }
}

// Convert one OpenAI/Responses/Anthropic image block to orbit's image block.
function toOrbitImageBlock(block, ctx) {
  if (!block || typeof block !== "object") return null
  if (block.type === "image") {
    if (block.source && typeof block.source === "object") {
      if (block.source.type === "base64") return imageBlockFromBase64(block.source.media_type, block.source.data, ctx)
      if (block.source.type === "url" && typeof block.source.url === "string") return imageBlockFromUrl(block.source.url, ctx)
    }
    if (typeof block.url === "string") return imageBlockFromUrl(block.url, ctx)
    return null
  }
  if (block.type === "image_url" || block.type === "input_image") {
    const url = typeof block.image_url === "string" ? block.image_url : block.image_url?.url
    if (typeof url === "string") return imageBlockFromUrl(url, ctx)
    return null
  }
  return null
}

export function hasImageContent(messages) {
  if (!Array.isArray(messages)) return false
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue
      if (block.type === "image" || block.type === "image_url" || block.type === "input_image") return true
    }
  }
  return false
}

export function convertMessages(messages) {
  const out = []
  const imageCtx = { images: 0, totalBytes: 0 }
  if (!Array.isArray(messages)) return out
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || typeof msg !== "object") continue
    const role = String(msg.role ?? "").trim()
    if (role === "system" || role === "developer") continue
    if (role === "tool") {
      // Consecutive tool results (parallel tool calls) share one user message, as Anthropic does.
      const blocks = []
      while (i < messages.length && messages[i] && String(messages[i].role ?? "").trim() === "tool") {
        const t = messages[i]
        blocks.push({
          type: "tool_result",
          tool_use_id: String(t.tool_call_id ?? ""),
          is_error: Boolean(t.is_error),
          content: textOf(t.content),
        })
        i++
      }
      i--
      out.push({ role: "user", content: blocks })
      continue
    }
    if (role === "assistant") {
      const blocks = []
      if (typeof msg.reasoning_content === "string" && msg.reasoning_content) blocks.push({ type: "thinking", thinking: msg.reasoning_content })
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object") continue
          if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking) blocks.push({ type: "thinking", thinking: block.thinking })
        }
      }
      const text = textOf(msg.content)
      if (text) blocks.push({ type: "text", text })
      for (const call of msg.tool_calls ?? []) {
        if (!call || typeof call !== "object") continue
        const fn = call.function && typeof call.function === "object" ? call.function : {}
        let input = {}
        const raw = fn.arguments
        if (typeof raw === "string" && raw.trim()) {
          try { const parsed = JSON.parse(raw); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed } catch { /* keep {} */ }
        }
        blocks.push({ type: "tool_use", id: String(call.id ?? ""), name: String(fn.name ?? ""), input })
      }
      if (!blocks.length) blocks.push({ type: "text", text: "" })
      out.push({ role: "assistant", content: blocks })
      continue
    }
    // user, and any unknown role, is treated as user.
    const content = msg.content
    if (Array.isArray(content)) {
      const blocks = []
      for (const block of content) {
        if (!block || typeof block !== "object") continue
        if (block.type === "text" || block.type === "input_text") { blocks.push({ type: "text", text: String(block.text ?? "") }); continue }
        if (block.type === "image" || block.type === "image_url" || block.type === "input_image") {
          const img = toOrbitImageBlock(block, imageCtx)
          if (img) blocks.push(img)
          continue
        }
      }
      if (!blocks.length) blocks.push({ type: "text", text: "" })
      out.push({ role: "user", content: blocks })
    } else {
      out.push({ role: "user", content: [{ type: "text", text: textOf(content) }] })
    }
  }
  return out
}

export function convertSystem(messages) {
  const out = []
  if (!Array.isArray(messages)) return out
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue
    const role = String(msg.role ?? "")
    if (role !== "system" && role !== "developer") continue
    const text = textOf(msg.content)
    if (text) out.push(text)
  }
  return out
}

export function adaptToolSchema(value) {
  if (Array.isArray(value)) return value.map(adaptToolSchema)
  if (!value || typeof value !== "object") return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    // Orbit rejects required: [] and treats an omitted required as no required fields.
    if (key === "required" && Array.isArray(item) && item.length === 0) continue
    out[key] = adaptToolSchema(item)
  }
  return out
}

export function convertTools(tools) {
  const out = []
  if (!Array.isArray(tools)) return out
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue
    const fn = tool.function && typeof tool.function === "object" ? tool.function : tool
    const name = String(fn.name ?? "").trim()
    if (!name) continue
    const schema = fn.parameters
    out.push({
      name,
      description: String(fn.description ?? ""),
      input_schema: schema && typeof schema === "object" && !Array.isArray(schema) ? adaptToolSchema(schema) : { type: "object", properties: {} },
    })
  }
  return out
}

// Orbit uses Anthropic-style tool_choice objects. "required" is the forced-any
// case, so it maps to {"type":"any"}; named tools map to {"type":"tool","name"}.
export function convertToolChoice(choice) {
  const mapKind = (kind) => {
    if (kind === "required" || kind === "any") return { type: "any" }
    if (kind === "none") return { type: "none" }
    if (kind === "auto") return { type: "auto" }
    return { type: "auto" }
  }
  if (choice && typeof choice === "object") {
    const kind = String(choice.type ?? "").trim()
    if (kind === "function") {
      const fn = choice.function && typeof choice.function === "object" ? choice.function : {}
      return { type: "tool", name: String(fn.name ?? "") }
    }
    if (kind === "tool") return { type: "tool", name: String(choice.name ?? "") }
    return mapKind(kind)
  }
  if (typeof choice === "string" && choice.trim()) return mapKind(choice.trim())
  return { type: "auto" }
}

export function wantsThinking(body) {
  const effort = body?.reasoning_effort
  if (typeof effort === "string" && effort.trim() && effort.trim() !== "none" && effort.trim() !== "off") return true
  const reasoning = body?.reasoning
  if (typeof reasoning === "string" && reasoning.trim() && reasoning.trim() !== "none" && reasoning.trim() !== "off") return true
  if (reasoning && typeof reasoning === "object") {
    if (reasoning.enabled === true) return true
    if (typeof reasoning.effort === "string" && reasoning.effort.trim() && reasoning.effort.trim() !== "none" && reasoning.effort.trim() !== "off") return true
  }
  const thinking = body?.thinking
  if (thinking && typeof thinking === "object") return Boolean(thinking.enabled)
  if (thinking === true) return true
  if (body?.enable_thinking === true) return true
  return false
}

export function lastUserText(messages) {
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg && typeof msg === "object" && String(msg.role ?? "") === "user") return textOf(msg.content).trim()
  }
  return ""
}

// local-turns wants "what the user said this turn". On a tool-result turn the
// last user message is the original prompt, which is the closest true value.
export function lastPromptText(messages) {
  const user = lastUserText(messages)
  if (user) return user
  if (!Array.isArray(messages)) return ""
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg && typeof msg === "object" && String(msg.role ?? "") === "tool") return textOf(msg.content).trim()
  }
  return ""
}

// Fetch a remote image and return a data URL; data URLs pass through.
async function fetchImageAsDataUrl(url, fetchImpl, signal) {
  const f = fetchImpl || globalThis.fetch
  const timeout = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(20000) : undefined
  const combined = signal && timeout && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : (signal || timeout)
  let res
  try { res = await f(url, { method: "GET", redirect: "follow", signal: combined }) }
  catch (e) { throw new ImageInputError(`Could not fetch image ${url}: ${e?.message ?? e}`, 502, false) }
  if (!res.ok) throw new ImageInputError(`Image URL answered HTTP ${res.status}: ${url}`, 502, false)
  const mediaType = String(res.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase()
  if (!IMAGE_MEDIA_TYPES.has(mediaType)) throw new ImageInputError(`Image URL returned unsupported type "${mediaType || "unknown"}": ${url}`, 400, true)
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.length > MAX_IMAGE_BYTES) throw new ImageInputError(`An image is larger than ${Math.floor(MAX_IMAGE_BYTES / 1048576)} MB.`, 400, true)
  return { mediaType, data: Buffer.from(bytes).toString("base64") }
}

// Replace remote image URLs with orbit base64 image blocks before conversion.
// Data URLs and Anthropic base64 blocks are left for convertMessages.
export async function inlineImages(messages, { fetchImpl, signal } = {}) {
  if (!Array.isArray(messages)) return messages
  const out = []
  for (const msg of messages) {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) { out.push(msg); continue }
    const content = []
    for (const block of msg.content) {
      if (!block || typeof block !== "object") { content.push(block); continue }
      const type = String(block.type ?? "")
      if (type === "image") {
        if (block.source?.type === "url" && typeof block.source.url === "string") {
          const img = await fetchImageAsDataUrl(block.source.url, fetchImpl, signal)
          content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } })
        } else content.push(block)
        continue
      }
      if (type === "image_url" || type === "input_image") {
        const url = typeof block.image_url === "string" ? block.image_url : block.image_url?.url
        if (typeof url === "string" && /^https?:\/\//i.test(url)) {
          const img = await fetchImageAsDataUrl(url, fetchImpl, signal)
          content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } })
        } else content.push(block)
        continue
      }
      content.push(block)
    }
    out.push({ ...msg, content })
  }
  return out
}

export function buildInferenceBody(body, { model, chatId, turnId, requestId, thinking = false, clientVersion = "0.2.13", protocolVersion = "2.0" }) {
  const messages = body?.messages
  const system = convertSystem(messages)
  const extraSystem = body?.system
  if (typeof extraSystem === "string" && extraSystem.trim()) system.push(extraSystem.trim())
  else if (Array.isArray(extraSystem)) { const text = textOf(extraSystem); if (text) system.push(text) }
  return {
    protocol_version: protocolVersion || "2.0",
    chat_id: chatId,
    turn_id: turnId,
    request_id: requestId || randomUUID(),
    inference_kind: "turn",
    model,
    thinking: { enabled: Boolean(thinking) },
    system,
    tools: convertTools(body?.tools),
    tool_choice: convertToolChoice(body?.tool_choice),
    metadata: { locale: "zh", client_version: clientVersion || "0.2.13" },
    messages: convertMessages(messages),
  }
}

// One orbit SSE event -> 0..n OpenAI chat.completion.chunk objects.
export function translateEvent(event, state) {
  const kind = String(event?.type ?? "")
  const out = []
  const chunk = (delta, finish = null) => ({
    id: state.id || "chatcmpl-inkstone",
    object: "chat.completion.chunk",
    created: state.created || Math.floor(Date.now() / 1000),
    model: state.model || "",
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
  if (kind === "message_start") {
    state.id = String(event.response_id || state.id || "chatcmpl-inkstone")
    state.model = String(event.model || state.model || "")
    out.push(chunk({ role: "assistant" }))
    return out
  }
  if (kind === "thinking_delta") {
    const text = event.text
    if (typeof text === "string" && text) out.push(chunk({ reasoning_content: text }))
    return out
  }
  if (kind === "content_delta") {
    const text = event.text
    if (typeof text === "string" && text) out.push(chunk({ content: text }))
    return out
  }
  if (kind === "tool_use_start") {
    const index = state.tool_index ?? 0
    state.tool_index = index + 1
    state.tools ??= {}
    const id = String(event.id ?? "").trim() || `call_${index + 1}`
    state.tools[id] = index
    state.last_tool_index = index
    state.last_tool_id = id
    out.push(chunk({ tool_calls: [{ index, id, type: "function", function: { name: String(event.name ?? ""), arguments: "" } }] }))
    return out
  }
  if (kind === "tool_input_delta") {
    const id = String(event.id ?? "").trim()
    const mapped = id ? state.tools?.[id] : undefined
    const index = mapped ?? state.last_tool_index ?? 0
    const partial = event.partial_json
    if (typeof partial === "string" && partial) out.push(chunk({ tool_calls: [{ index, function: { arguments: partial } }] }))
    return out
  }
  if (kind === "usage") {
    if (event.usage && typeof event.usage === "object") state.usage = event.usage
    return out
  }
  if (kind === "message_end") {
    if (event.usage && typeof event.usage === "object") state.usage = event.usage
    let finish = mapFinishReason(event.stop_reason)
    if (finish === "stop" && (state.tool_index ?? 0) > 0) finish = "tool_calls"
    const final = chunk({}, finish)
    if (state.usage && typeof state.usage === "object") {
      const input = Number(state.usage.input_tokens) || 0
      const output = Number(state.usage.output_tokens) || 0
      final.usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
    }
    out.push(final)
    state.finished = true
    return out
  }
  if (kind === "error") {
    state.error = String(event.message || event.code || "InkStone upstream error")
    state.finished = true
  }
  return out
}

export function aggregateStream(chunks, model) {
  const content = []
  const reasoning = []
  const toolCalls = new Map()
  let finishReason = "stop"
  let usage = null
  let id = "chatcmpl-inkstone"
  let created = Math.floor(Date.now() / 1000)
  for (const chunk of chunks) {
    if (chunk.id) id = chunk.id
    if (chunk.created) created = chunk.created
    if (chunk.usage && typeof chunk.usage === "object") usage = chunk.usage
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta ?? {}
      if (typeof delta.content === "string") content.push(delta.content)
      if (typeof delta.reasoning_content === "string") reasoning.push(delta.reasoning_content)
      for (const call of delta.tool_calls ?? []) {
        const idx = Number(call.index) || 0
        let slot = toolCalls.get(idx)
        if (!slot) { slot = { id: "", type: "function", function: { name: "", arguments: "" } }; toolCalls.set(idx, slot) }
        if (call.id) slot.id = call.id
        if (call.function?.name) slot.function.name = call.function.name
        if (call.function?.arguments) slot.function.arguments += call.function.arguments
      }
      if (choice.finish_reason) finishReason = choice.finish_reason
    }
  }
  const message = { role: "assistant", content: content.join("") }
  if (reasoning.length) message.reasoning_content = reasoning.join("")
  if (toolCalls.size) message.tool_calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v)
  const out = { id, object: "chat.completion", created, model: model || "", choices: [{ index: 0, message, finish_reason: finishReason }] }
  if (usage) out.usage = usage
  return out
}

// Reads orbit's data: lines from a ReadableStream<Uint8Array>.
export async function* iterateSse(body, signal) {
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder("utf-8")
  let buffer = ""
  let aborted = false
  const onAbort = () => { aborted = true; try { reader.cancel() } catch { /* ignore */ } }
  if (signal) {
    if (signal.aborted) { onAbort(); throw Object.assign(new Error("request aborted"), { name: "AbortError" }) }
    signal.addEventListener("abort", onAbort, { once: true })
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (aborted || signal?.aborted) throw Object.assign(new Error("request aborted"), { name: "AbortError" })
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, "").trim()
        buffer = buffer.slice(nl + 1)
        if (!line || !line.startsWith("data:")) continue
        const payload = line.slice(5).trim()
        if (!payload || payload === "[DONE]") { if (payload === "[DONE]") return; continue }
        try { yield JSON.parse(payload) } catch { /* skip malformed frame */ }
      }
    }
    buffer += decoder.decode()
    const line = buffer.trim()
    if (line.startsWith("data:")) {
      const payload = line.slice(5).trim()
      if (payload && payload !== "[DONE]") { try { yield JSON.parse(payload) } catch { /* skip */ } }
    }
  } finally {
    if (signal) signal.removeEventListener("abort", onAbort)
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}