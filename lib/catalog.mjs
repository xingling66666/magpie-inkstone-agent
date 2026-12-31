// InkStone agent-channel model catalog -> magpie model objects.

export const DEFAULT_CONTEXT = 262144
export const DEFAULT_OUTPUT = 32768

const asInt = (v) => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim())
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined
}
const asString = (v) => (typeof v === "string" && v.trim() ? v.trim() : "")
const asList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()) : [])

export function normalizeCatalogRow(row) {
  if (!row || typeof row !== "object") return null
  const id = asString(row.id)
  if (!id) return null
  return {
    id,
    canonicalId: asString(row.canonical_id),
    displayName: asString(row.display_name) || id,
    tags: asList(row.tags),
    pro: Boolean(row.pro),
    contextWindow: asInt(row.context_window),
    maxOutputTokens: asInt(row.max_output_tokens),
    supportsThinking: Boolean(row.supports_thinking),
    supportsTools: Boolean(row.supports_tools),
    supportsAttachments: Boolean(row.supports_attachments),
    answerTransport: asString(row.answer_transport),
  }
}

// Accepts the envelope {data:{models:[...]}}, {data:[...]}, {models:[...]}, or a bare array.
export function parseCatalog(payload) {
  let rows = payload
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const data = payload.data
    if (Array.isArray(data)) rows = data
    else if (data && typeof data === "object") rows = Array.isArray(data.models) ? data.models : Array.isArray(data.data) ? data.data : []
    else rows = Array.isArray(payload.models) ? payload.models : []
  }
  if (!Array.isArray(rows)) return []
  const out = []
  const seen = new Set()
  for (const row of rows) {
    const m = normalizeCatalogRow(row)
    if (!m || seen.has(m.id)) continue
    seen.add(m.id)
    out.push(m)
  }
  return out
}

export function modelObject(row) {
  const context = row.contextWindow || DEFAULT_CONTEXT
  const output = row.maxOutputTokens || DEFAULT_OUTPUT
  const reasoning = Boolean(row.supportsThinking)
  const tool = Boolean(row.supportsTools)
  // InkStone 0.3.5 sends Anthropic-style image blocks ({type:"image", source:{type:"base64",...}})
  // and the catalog says which models take attachments.
  const image = Boolean(row.supportsAttachments)
  const inputs = image ? ["text", "image"] : ["text"]
  const inputFlags = { text: true, image, audio: false, video: false, pdf: false }
  const displayName = row.id === "Auto" ? (row.displayName && row.displayName !== "Auto" ? `Auto (${row.displayName})` : "Auto") : (row.displayName || row.id)
  return {
    name: displayName,
    id: row.id,
    // magpie keys a model by the map key; api.id is the id the upstream API receives.
    // Orbit accepts both the client-facing id (e.g. 书生-S2.1-Flash) and canonical_id;
    // keeping the client-facing id here also makes Auto send "Auto", not its lower-case key.
    api: { id: row.id },
    reasoning,
    tool_call: tool,
    attachment: image,
    modalities: { input: inputs, output: ["text"] },
    limit: { context, output },
    capabilities: { reasoning, toolcall: tool, attachment: image, input: inputFlags, output: { text: true } },
    variants: reasoning ? { low: {}, high: {} } : undefined,
  }
}

// Builds the provider.models map. Keys prefer the ASCII canonical id; the API id
// stays the client-facing id (e.g. 书生-S2.1-Flash) which orbit accepts as well.
export function toMagpieModels(rows) {
  const ordered = [...rows].sort((a, b) => (a.id === "Auto" ? 1 : 0) - (b.id === "Auto" ? 1 : 0))
  const out = {}
  const used = new Set()
  for (const row of ordered) {
    let base = row.canonicalId || row.id
    if (row.id === "Auto" && used.has(base)) base = "auto"
    let key = base
    if (used.has(key)) {
      if (row.id === "Auto") key = "auto"
      if (used.has(key)) {
        let n = 2
        while (used.has(`${base}-${n}`)) n++
        key = `${base}-${n}`
      }
    }
    used.add(key)
    out[key] = modelObject(row)
  }
  return out
}

