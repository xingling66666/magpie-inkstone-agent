#!/usr/bin/env bash
# Isolated smoke test for the magpie-inkstone-agent provider plugin.
#
# Starts test/mock-orbit.mjs on a free high port, creates a throwaway HOME /
# XDG tree, installs the plugin from this repo, signs in with a synthetic
# uaa-token JWT, then exercises: plugin listing, provider test, quota, and a
# full gateway request (models, non-stream chat, stream chat, tool call).
#
# Nothing outside the temp sandbox is written; the real magpie config
# (~/.config/magpie, the running gateway on 3425/3430) is never touched.
#
# Usage:
#   scripts/smoke.sh                 # run and delete the sandbox
#   KEEP_SANDBOX=1 scripts/smoke.sh  # keep the sandbox for inspection
#   MAGPIE_BIN=/path/to/magpie scripts/smoke.sh
set -euo pipefail

PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MAGPIE="${MAGPIE_BIN:-magpie}"
NODE="${NODE_BIN:-node}"
KEEP_SANDBOX="${KEEP_SANDBOX:-0}"

say() { printf '\n== %s ==\n' "$*"; }
pass() { printf 'PASS: %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }

command -v "$MAGPIE" >/dev/null 2>&1 || fail "magpie not found (set MAGPIE_BIN)"
command -v "$NODE" >/dev/null 2>&1 || fail "node not found (set NODE_BIN)"
[ -f "$PLUGIN_DIR/package.json" ] || fail "plugin not found at $PLUGIN_DIR"

SB="$(mktemp -d "${TMPDIR:-/tmp}/inkstone-smoke.XXXXXX")"
MOCK_PID=""
SERVE_PID=""
cleanup() {
  local code=$?
  if [ -n "$SERVE_PID" ]; then
    for child in $(pgrep -P "$SERVE_PID" 2>/dev/null || true); do kill "$child" 2>/dev/null || true; done
    kill "$SERVE_PID" 2>/dev/null || true
  fi
  if [ -n "$MOCK_PID" ]; then kill "$MOCK_PID" 2>/dev/null || true; fi
  wait 2>/dev/null || true
  if [ "$KEEP_SANDBOX" = "1" ]; then
    printf 'sandbox kept: %s\n' "$SB"
  elif [ -n "$SB" ] && [ -d "$SB" ]; then
    rm -rf "$SB"
  fi
  exit "$code"
}
trap cleanup EXIT

# Isolated magpie environment: every config/cache/data path lives in $SB.
export HOME="$SB"
export XDG_CONFIG_HOME="$SB/.config"
export XDG_CACHE_HOME="$SB/.cache"
export XDG_DATA_HOME="$SB/.local/share"
export XDG_STATE_HOME="$SB/.local/state"
export NO_COLOR=1
if command -v bun >/dev/null 2>&1; then export MAGPIE_BUN="$(command -v bun)"; fi

free_port() {
  "$NODE" -e 'const net=require("node:net");const s=net.createServer();s.once("error",()=>process.exit(1));s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})'
}
MOCK_PORT="$(free_port)"
GW_PORT="$(free_port)"
[ "$MOCK_PORT" != "$GW_PORT" ] || GW_PORT="$(free_port)"
[ "$GW_PORT" != "3425" ] && [ "$GW_PORT" != "3430" ] || GW_PORT="$(free_port)"
export MAGPIE_ADDR="127.0.0.1:$GW_PORT"

# Synthetic uaa-token: a JWT-shaped string with jti (ssoUid) and a future exp.
TOKEN="$("$NODE" -e 'const b=(o)=>Buffer.from(JSON.stringify(o)).toString("base64url");console.log(b({alg:"HS512",typ:"JWT"})+"."+b({jti:"12345678",username:"smoke",exp:Math.floor(Date.now()/1000)+86400})+".smoke")')"
SSO_UID="12345678"
[ "${#TOKEN}" -ge 16 ] || fail "synthetic token too short"
pass "sandbox $SB (mock $MOCK_PORT, gateway $GW_PORT)"

say "start mock orbit"
"$NODE" "$PLUGIN_DIR/test/mock-orbit.mjs" --port "$MOCK_PORT" --token "$TOKEN" --id "$SSO_UID" --log "$SB/mock-requests.jsonl" --quiet >"$SB/mock.out" 2>"$SB/mock.err" &
MOCK_PID=$!
MOCK_URL=""
for _ in $(seq 1 100); do
  if [ -s "$SB/mock.out" ]; then
    MOCK_URL="$(sed -n 's/^MOCK_ORBIT_URL=//p' "$SB/mock.out" | head -n1)"
    break
  fi
  kill -0 "$MOCK_PID" 2>/dev/null || { cat "$SB/mock.err" >&2 || true; fail "mock-orbit exited early"; }
  sleep 0.1
done
[ -n "$MOCK_URL" ] || { cat "$SB/mock.err" >&2 || true; fail "mock-orbit did not print MOCK_ORBIT_URL"; }
pass "mock-orbit listening at $MOCK_URL"

# The plugin reads these env overrides; both point at the mock.
export INKSTONE_ORBIT_BASE_URL="$MOCK_URL/api/orbit/v1"
export INKSTONE_TOKENPLAN_BASE_URL="$MOCK_URL/api/tokenplan/v1"
export INKSTONE_CLIENT_VERSION="0.2.13"

say "magpie plugin add"
if ! "$MAGPIE" plugin add --yes "$PLUGIN_DIR" </dev/null >"$SB/add.log" 2>&1; then
  cat "$SB/add.log" >&2 || true
  fail "magpie plugin add"
fi
pass "plugin added from $PLUGIN_DIR"

say "magpie plugin --json"
"$MAGPIE" plugin --json >"$SB/plugin.json" 2>"$SB/plugin.err" || { cat "$SB/plugin.err" >&2 || true; fail "magpie plugin --json"; }
"$NODE" - "$SB/plugin.json" <<'NODE'
const fs = require("node:fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const hit = (j.loaded || []).find((p) => (p.provides || []).includes("inkstone-agent"))
if (!hit) { console.error("loaded does not provide inkstone-agent: " + JSON.stringify(j.loaded)); process.exit(1) }
console.log("PASS: loaded provides " + hit.provides.join(","))
NODE

say "magpie plugin login (uaa-token from stdin)"
if ! printf '%s\n' "$TOKEN" | "$MAGPIE" plugin login inkstone-agent --no-open >"$SB/login.log" 2>&1; then
  cat "$SB/login.log" >&2 || true
  fail "magpie plugin login"
fi
grep -q "signed in" "$SB/login.log" || { cat "$SB/login.log" >&2 || true; fail "login output lacks 'signed in'"; }
pass "signed in to inkstone-agent"

say "magpie plugin list --json"
"$MAGPIE" plugin list --json >"$SB/list.json" 2>"$SB/list.err" || { cat "$SB/list.err" >&2 || true; fail "magpie plugin list --json"; }
"$NODE" - "$SB/list.json" <<'NODE'
const fs = require("node:fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const p = (j.providers || []).find((x) => x.id === "inkstone-agent")
if (!p) { console.error("provider inkstone-agent missing: " + JSON.stringify((j.providers || []).map((x) => x.id))); process.exit(1) }
if (p.signedIn !== true) { console.error("provider not signed in"); process.exit(1) }
if (!Array.isArray(p.models) || p.models.length === 0) { console.error("provider has no models"); process.exit(1) }
const method = (p.methods || [])[0] || {}
console.log("PASS: provider " + p.id + " signedIn=" + p.signedIn + " models=" + p.models.length + " method=" + method.type)
NODE

say "magpie provider test"
if ! "$MAGPIE" provider test inkstone-agent >"$SB/ptest.log" 2>&1; then
  cat "$SB/ptest.log" >&2 || true
  fail "magpie provider test"
fi
grep -q "mock-" "$SB/ptest.log" || { cat "$SB/ptest.log" >&2 || true; fail "provider test did not hit a mock model"; }
pass "provider test hit the mock ($(grep -o 'mock-[a-z]*' "$SB/ptest.log" | head -n1))"

say "magpie quota --json"
"$MAGPIE" quota inkstone-agent --json >"$SB/quota.json" 2>"$SB/quota.err" || { cat "$SB/quota.err" >&2 || true; fail "magpie quota"; }
"$NODE" - "$SB/quota.json" <<'NODE'
const fs = require("node:fs")
const rows = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const row = (Array.isArray(rows) ? rows : []).find((x) => x.provider === "inkstone-agent")
if (!row) { console.error("quota row missing"); process.exit(1) }
const windows = row.windows || []
const w5 = windows.find((w) => String(w.name).includes("5"))
const w7 = windows.find((w) => String(w.name).includes("7"))
if (!w5 || !w7) { console.error("expected 5h and 7d windows: " + JSON.stringify(windows.map((w) => w.name))); process.exit(1) }
if (typeof w5.amount !== "number" || typeof w7.amount !== "number") { console.error("window amounts missing"); process.exit(1) }
if (typeof w5.limit !== "number" || typeof w7.limit !== "number") { console.error("window limits missing"); process.exit(1) }
if (!w5.display || !w7.display) { console.error("window display missing"); process.exit(1) }
if (w5.unit !== "墨点" || w7.unit !== "墨点") { console.error("window unit missing"); process.exit(1) }
if (!w5.resetsAt || !w7.resetsAt) { console.error("window resetsAt missing"); process.exit(1) }
console.log("PASS: quota plan=" + row.plan + " 5h=" + w5.display + " 7d=" + w7.display)
NODE

say "start sandbox gateway and exercise requests"
KEY="$("$MAGPIE" gateway-key add smoke 2>/dev/null | grep -o 'sk-magpie-key-[A-Za-z0-9]*' | tail -n1)"
[ -n "$KEY" ] || fail "could not create a sandbox gateway key"
"$MAGPIE" serve >"$SB/serve.out" 2>"$SB/serve.err" &
SERVE_PID=$!
UP=0
for _ in $(seq 1 150); do
  if "$MAGPIE" healthcheck --addr "127.0.0.1:$GW_PORT" >/dev/null 2>&1; then UP=1; break; fi
  kill -0 "$SERVE_PID" 2>/dev/null || { cat "$SB/serve.err" >&2 || true; fail "magpie serve exited early"; }
  sleep 0.1
done
[ "$UP" = "1" ] || { cat "$SB/serve.err" >&2 || true; fail "sandbox gateway did not come up"; }
pass "sandbox gateway up at http://127.0.0.1:$GW_PORT"

BASE="http://127.0.0.1:$GW_PORT"
curl -sS -m 30 "$BASE/v1/models" -H "Authorization: Bearer $KEY" >"$SB/models.json" || fail "GET /v1/models"
"$NODE" - "$SB/models.json" <<'NODE'
const fs = require("node:fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const ids = (j.data || []).map((m) => m.id)
for (const want of ["inkstone-agent/mock-alpha", "inkstone-agent/mock-beta"]) {
  if (!ids.includes(want)) { console.error("missing " + want + " in " + ids.join(",")); process.exit(1) }
}
console.log("PASS: /v1/models lists " + ids.filter((x) => x.startsWith("inkstone-agent/")).join(","))
NODE

curl -sS -m 60 "$BASE/v1/chat/completions" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"inkstone-agent/mock-alpha","messages":[{"role":"user","content":"smoke non-stream"}]}' >"$SB/chat.json" || fail "non-stream chat"
"$NODE" - "$SB/chat.json" <<'NODE'
const fs = require("node:fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const c = (j.choices || [])[0] || {}
if (c.finish_reason !== "stop") { console.error("finish_reason=" + c.finish_reason); process.exit(1) }
const text = c.message && c.message.content
if (text !== "mock-orbit reply to: smoke non-stream") { console.error("content=" + JSON.stringify(text)); process.exit(1) }
if (!j.usage || !(j.usage.total_tokens > 0)) { console.error("usage missing"); process.exit(1) }
console.log("PASS: non-stream chat -> " + JSON.stringify(text) + " usage=" + j.usage.total_tokens)
NODE

curl -sS -m 60 -N "$BASE/v1/chat/completions" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"inkstone-agent/mock-alpha","stream":true,"messages":[{"role":"user","content":"smoke stream"}]}' >"$SB/stream.sse" || fail "stream chat"
"$NODE" - "$SB/stream.sse" <<'NODE'
const fs = require("node:fs")
const NL = String.fromCharCode(10)
const lines = fs.readFileSync(process.argv[2], "utf8").split(NL)
let text = ""
let finish = null
let done = false
let chunks = 0
for (const raw of lines) {
  const line = raw.trim()
  if (!line.startsWith("data:")) continue
  const payload = line.slice(5).trim()
  if (payload === "[DONE]") { done = true; continue }
  if (!payload) continue
  let j
  try { j = JSON.parse(payload) } catch { continue }
  chunks++
  for (const ch of j.choices || []) {
    const d = ch.delta || {}
    if (typeof d.content === "string") text += d.content
    if (ch.finish_reason) finish = ch.finish_reason
  }
}
if (!done) { console.error("stream has no [DONE]"); process.exit(1) }
if (finish !== "stop") { console.error("stream finish_reason=" + finish); process.exit(1) }
if (text !== "mock-orbit reply to: smoke stream") { console.error("stream text=" + JSON.stringify(text)); process.exit(1) }
console.log("PASS: stream chat -> " + JSON.stringify(text) + " (" + chunks + " chunks, [DONE])")
NODE

curl -sS -m 60 "$BASE/v1/chat/completions" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"inkstone-agent/mock-beta","messages":[{"role":"user","content":"weather?"}],"tools":[{"type":"function","function":{"name":"get_weather","description":"weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}' >"$SB/tool.json" || fail "tool chat"
"$NODE" - "$SB/tool.json" <<'NODE'
const fs = require("node:fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const c = (j.choices || [])[0] || {}
if (c.finish_reason !== "tool_calls") { console.error("finish_reason=" + c.finish_reason); process.exit(1) }
const call = (c.message && c.message.tool_calls || [])[0]
if (!call || call.function.name !== "get_weather") { console.error("tool_calls=" + JSON.stringify(c.message && c.message.tool_calls)); process.exit(1) }
let args = {}
try { args = JSON.parse(call.function.arguments) } catch { console.error("arguments not JSON: " + call.function.arguments); process.exit(1) }
if (args.city !== "mock") { console.error("arguments=" + call.function.arguments); process.exit(1) }
console.log("PASS: tool chat -> " + call.function.name + " " + call.function.arguments + " finish_reason=tool_calls")
NODE

curl -sS -m 60 "$BASE/v1/chat/completions" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"inkstone-agent/mock-beta","messages":[{"role":"user","content":[{"type":"text","text":"what is in this image"},{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0KGgo="}}]}]}' >"$SB/image.json" || fail "image chat"
"$NODE" - "$SB/image.json" <<'NODE'
const fs = require("node:fs")
const j = JSON.parse(fs.readFileSync(process.argv[2], "utf8"))
const c = (j.choices || [])[0] || {}
if (c.finish_reason !== "stop") { console.error("finish_reason=" + c.finish_reason); process.exit(1) }
const text = c.message && c.message.content
if (text !== "mock-orbit reply to: what is in this image") { console.error("image content=" + JSON.stringify(text)); process.exit(1) }
console.log("PASS: image chat -> " + JSON.stringify(text))
NODE

say "check mock request log"
"$NODE" - "$SB/mock-requests.jsonl" "$SSO_UID" <<'NODE'
const fs = require("node:fs")
const rows = fs.readFileSync(process.argv[2], "utf8").trim().split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l))
const uid = process.argv[3]
const seen = (pred) => rows.some(pred)
const okAuth = (r) => r.auth === "ok" && r.id === uid
const required = [
  ["GET /api/orbit/v1/local-agent/models", (r) => r.method === "GET" && r.path === "/api/orbit/v1/local-agent/models"],
  ["POST /api/orbit/v1/chat/new", (r) => r.method === "POST" && r.path === "/api/orbit/v1/chat/new"],
  ["POST /api/orbit/v1/chat/{id}/local-turns", (r) => r.method === "POST" && r.path.startsWith("/api/orbit/v1/chat/") && r.path.endsWith("/local-turns")],
  ["POST /api/orbit/v1/local-agent/messages", (r) => r.method === "POST" && r.path === "/api/orbit/v1/local-agent/messages"],
  ["GET /api/tokenplan/v1/credits/balance", (r) => r.method === "GET" && r.path === "/api/tokenplan/v1/credits/balance"],
]
for (const [name, pred] of required) {
  if (!seen((r) => pred(r) && okAuth(r))) { console.error("missing authorized request: " + name); process.exit(1) }
}
if (!seen((r) => r.note && r.note.includes("stop=tool_use") && r.note.includes("tools=1"))) { console.error("no tool_use inference in mock log"); process.exit(1) }
if (!seen((r) => r.note && r.note.includes("stop=end_turn"))) { console.error("no end_turn inference in mock log"); process.exit(1) }
if (!seen((r) => r.note && r.note.includes("images=1"))) { console.error("no image inference in mock log"); process.exit(1) }
if (rows.some((r) => r.status >= 400)) { console.error("mock answered an error: " + JSON.stringify(rows.filter((r) => r.status >= 400))); process.exit(1) }
console.log("PASS: mock saw " + rows.length + " authorized requests, all expected endpoints, no errors")
NODE

printf '\nALL SMOKE CHECKS PASSED\n'
