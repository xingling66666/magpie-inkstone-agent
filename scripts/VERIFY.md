# Verifying magpie-inkstone-agent in an isolated sandbox

This directory holds a reusable smoke harness for the magpie provider plugin in
`../`. It starts a deterministic local stand-in for the Intern InkStone
(书生·端砚) orbit gateway, installs the plugin into a throwaway `HOME` / XDG
tree, signs in with a synthetic `uaa-token`, and exercises the plugin through
the real `magpie` CLI and a sandbox gateway.

Nothing outside the temp sandbox is written. The real magpie config
(`~/.config/magpie`, `/home/xingling`) and the real gateway ports `3425` /
`3430` are never used.

## Prerequisites

- `magpie` on `PATH` (tested with v0.1.8107)
- `node` >= 18 (tested with v26.15.1), `curl`, `bash`, `mktemp`
- `bun` on `PATH` (recommended). magpie downloads Bun into the sandbox on the
  first plugin host start if it is missing; `scripts/smoke.sh` sets
  `MAGPIE_BUN` to the existing `bun` when it finds one, skipping the download.

## One command

```bash
cd /home/dsh/dsh-workspace/magpie-inkstone-agent
bash scripts/smoke.sh
```

Environment switches:

| Variable | Meaning |
| --- | --- |
| `KEEP_SANDBOX=1` | keep the temp dir and print its path |
| `MAGPIE_BIN=/path/to/magpie` | use another magpie binary |
| `NODE_BIN=/path/to/node` | use another node binary |

Exit code `0` and the final line `ALL SMOKE CHECKS PASSED` mean success.
The script picks free high ports for the mock and the sandbox gateway, cleans
up its child processes, and deletes the temp dir unless `KEEP_SANDBOX=1`.

## Expected output

Abridged from a clean run:

```text
PASS: sandbox /tmp/inkstone-smoke.e4RTy5 (mock 44971, gateway 40293)

== start mock orbit ==
PASS: mock-orbit listening at http://127.0.0.1:44971

== magpie plugin add ==
PASS: plugin added from /home/dsh/dsh-workspace/magpie-inkstone-agent

== magpie plugin --json ==
PASS: loaded provides inkstone-agent

== magpie plugin login (uaa-token from stdin) ==
PASS: signed in to inkstone-agent

== magpie plugin list --json ==
PASS: provider inkstone-agent signedIn=true models=11 method=api

== magpie provider test ==
PASS: provider test hit the mock (mock-alpha)

== magpie quota --json ==
PASS: quota plan=TokenPlan 5h=0.149 / 10000 墨点 7d=0.149 / 50000 墨点

== start sandbox gateway and exercise requests ==
PASS: sandbox gateway up at http://127.0.0.1:40293
PASS: /v1/models lists inkstone-agent/mock-alpha,inkstone-agent/mock-beta
PASS: non-stream chat -> "mock-orbit reply to: smoke non-stream" usage=28
PASS: stream chat -> "mock-orbit reply to: smoke stream" (5 chunks, [DONE])
PASS: tool chat -> get_weather {"city":"mock"} finish_reason=tool_calls
PASS: image chat -> "mock-orbit reply to: what is in this image"

== check mock request log ==
PASS: mock saw 19 authorized requests, all expected endpoints, no errors

ALL SMOKE CHECKS PASSED
```

### Why `plugin list --json` says `models=11`

`magpie plugin list` starts no plugin host of its own; it prints the provider
listing last cached in `plugin-providers.json`. Right after `plugin login`
that cache can still hold the plugin's 11 declared boot models (the catalog
before a live list). Once a host lists the signed-in provider (`provider test`
or the gateway), the live catalog replaces it. That is why `/v1/models` above
shows the two mock models, `inkstone-agent/mock-alpha` and
`inkstone-agent/mock-beta`. The smoke script only requires a non-empty model
list at the `plugin list` step, and checks the exact mock ids at `/v1/models`.

## Manual steps (docs recipe)

```bash
cd /home/dsh/dsh-workspace/magpie-inkstone-agent

sb=$(mktemp -d)
TOKEN=$(node -e 'const b=(o)=>Buffer.from(JSON.stringify(o)).toString("base64url");console.log(b({alg:"HS512",typ:"JWT"})+"."+b({jti:"12345678",username:"smoke",exp:Math.floor(Date.now()/1000)+86400})+".smoke")')

node test/mock-orbit.mjs --port 18080 --token "$TOKEN" --id 12345678 --log "$sb/mock.jsonl" &
MOCK_PID=$!

m() { env HOME=$sb XDG_CONFIG_HOME=$sb/.config XDG_CACHE_HOME=$sb/.cache \
          XDG_DATA_HOME=$sb/.local/share XDG_STATE_HOME=$sb/.local/state \
          MAGPIE_ADDR=127.0.0.1:18499 NO_COLOR=1 magpie "$@"; }
# Optional: export MAGPIE_BUN=$(command -v bun)

export INKSTONE_ORBIT_BASE_URL=http://127.0.0.1:18080/api/orbit/v1
export INKSTONE_TOKENPLAN_BASE_URL=http://127.0.0.1:18080/api/tokenplan/v1
export INKSTONE_CLIENT_VERSION=0.2.13

m plugin add --yes "$PWD" </dev/null
m plugin --json
printf '%s\n' "$TOKEN" | m plugin login inkstone-agent --no-open
m plugin list --json
m provider test inkstone-agent
m quota inkstone-agent --json
m models
```

