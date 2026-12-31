import test from "node:test"
import assert from "node:assert/strict"
import { assertEnvelope, statusForEnvelopeCode } from "../lib/orbit.mjs"
import { _internal } from "../index.mjs"

test("assertEnvelope accepts code 0, undefined and string 0", () => {
  assert.deepEqual(assertEnvelope({ code: 0, data: {} }), { code: 0, data: {} })
  assert.deepEqual(assertEnvelope({ data: {} }), { data: {} })
  assert.deepEqual(assertEnvelope({ code: "0", data: {} }), { code: "0", data: {} })
})

test("assertEnvelope maps HTTP-200 envelope errors to OrbitError statuses", () => {
  for (const [code, status] of [[401, 401], [403, 403], [404, 404], [404002, 404], [429, 429], [500, 502]]) {
    assert.throws(() => assertEnvelope({ code, msg: `err-${code}` }, "/x"), (e) => e.name === "OrbitError" && e.status === status && e.message === `err-${code}`)
  }
  assert.equal(statusForEnvelopeCode(404002), 404)
  assert.equal(statusForEnvelopeCode("0"), 502)
})

test("sign-in classification marks 401/403 expired and model-only 403 kept", () => {
  assert.equal(_internal.signInForStatus(401, "invalid token"), "expired")
  assert.equal(_internal.signInForStatus(403, "token expired"), "expired")
  assert.equal(_internal.signInForStatus(403, "model not allowed"), "kept")
  assert.equal(_internal.signInForStatus(500, "boom"), "")
})

test("orbit SSE error status mapping uses event code and message hints", () => {
  assert.equal(_internal.orbitEventStatus({ code: 401 }), 401)
  assert.equal(_internal.orbitEventStatus({ code: 404002 }), 404)
  assert.equal(_internal.orbitEventStatus({ code: 429 }), 429)
  assert.equal(_internal.orbitEventStatus({ message: "quota exceeded" }), 429)
  assert.equal(_internal.orbitEventStatus({ message: "invalid token" }), 401)
  assert.equal(_internal.orbitEventStatus({ message: "weird" }), 502)
})