// Public TokenPlan model metadata (no auth) is authoritative for multimodal input:
// the orbit catalog's supports_attachments is false even for multimodal models.
export function parsePublicModels(payload) {
  const rows = payload?.data?.models ?? payload?.models ?? (Array.isArray(payload?.data) ? payload.data : [])
  const out = []
  for (const row of rows) {
    if (!row || typeof row !== "object") continue
    const id = asString(row.id)
    if (!id) continue
    out.push({ id, displayName: asString(row.display_name) || asString(row.display_name_en) || id, modelType: asString(row.model_type), inputs: asList(row.input_types) })
  }
  return out
}

export function mergeImageCapabilities(rows, publicRows) {
  if (!Array.isArray(rows)) return rows
  if (!Array.isArray(publicRows) || !publicRows.length) return rows
  const byKey = new Map()
  for (const p of publicRows) {
    for (const key of [p.id, p.displayName].filter(Boolean)) {
      const k = key.toLowerCase()
      if (!byKey.has(k)) byKey.set(k, p)
    }
  }
  return rows.map((row) => {
    const meta = [row.canonicalId, row.id].filter(Boolean).map((k) => k.toLowerCase()).map((k) => byKey.get(k)).find(Boolean)
    let supports = row.supportsAttachments
    if (meta) supports = meta.inputs.includes("image")
    else if (/^(sage|agents|deepseek|qwen|kimi)/i.test(row.canonicalId || row.id)) supports = true
    return { ...row, supportsAttachments: supports }
  })
}

// Cold-start fallback before the live catalog is read (or when it cannot be read).
// The live /local-agent/models response is always authoritative.
const BOOT_ROWS = [
  { id: "书生-S2.1-Flash", canonicalId: "sage-s2.1-flash", displayName: "书生-S2.1-Flash", contextWindow: 524288, maxOutputTokens: 131072, supportsThinking: true, supportsTools: true, supportsAttachments: true },
  { id: "书生-Agents-A1", canonicalId: "agents-a1", displayName: "书生-Agents-A1", contextWindow: 262144, maxOutputTokens: 16384, supportsThinking: false, supportsTools: true, supportsAttachments: true },
  { id: "书生-A1.5", canonicalId: "sage-a1.5", displayName: "书生-A1.5", contextWindow: 256000, maxOutputTokens: 16384, supportsThinking: false, supportsTools: true, supportsAttachments: true },
  { id: "书生-A1.5-Taiyi", canonicalId: "sage-a1.5-taiyi", displayName: "书生-A1.5-Taiyi", contextWindow: 524288, maxOutputTokens: 16384, supportsThinking: false, supportsTools: true, supportsAttachments: false },
  { id: "书生-Atria-Dawn", canonicalId: "atria-dawn", displayName: "书生-Atria-Dawn", contextWindow: 512000, maxOutputTokens: 32768, supportsThinking: false, supportsTools: false, supportsAttachments: false },
  { id: "书生-S2", canonicalId: "intern-s2", displayName: "书生-S2", contextWindow: 256000, maxOutputTokens: 32768, supportsThinking: false, supportsTools: true, supportsAttachments: true },
  { id: "Deepseek-v4.1-Flash-1017", canonicalId: "deepseek-v4.1-flash-1017", displayName: "Deepseek-v4.1-Flash-1017", contextWindow: 1000000, maxOutputTokens: 65536, supportsThinking: true, supportsTools: true, supportsAttachments: true },
  { id: "GLM-5.3", canonicalId: "glm-5.3", displayName: "GLM-5.3", contextWindow: 1000000, maxOutputTokens: 131072, supportsThinking: true, supportsTools: true, supportsAttachments: false },
  { id: "Kimi-K2.7-Code", canonicalId: "kimi-k2.7-code", displayName: "Kimi-K2.7-Code", contextWindow: 262144, maxOutputTokens: 16384, supportsThinking: true, supportsTools: true, supportsAttachments: true },
  { id: "Qwen3.8-Flash", canonicalId: "qwen3.8-flash", displayName: "Qwen3.8-Flash", contextWindow: 1000000, maxOutputTokens: 16384, supportsThinking: true, supportsTools: true, supportsAttachments: true },
  { id: "Qwen3.7-Plus", canonicalId: "qwen3.7-plus", displayName: "Qwen3.7-Plus", contextWindow: 1000000, maxOutputTokens: 16384, supportsThinking: true, supportsTools: true, supportsAttachments: true },
]

export function declareModels() {
  return toMagpieModels(BOOT_ROWS)
}