Expected highlights:

- `plugin --json`: `loaded[0].provides` contains `inkstone-agent`, with the
  files `index.mjs` and `lib/*.mjs`.
- `plugin login inkstone-agent --no-open`: prints
  `Token ✓ signed in to 书生·端砚 Agent 通道 · its models are inkstone-agent/<model>`.
- `plugin list --json`: a `providers[]` row with `id: "inkstone-agent"`,
  `signedIn: true`, `authType: "api"`, `api: "http://127.0.0.1:18080/api/orbit/v1"`,
  and models `mock-alpha` / `mock-beta`.
- `provider test inkstone-agent`: `✓ chat ... ms · mock-alpha`.
- `quota inkstone-agent --json`: plan `TokenPlan`, two concurrent windows
  (`5 小时` `0.149 / 10000 墨点`, `7 天` `0.149 / 50000 墨点`) with `used`,
  `amount`, `limit`, `unit`, `display` and `resetsAt` (no wallet `balance`).
- `models`: lists `inkstone-agent/mock-alpha` and `inkstone-agent/mock-beta`.

For a full gateway request in the same sandbox:

```bash
KEY=$(m gateway-key add smoke 2>/dev/null | grep -o 'sk-magpie-key-[A-Za-z0-9]*' | tail -n1)
m serve >"$sb/serve.log" 2>&1 &
SERVE_PID=$!
m healthcheck --addr 127.0.0.1:18499

curl -s http://127.0.0.1:18499/v1/models -H "Authorization: Bearer $KEY"

curl -s http://127.0.0.1:18499/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"inkstone-agent/mock-alpha","messages":[{"role":"user","content":"hi"}]}'

curl -sN http://127.0.0.1:18499/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"inkstone-agent/mock-alpha","stream":true,"messages":[{"role":"user","content":"hi"}]}'

curl -s http://127.0.0.1:18499/v1/chat/completions \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"inkstone-agent/mock-beta","messages":[{"role":"user","content":"weather?"}],"tools":[{"type":"function","function":{"name":"get_weather","description":"weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}]}'

kill $SERVE_PID $MOCK_PID 2>/dev/null
rm -rf "$sb"
```

Expected: non-stream content `mock-orbit reply to: hi` with
`finish_reason: "stop"` and `usage`; streamed chunks ending in
`finish_reason: "stop"` and `data: [DONE]`; tool call with
`finish_reason: "tool_calls"`, `get_weather`, arguments `{"city":"mock"}`.

## Mock server: `test/mock-orbit.mjs`

CLI:

```bash
node test/mock-orbit.mjs [--port N] [--host 127.0.0.1] [--token TOKEN] [--id SSO_UID] [--log FILE] [--quiet]
```

- Default port `18080`; `--port 0` picks a free port.
- Prints one line `MOCK_ORBIT_URL=http://127.0.0.1:<port>` on stdout.
- `--log FILE` appends one JSON object per request (method, path, auth, id,
  status, note); `--quiet` silences per-request stderr lines.

Programmatic use:

```js
import { startMockOrbit, CATALOG, QUOTA } from "./test/mock-orbit.mjs"

const mock = await startMockOrbit({ port: 0, token: "tok-0123456789abcdef", id: "12345678", quiet: true })
// mock.url, mock.port, mock.token, mock.id
// mock.state.requests (log array), mock.state.chats, mock.state.turns, mock.state.messages
await mock.close()
```

Endpoints (the same paths are accepted at the root, under `/api/orbit/v1`,
and under `/api/tokenplan/v1`):

| Method | Path | Behavior |
| --- | --- | --- |
| GET | `/local-agent/models?supports_output_resource_limits=true` | envelope `{code:0,msg:"success",data:{supports_output_resource_limits:true,protocol_version:"2.0",models:CATALOG}}` |
| POST | `/chat/new` | `{code:0,data:{id}}`, ids start at `1001` |
| POST | `/chat/{id}/local-turns` | validates `protocol_version`, `turn_id` (lowercase UUID), `model`, `thinking_enabled`, `user_prompt`; registers the turn; 404 `404001` if the chat is unknown |
| POST | `/local-agent/messages` | requires `Accept: text/event-stream` (else 406 `SSE_ACCEPT_REQUIRED`); validates the strict orbit schema (422 on the first missing/invalid field); requires a registered chat and turn (404 `404001` / `404002`); unknown model 422; emits SSE |
| GET | `/credits/balance` | `QUOTA`: `5h` limit `10000.000`, used `0.149`, remaining `9999.851`; `7d` limit `50000.000`, used `0.149`, remaining `49999.851`; Beijing wall-clock `next_recover_at` |
| GET | `/__health` | no auth; `{ok:true,service:"mock-orbit",models:[...]}` |

