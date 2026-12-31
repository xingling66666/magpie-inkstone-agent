import test from "node:test"
import assert from "node:assert/strict"
import { declareModels, mergeImageCapabilities, parseCatalog, parsePublicModels, toMagpieModels } from "../lib/catalog.mjs"

test("parseCatalog accepts envelope, data array, models, and bare array", () => {
  const row = { id: "书生-S2.1-Flash", canonical_id: "sage-s2.1-flash", display_name: "书生-S2.1-Flash", context_window: 524288, max_output_tokens: 131072, supports_thinking: true, supports_tools: true, supports_attachments: false }
  for (const payload of [
    { code: 0, data: { models: [row] } },
    { data: [row] },
    { models: [row] },
    [row],
  ]) {
    const rows = parseCatalog(payload)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].canonicalId, "sage-s2.1-flash")
    assert.equal(rows[0].contextWindow, 524288)
  }
})

test("toMagpieModels prefers ASCII canonical ids and keeps Auto distinct", () => {
  const rows = parseCatalog({ data: { models: [
    { id: "Auto", canonical_id: "sage-s2.1-flash", display_name: "Default", context_window: 524288, max_output_tokens: 131072, supports_thinking: true, supports_tools: true },
    { id: "书生-S2.1-Flash", canonical_id: "sage-s2.1-flash", display_name: "书生-S2.1-Flash", context_window: 524288, max_output_tokens: 131072, supports_thinking: true, supports_tools: true },
    { id: "书生-Agents-A1", canonical_id: "agents-a1", display_name: "书生-Agents-A1", context_window: 262144, max_output_tokens: 16384, supports_thinking: false, supports_tools: true, supports_attachments: true },
  ] } })
  const models = toMagpieModels(rows)
  assert.ok(models["sage-s2.1-flash"])
  assert.equal(models["sage-s2.1-flash"].id, "书生-S2.1-Flash")
  assert.equal(models["sage-s2.1-flash"].api.id, "书生-S2.1-Flash")
  assert.equal(models["auto"].api.id, "Auto")
  assert.equal(models["sage-s2.1-flash"].name, "书生-S2.1-Flash")
  assert.equal(models["sage-s2.1-flash"].limit.context, 524288)
  assert.equal(models["sage-s2.1-flash"].limit.output, 131072)
  assert.equal(models["sage-s2.1-flash"].tool_call, true)
  assert.equal(models["sage-s2.1-flash"].reasoning, true)
  assert.ok(models["auto"])
  assert.equal(models["auto"].id, "Auto")
  assert.equal(models["auto"].name, "Auto (Default)")
  assert.equal(models["agents-a1"].attachment, true)
  assert.deepEqual(models["agents-a1"].modalities.input, ["text", "image"])
})

test("declareModels returns cold-start models keyed by canonical ids", () => {
  const models = declareModels()
  assert.ok(models["sage-s2.1-flash"])
  assert.ok(models["agents-a1"])
  assert.ok(Object.keys(models).length >= 5)
})
test("mergeImageCapabilities uses public input_types for multimodal models", () => {
  const rows = parseCatalog({ data: { models: [
    { id: "书生-S2.1-Flash", canonical_id: "sage-s2.1-flash", supports_attachments: false },
    { id: "GLM-5.3", canonical_id: "glm-5.3", supports_attachments: false },
    { id: "Auto", canonical_id: "sage-s2.1-flash", supports_attachments: false },
    { id: "Deepseek-v4.1-Flash-1017", canonical_id: "deepseek-v4.1-flash-1017", supports_attachments: false },
  ] } })
  const pub = parsePublicModels({ data: { models: [
    { id: "Sage-S2.1-Flash", display_name: "书生-S2.1-Flash", model_type: "multimodal", input_types: ["text", "image"] },
    { id: "GLM-5.3", display_name: "GLM-5.3", model_type: "chat", input_types: ["text"] },
  ] } })
  const merged = mergeImageCapabilities(rows, pub)
  assert.equal(merged.find((r) => r.canonicalId === "sage-s2.1-flash").supportsAttachments, true)
  assert.equal(merged.find((r) => r.canonicalId === "glm-5.3").supportsAttachments, false)
  assert.equal(merged.find((r) => r.canonicalId === "deepseek-v4.1-flash-1017").supportsAttachments, true)
  const models = toMagpieModels(merged)
  assert.equal(models["sage-s2.1-flash"].attachment, true)
  assert.equal(models["glm-5.3"].attachment, false)
})