Auth: every route except `/__health` requires
`Authorization: Bearer <token>`. If started with `--id`, the `id` header is
also required and must match (otherwise 401). Without `--id`, the `id` header
is optional.

Deterministic SSE for `POST /local-agent/messages`:

- Text reply: `message_start` → `content_delta` (16-char chunks) → `usage` →
  `message_end` with `stop_reason: "end_turn"`; then `data: [DONE]`.
  Reply text is `mock-orbit reply to: <last user text>`.
- When `body.thinking.enabled` is true, one `thinking_delta` is emitted after
  `message_start`.
- When `body.tools` is non-empty: `message_start` → `tool_use_start` →
  `tool_input_delta` (two parts) → `tool_use_end` → `usage` → `message_end`
  with `stop_reason: "tool_use"`; the first tool is called with the first
  property of its `input_schema` set to `"mock"` (or `{}` if it has none).
- `usage` is deterministic: input from the request size, output from reply
  length.

## What was verified

Standalone mock checks (script under the sandbox, not kept):

- 401 with no auth, wrong token, or wrong `id`; 200 on `/__health` without auth.
- Catalog envelope, `chat/new`, `local-turns`, 406 without SSE Accept, 422 for
  `thinking: false`, 404 for an unregistered turn, full SSE sequence, tool
  events, and quota payload.

End-to-end through real magpie (the clean smoke run above):

- `magpie plugin add` loaded `index.mjs` + `lib/*.mjs` and reported
  `provides: ["inkstone-agent"]`.
- `magpie plugin login` accepted the synthetic JWT (claims `jti=12345678`,
  future `exp`) and the mock accepted the token probe.
- `provider test`, `quota`, `/v1/models`, non-stream chat, streamed chat with
  `[DONE]`, and tool call all passed.
- The mock log showed 19 authorized requests with `id: "12345678"`: catalog
  reads, `/chat/new` once, `/chat/1001/local-turns` + `/local-agent/messages`
  for each request (the plugin's chat pool reuses chat `1001`), and
  `/credits/balance`; no 4xx/5xx.

## Limitations and caveats

- The synthetic `uaa-token` is JWT-shaped but not cryptographically signed. The
  plugin only decodes claims (`jti`, `exp`) and the mock checks the exact token
  string. Browser sign-in, SSO, and token renewal are not exercised; only the
  `api` sign-in method with a pasted token is.
- The mock implements only the orbit endpoints the plugin uses plus
  `/credits/balance`. It does not implement TokenPlan inference endpoints
  (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1/systemone`),
  `/users/free-grant`, `/credits/transactions`, or console user validation.
- No TLS: everything is plain HTTP on loopback.
- `magpie plugin add` may print a harmless `partners: ... 403 Forbidden`
  warning when `usemagpie.ai` is unreachable.
- The first plugin host start downloads Bun into the sandbox unless
  `MAGPIE_BUN` is set. Without a local `bun` and without network access,
  plugin loading fails waiting for the download.
- `magpie plugin list --json` reflects the cached provider listing and may
  show the 11 declared boot models until a host has listed the signed-in
  provider (see above).
- The harness needs `bash`, `curl`, `node` and was tested on Linux only.
- Do not run `smoke.sh` with `HOME` or XDG variables pointing at a real
  magpie config; the script always overrides them to the temp sandbox.

## Live verification (lead, 2026-12-31)

- Installed into the running magpie service (`/root/.config/magpie`) through the web API at `127.0.0.1:3430`; `/api/plugins` lists `/home/dsh/dsh-workspace/magpie-inkstone-agent`, provider `inkstone-agent`.
- Signed in account `559100023` (TokenPlan); live catalog returned 6 models: `sage-s2.1-flash`, `sage-a1.5`, `deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash-1017`, `glm-5.3`, `auto`.
- Image capability from the public model metadata: `images: true` for `sage-s2.1-flash`, `sage-a1.5`, `deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash-1017`, `auto`; `glm-5.3` is `false`.
- Live image request through `http://127.0.0.1:3425/v1/chat/completions` with `inkstone-agent/deepseek-v4.1-flash-1214` and a generated 2×2 red PNG returned HTTP 200, content `"红色"`, `finish_reason: "stop"`.
