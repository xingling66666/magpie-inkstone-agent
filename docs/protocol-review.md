# Protocol & API Review — `magpie-inkstone-agent`

Reviewer: protocol-reviewer · 2026-12-31 17:03 CST (Asia/Shanghai)

**Reviewed snapshot** (lead is still editing; hashes below identify this review):

```
index.mjs               2a2d3c8c81b138f17355f3c98d2de425
lib/catalog.mjs         b7112c4d916aa6778b3cf0fe1d297de4  (includes the 17:00:45 `api: { id: row.id }` fix)
lib/convert.mjs         02fa6ce960a87c7c5c85cd69994607d2
lib/orbit.mjs           211d03073a77e7281802854d425a8437
lib/quota.mjs           645babb024ededb6002d1c3b352c35ef
test/catalog.test.mjs   31aef72437629966aebed1d5a30cc597
test/convert.test.mjs   fd7ffd57f139af9f3fd17c0ca3f39bde
test/mock-orbit.mjs     1319a6076cfdace00c76508d401a8457
test/plugin.test.mjs    86258ebc8c8fc3c9a5c8a5c43aa8da5b
```

Evidence used: `.research/inkstone-buddy.md`, `.research/buddy/{convert,provider,catalog,credentials}.py`, `.research/plugins-doc.txt`, `.research/community/inkstone-index.mjs`, the magpie 0.1.8107 source in `.research/repo` (`internal/plugin/host.js`, `internal/provider/{plugins,plugin_usage,routing,account_window}.go`, `internal/gateway/{chat,gateway,routing,signed_out}.go`), and the local test suite (`node --test test/*.test.mjs`: 21/21 pass, all against `test/mock-orbit.mjs`; no live orbit call was possible here).

---

## 1. Verdict and highest-risk findings

The core protocol conversion is close to the buddy reference and the fixed `api.id` mapping now makes `Auto` send `Auto` while routing on `auto`. The remaining risks are mostly **auth/credential provenance, HTTP-200 envelope errors, sign-in state, stream error timing, and chat-pool keying** — not the field-by-field orbit schema.

| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | **P0** | **Auth path does not match the desktop agent channel.** Only a pasted browser `uaa-token` JWT is accepted (`index.mjs:174-216`, README “登录”); there is no desktop credential import/decryption (`~/Library/Application Support/inkstone-desktop/credentials/credential_<uuid>.bin`, Keychain `书生·端砚 Safe Storage`, PBKDF2-HMAC-SHA1(…, `saltysalt`, 1003, 16) + AES-128-CBC IV `0x20`×16), no `auth.import`, no multi-account desktop scan. Buddy research only proves the **desktop credential JWT** works on `/api/orbit/v1`; the community plugin uses `uaa-token` for `/api/tokenplan/v1`, not orbit. | Verify the browser `uaa-token` against real orbit. Add `auth.import` (scan/decrypt desktop credential files, return one `{type:'success', key, accountId: ssoUid, metadata:{ssoUid, expiresAtMs, username}}` per file) and/or a keyless sign-in method; keep paste as fallback. Support `INKSTONE_USER_DATA_DIR` and `INKSTONE_CREDENTIAL_JSON` for tests. Account identity must be `ssoUid`/`jti` so re-login replaces the same account. |
| 2 | **P0** | **Gateway envelope `code != 0` on HTTP 200 is ignored** in `lib/orbit.mjs` (`fetchCatalog`, `createChat`, `registerTurn`, `fetchQuota`). Probed: `/local-agent/models` 200 `{code:401}` → silently returns declared models, **no sign-in mark**; `/chat/new` 200 `{code:401}` → generic 502 “no valid chat id”; `/credits/balance` 200 `{code:401}` → `{plan:'TokenPlan', windows:[]}`; `/local-turns` 200 `{code:404002}` → treated as success and request proceeds. Buddy `_raise_for_envelope` explicitly warns HTTP 200 can be an error. | Add `assertEnvelope(payload, path)` after every JSON parse: `code` not in `{undefined, 0, '0'}` → `OrbitError(msg, mappedStatus)`; map auth codes 401/403 → auth error/signIn expired, 404/404002 → not found (enables the existing turn-retry), 429 → rate limit, else 502. Apply in all four orbit helpers and in `usage`. |
| 3 | **P0** | **Sign-in state is not reported explicitly.** `errorResponse()` (`index.mjs:95-99`) never sets `X-Magpie-Sign-In`; `usage()` catch (`index.mjs:390-399`) returns `{error, windows:[]}` with no `signIn`. Magpie only marks usage on `signIn:'expired'` or error text matching `sign-in has (expired|lapsed)|sign in again`; orbit's “invalid token” does not match. 401 marks by default, but 403 (token rejected/disabled) and envelope-401 do not. | Set `x-magpie-sign-in: expired` on 401/403 auth errors from orbit (and on first-frame stream errors if peeked); `kept` for a 403 that is model/account-permission only; `usage()` returns `signIn:'expired'` on 401/403, `kept` on disabled, no `signIn` on network errors. `provider.models` already throws `signIn:'expired'` — keep. |
| 4 | **P0** | **Streaming commits HTTP 200 before reading the first orbit event** (`index.mjs:297-352`). If orbit answers 200 SSE with `{"type":"error"}` first (quota/token), the plugin returns 200 with an error frame + `[DONE]`; probed status 200, no sign-in header, so magpie cannot fail over/rest/mark. Non-stream maps every upstream error event to 502 regardless of 401/429. | Peek the first SSE event before returning `Response`: if it is an error, return non-2xx JSON (401/403/429/502) with `X-Magpie-Sign-In` where auth-related; otherwise return a stream that replays the peeked event. Do not append `[DONE]` after an error frame (or verify magpie tolerates it). Non-stream: derive status from event code/message, not always 502. |
| 5 | **P1** | **Chat pool reuses any chat for any model/conversation** (`index.mjs:110-133`, `259`, `282-294`). Pool is per account, LIFO, up to 4 turns; it is not keyed by model or conversation. Buddy only verified “same chat, 3 consecutive turns”; cross-conversation/model reuse is unverified and can mix user-visible desktop sessions/state. | Add a `chat.headers` hook emitting `x-inkstone-session: input.sessionID` (and optionally caller) and key the pool by `(model, sessionId)`; never reuse across models; create fresh when no session; discard chat on abort/error/truncation. Test concurrent requests, model switch, aborted turn, 404 turn retry. |
| 6 | **P1** | **No alias routing in magpie.** Models are keyed by `canonical_id` (`sage-s2.1-flash`, `auto`), so `inkstone-agent/书生-S2.1-Flash` and `inkstone-agent/Auto` are **404 unknown model** even though `api.id` sends the right upstream id. Magpie's `catalogNames`/routing matches model keys only (`apiId` is not routable), and there is no plugin alias field (`status:'deprecated'` entries are filtered out and not routable). | Decide and document: either key by upstream `id` (matches desktop UI; both `Auto` and `书生-S2.1-Flash` distinct) or keep canonical keys and add explicit alias entries (duplicates in picker). Current README is explicit about canonical keys, so at minimum state Chinese ids are not accepted and fix `Auto` display name (`Default` → `Auto (Default)`). |
| 7 | **P1** | **`tool_choice` semantics downgraded/unverified** (`lib/convert.mjs:124-139`). `required` → `{"type":"auto"}` (allows no tool call); `any`/`none` → `{type:'any'|'none'}`; named → `{type:'tool',name}`. Buddy only verified `{"type":"auto"}`. | Test forced/named/none on real orbit. Map `required` to orbit's actual forced type (`any`?) and named to its actual shape; if unsupported, return 400 with `X-Magpie-Shape-Refused: 1` instead of silently downgrading. |
| 8 | **P1** | **`developer` role becomes user text** (`lib/convert.mjs:34`): only `role === 'system'` is extracted; `developer` messages fall through to user. | Treat `developer` as system in both `convertSystem` and `convertMessages`; test. |
| 9 | **P1** | **Parallel/interleaved tool calls and missing ids** (`lib/convert.mjs:217-227`). `tool_use_start` with no id emits `id:''`; `tool_input_delta` for an unknown/empty id maps to index 0; two id-less calls collide. Multiple `role:'tool'` messages become separate user messages (unverified vs one user message with multiple `tool_result` blocks). | Generate stable `call_<n>` ids when absent; map deltas by id with last-opened fallback; test two parallel calls, interleaved deltas, missing ids, `tool_use_end`; test orbit with two tool results and group consecutive tool messages if required. |
| 10 | **P1** | **Images silently dropped; boot/mock advertise image support.** `convert.mjs` drops image blocks; image-only user message becomes `{type:'text',text:''}`. `BOOT_ROWS` (`catalog.mjs:106-114`) sets `supportsAttachments:true` for Agents-A1/A1.5/S2/Deepseek/Qwen3.8, contradicting buddy findings (“12 个模型全是 supports_attachments=false”; orbit content blocks reject images). `test/mock-orbit.mjs` Mock-Beta also has `supports_attachments:true`. | Set all boot rows `supportsAttachments:false`; consider forcing text-only regardless of catalog. Reject image-bearing requests with 400 + `X-Magpie-Shape-Refused: 1` (so groups route to vision models) or at least reject image-only; align mock/tests and README (“supports_attachments true 也只是透传文本” is currently false — images are dropped). |
| 11 | **P1** | **Quota window mapping mixes wallet `balance` with `used`, clamps overspend, ignores envelope errors** (`lib/quota.mjs:21-41`). Probe: 5h overspent (used 12000/10000) → `used:100`, `balance:-2000`; `{code:401}` → `{plan:'TokenPlan',windows:[]}`. Magpie treats `balance` as a prepaid wallet (card shows “left”, routing uses `Left`), and `used` is allowed >100. No `amount`/`limit`/`display`; no `signIn`. | Do not clamp `used`; set `amount` (used credits), `limit` (limit credits), `unit:'墨点'`, `span`, `resetsAt`, optional `display:'used / limit 墨点'`; drop `balance` unless intentionally a wallet (or clamp ≥0 and document). Check envelope `code`; return `signIn:'expired'` on 401/403; consider `available_credits` in display/top-level balance. Add tests for overspend, disabled window, invalid time, envelope error. |
| 12 | **P2** | **No `auth.checkin` / monthly free-grant hook.** Buddy §7: `GET /api/tokenplan/v1/users/free-grant-status`, `POST /users/free-grant` (real claim; idempotent); no daily check-in. Magpie has only `auth.checkin` (action), no read-only status hook. | Optional parity: `checkin(getAuth)`: GET status; `has_received` → `done`; else if claimable POST claim → `claimed`/`ineligible` with reason; never POST during usage polling. Or document that monthly grant is not surfaced. |
| 13 | **P2** | **No `auth.refresh`** (14-day token manual re-login; buddy also manual). | Acceptable and documented. If desktop credential can be re-read, optionally re-read in `auth.refresh`/fetch and save via `client.auth.set`; otherwise keep manual. |
| 14 | **P2** | **`provider.models` and `usage` ignore abort signals** (`index.mjs:229`, `390`); `authorize` probe has no timeout. | Pass `signal` from models hook / usage options to `fetchCatalog`/`fetchQuota`; add `AbortSignal.timeout(15_000)` to the authorize probe. |
| 15 | **P2** | **`request_id` reuses `turn_id`** (`convert.mjs:177`); `protocol_version` hardcoded `'2.0'` instead of catalog's; `user_prompt` stale on tool-result turns. | Use a separate `randomUUID()` for `request_id`; pass catalog `protocol_version` if present; optionally fall back to last tool-result text for `user_prompt`. |
| 16 | **P2** | **Docs/tests drift:** README references `./scripts/smoke.sh` and `scripts/VERIFY.md` which do not exist; README names community package `@magpie-community/opencode-inkstone-auth` while research example uses provider id `intern-inkstone`; mock does not enforce envelope errors, tool_result shape, or real image capabilities. | Add the missing smoke script or remove references; correct package/id text; extend mock for envelope `code`, tool_result `content` string/`is_error`, `system` strings, and real `supports_attachments:false`; add live-orbit verification notes. |

---

## 2. Orbit protocol — exact requests, headers, responses

Base URLs (do not mix; buddy §2):

- Orbit (models, chat, turns, inference): `https://discovery.intern-ai.org.cn/api/orbit/v1`
- TokenPlan (balance, free grant, transactions): `https://discovery.intern-ai.org.cn/api/tokenplan/v1`
- SSO: `https://sso.openxlab.org.cn`

### 2.1 Common headers

| Header | Value | Notes |
|---|---|---|
| `Authorization` | `Bearer <token>` | Desktop credential JWT (14 days, `iss=OpenXLab`, `jti=ssoUid`) — verify browser `uaa-token` is equivalent before relying on it. |
| `id` | `<ssoUid>` (string of digits) | **Non-standard and easy to miss**; buddy sends it on every orbit/billing call; lead's mock enforces it when configured. Omit only if truly unknown. |
| `Accept` | `application/json` for `/chat/new`, `/local-turns`, `/local-agent/models`, `/credits/balance`; **`text/event-stream` only** for `/local-agent/messages` | JSON `Accept` on messages → `406 SSE_ACCEPT_REQUIRED`. |
| `Content-Type` | `application/json` on JSON POSTs (including messages) | |

Do **not** forward magpie's `x-magpie-caller-*`, `x-magpie-*`, `x-forwarded-*`, cookies, or client `Authorization` to orbit; build fresh headers from the account token. Current `fetchOrbit` does this correctly (ignores `init.headers`), which is good.

### 2.2 Endpoint table

| Step | Request | Body / query | Response |
|---|---|---|---|
| Catalog | `GET {orbit}/local-agent/models?supports_output_resource_limits=true` | — | Envelope `{code:0,msg,trace_id,data:{supports_output_resource_limits,protocol_version,models:[…]}}`; **not** OpenAI `{data:[…]}`. |
| New chat | `POST {orbit}/chat/new` | `{"scenario":2,"type":0,"provider":0,"agent":"local_agent"}` (buddy-verified payload; include as-is) | `{code:0,data:{id:<positive integer>}}` |
| Register turn | `POST {orbit}/chat/{id}/local-turns` | `{"protocol_version":"2.0","turn_id":"<lowercase uuid4>","execution_mode":"instant","model":"<catalog id or canonical_id>","thinking_enabled":<bool>,"user_prompt":"<last user text or ' '>"}` | `{code:0,data:{…}}`; `404002 turn not found` if not registered |
| Inference | `POST {orbit}/local-agent/messages` | Strict schema below; `Accept: text/event-stream` | `200` SSE `data: {json}` lines; errors as HTTP 4xx/5xx or SSE `{"type":"error",…}` |
| Balance | `GET {tokenplan}/credits/balance` | — | `{code:0,data:{available_credits:"string",usage_windows:{"5h":{enabled,limit_credits,used_credits,remaining_credits,next_recover_at},"7d":{…}},calculated_at:"YYYY-MM-DD HH:MM:SS"}}` |
| Free grant status | `GET {tokenplan}/users/free-grant-status` | — | `{has_received, pkg_id, received_at}` (read-only) |
| Free grant claim | `POST {tokenplan}/users/free-grant` | — | Same shape; **real claim action**, do not poll |

### 2.3 `/local-agent/messages` strict body (every field required; 422 reports only the first missing; wrong shape → `invalid JSON request`)

```json
{
  "protocol_version": "2.0",
  "chat_id": 2754185,
  "turn_id": "<lowercase canonical uuid4>",
  "request_id": "<uuid4, preferably distinct from turn_id>",
  "inference_kind": "turn",
  "model": "书生-S2.1-Flash",
  "thinking": { "enabled": false },
  "system": ["你是一个助手"],
  "tools": [],
  "tool_choice": { "type": "auto" },
  "metadata": { "locale": "zh", "client_version": "0.2.13" },
  "messages": [
    { "role": "user", "content": [ { "type": "text", "text": "hi" } ] }
  ]
}
```

Non-negotiable shapes from buddy §5: `thinking` is an object (`{enabled:bool}`), `system` is a **string array**, `tool_choice` is an object, `metadata.locale` is `zh` or `en` (never `zh-CN`), `messages[].content` is a **block array**, `tool_result.content` is a **string** and `is_error` is a boolean, `turn_id` is lowercase canonical UUID, `tools`/`tool_choice`/`system` must be present even when empty, `metadata.client_version` is required. Current `buildInferenceBody` satisfies all of these (tested against `test/mock-orbit.mjs`).

### 2.4 SSE events from orbit (one JSON per `data:` line; no `event:` names)

```
{"type":"message_start","response_id":"resp_...","model":"..."}
{"type":"thinking_delta","text":"..."}
{"type":"content_delta","text":"..."}
{"type":"tool_use_start","id":"call_...","name":"get_weather"}
{"type":"tool_input_delta","id":"call_...","partial_json":"{\"city\":"}
{"type":"tool_use_end","id":"call_..."}
{"type":"usage","usage":{"input_tokens":161,"output_tokens":50}}
{"type":"message_end","stop_reason":"end_turn"|"tool_use"|"max_tokens"}
{"type":"error","message":"...","code":...}   # may arrive before/after content; not in buddy's happy path
```

`answer_transport` (`tool_arguments` / `native_terminal_content` / `strict_eof`) is normalized upstream to `content_delta`; ignore it for forwarding. `[DONE]` is not in the observed orbit stream; the plugin should emit OpenAI `data: [DONE]` itself.

---

## 3. OpenAI Chat Completions ↔ orbit mapping checklist

### 3.1 Request direction

- **System**: collect all `role:'system'` (and **`developer`**, currently missed) messages → `system: string[]`. Also handle top-level `body.system` (Anthropic/Responses conversion). Never send system as message blocks.
- **Messages**: role `user` → `{role:'user',content:[{type:'text',text}]}`; `assistant` → text block (if non-empty) + `tool_use` blocks from `tool_calls` (parse `function.arguments` JSON; invalid/non-object → `{}` — log it); `tool` → `{role:'user',content:[{type:'tool_result',tool_use_id,tool_call_id,is_error:boolean,content:string}]}`.
- **Tool results**: content string or block array → string; `is_error` boolean (OpenAI has no `is_error`; false unless mapped). Multiple `role:'tool'` messages: verify orbit accepts separate user messages or requires one user message with multiple `tool_result` blocks (unverified; buddy emits separate).
- **Tools**: OpenAI `{type:'function',function:{name,description,parameters}}` → `{name,description,input_schema}`; strip `required: []` (orbit rejects empty array). Only strip at schema positions, not an object property literally named `required` (minor).
- **Tool choice**: `auto` → `{type:'auto'}`; `required` → orbit's forced shape (currently downgraded to auto — fix); `none` → `{type:'none'}` (verify); named `{type:'function',function:{name}}` → orbit's named shape (currently `{type:'tool',name}` — verify); string forms likewise.
- **Thinking**: `reasoning_effort` non-`none`/`off`, `reasoning` string/object effort, `thinking:{enabled:true}`, `thinking:true`, `enable_thinking:true` → `thinking:{enabled:true}`; otherwise false. Note magpie sends `reasoning_effort` for Chat plugins when the client/agent asks for a level (chat.go:1056-1067); orbit only has a boolean, so all levels are equivalent.
- **Images**: orbit content blocks do not support images; all current models `supports_attachments=false`. Do not silently drop image blocks (agent thinks the model saw them); return 400 + `X-Magpie-Shape-Refused: 1` (or at minimum reject image-only messages) and declare text-only capabilities.
- **Empty/missing content**: assistant with no text/tool_calls → currently `{type:'text',text:''}`; user with no text (image-only) → empty text. Verify orbit accepts empty text blocks; preferably reject empty user messages.
- **Unsupported OpenAI params**: `temperature`, `top_p`, `max_tokens`/`max_completion_tokens`, `stop`, `n`, `response_format`, `stream_options`, `parallel_tool_calls`, `service_tier`, `user`, `prompt_cache_key`, `logprobs` — orbit strict schema does not accept them; drop them (current behavior) and document that `max_tokens`/`response_format` are not honored. If `response_format` is required by an agent, return 400 rather than silently ignoring.
- **Model**: magpie sends `body.model = api.id` (the client-facing orbit id, e.g. `Auto` or `书生-S2.1-Flash`), not the route key; current `api: {id: row.id}` fix is correct. Still strip an accidental `inkstone-agent/` prefix defensively (current does).
- **`request_id`**: generate independent uuid4 (currently equals `turn_id`).

### 3.2 Response direction (SSE → OpenAI chunks)

- `message_start` → first chunk with `delta:{role:'assistant'}`; set `id=response_id`, `model=event.model` (or requested model).
- `thinking_delta` → `delta.reasoning_content` (magpie gateway recognizes `reasoning_content`, then `reasoning`, then `reasoning_text` — chat.go:2058-2060, chat_delta.go:131).
- `content_delta` → `delta.content`.
- `tool_use_start` → `delta.tool_calls[{index,id,type:'function',function:{name,arguments:''}}]`; increment index; map id→index. Generate a non-empty id if orbit omits it; map `tool_input_delta` by id (fallback last index, not always 0).
- `tool_input_delta` → `delta.tool_calls[{index,function:{arguments:partial_json}}]` (accumulate for non-stream).
- `tool_use_end` → ignored (ok).
- `usage` → stash; attach to final chunk as `{prompt_tokens,completion_tokens,total_tokens}`. Do not stop reading at `message_end` before a possible trailing `usage`; ideally buffer `message_end` until stream end/usage or handle usage in `message_end`. Also accept usage inline on `message_end`.
- `message_end` → final chunk with `finish_reason`: `end_turn`/`stop`→`stop`, `tool_use`→`tool_calls`, `max_tokens`/`max_output_tokens`→`length`, `content_filter`→`content_filter`; unknown→`stop`. If tool calls were emitted but `stop_reason` is `end_turn`/empty, prefer `tool_calls` (test).
- **Errors**: mid-stream orbit `error` → OpenAI SSE `data: {"error":{"message":…,"type":…}}\n\n`; magpie's chat decoder recognizes `chunk.error` and emits KError (chat.go:2079-2100, 2524-2530). Do **not** turn an error into content like buddy's `translate_event` does (`\n[error] …` + finish stop) — the current plugin correctly uses an error frame. Do not append `[DONE]` after an error frame (or verify magpie's behavior).
- **Truncation**: if the SSE stream ends without `message_end` and without error, do not report `ok=true`/normal `[DONE]`; emit an error frame (or at least do not reuse the chat). Current code sets `ok=true` and emits `[DONE]` with no finish_reason.
- **Non-stream**: internally consume SSE and aggregate into `chat.completion` with `choices[0].message` (`role`, `content`, optional `reasoning_content`, optional `tool_calls`), `finish_reason`, `usage`; return `content-type: application/json`. On upstream error event, return a non-2xx JSON error (map 401/403/429/502), not a 200 with an `[error]` string. Current aggregation is good except status mapping/truncation.
- **SSE headers**: `content-type: text/event-stream; charset=utf-8`, `cache-control: no-cache`, `x-accel-buffering: no`; no `content-length` when streaming/rewriting. Current streaming response does this.
- **Empty reply**: magpie treats a stream that only reasoned and then stopped as an empty reply and may fail over/retry (gateway `plugin_empty_end_test.go`); test thinking-only responses and decide whether to emit content/finish normally.

---

## 4. Magpie provider plugin hook contract (what a correct implementation must do)

Validated against magpie 0.1.8107 source in `.research/repo`:

### 4.1 Entry and provider id

- Package entry: `exports['./server']` → `main` → `exports['.']`; only exported **functions** are called as plugins; put test helpers on `_internal` (current entry exports one function `InkstoneAgentPlugin` plus strings/`_internal` — correct).
- Provider id: `auth.provider`; must not collide with a built-in/preset or community plugin. `inkstone-agent` is safe. Do **not** reuse `intern-inkstone` (community `@magpie-community/opencode-inkstone-auth` owns it).
- `config(cfg)`: use `??=` so user config in `plugins.json` is not overwritten; declare `name`, `npm: '@ai-sdk/openai-compatible'`, `api`, `models` (current does; `p.models = {...declareModels(), ...(p.models ?? {})}` preserves user models).

### 4.2 `provider.models(provider, {auth, signal, refresh?, local?})`

- Called once **per account**; each account serves only the list returned for it. Return a map keyed by route model id; magpie overwrites `model.id` with the map key; `model.api.id` is what the upstream request body receives (`apiId: m.api?.id ?? m.id`; Go `modelAPIID`). The current `api: {id: row.id}` is exactly what makes `Auto` work.
- `provider.models` fallback rules: returning `provider.models` unchanged after a failed fetch is treated as fallback only if the host saw the fetch tried and fail; safer to return a list carrying `Symbol.for('magpie.fellBack') = true` and `Symbol.for('magpie.fellBackWhy')` (current does for network errors). Throwing also keeps the prior list; throwing `Object.assign(new Error(...), {signIn:'expired'})` marks the account and rate-limits re-listing (current does for 401/403). Do **not** return `{}` on failure (empty list for that account); do not return an empty list after a successful-but-empty fetch without fellBack.
- No alias support: `catalogNames` includes only model ids (keys), not `api.id`, and `status:'deprecated'` entries are filtered out before Go sees them. Plan model keys accordingly.
- Use `signal` to stop catalog fetch when magpie's list deadline/caller aborts (currently ignored).

### 4.3 `auth.methods` and accounts

- Method types: `api` (with optional prompts + `authorize`), `oauth` (`authorize`→`url`/`instructions`/`callback`), plus `auth.import(texts, {signal})` for file import and `auth.importFrom(s)` description. An `api` method with a `password` prompt + `authorize` sets `keyAsked` (magpie asks no duplicate key field) — current method does this correctly.
- `authorize(inputs)` returns `{type:'success', key?, access?, refresh?, expires?, accountId?, username?, metadata?}` or `{type:'failed', error?}`. `api` success with `key` saves `{type:'api', key, metadata:{...select answers, ...result.metadata}}`; `oauth` success with `refresh` saves `{type:'oauth', refresh, access, expires, ...}` (an `access` with no `refresh` is kept with empty refresh).
- Account identity: `accountId`, else `metadata.email`, else `email`; same `accountId` (and matching `uid` if both have one) replaces the account. Use `ssoUid`/`jti` as `accountId` so re-login updates rather than duplicates; if JWT has no stable id, fall back to username before token hash (current hash fallback creates a new account on token refresh).
- Multi-account: each `authorize`/`import` success becomes an account (`id#xxxxxx`); loader/models/usage run in that account's scope. Keep per-account state keyed by auth/token, not module-global (current pool/catalog are per loader/token — good).
- `auth.import`: scan/decrypt desktop credentials and return one success per file (see P0 #1). Runs through the provider proxy; `importFrom` is the file-picker sentence.

### 4.4 `auth.loader(getAuth)` and fetch

- `loader(getAuth, provider)` runs once per account and again after sign-in changes. Return `{baseURL, apiKey, headers, fetch}`. Base precedence: loader `baseURL` > model `api.url` > provider `api`; `apiKey` is sent by the AI SDK package (`Authorization: Bearer` for openai-compatible); loader `headers` added; then gateway headers; then `chat.headers`.
- The gateway calls `fetch(url, {method, headers: Headers, body: string|bytes, signal})`; `url` = base + `/chat/completions`; `body.model` = model `api.id`; `body.stream` = what the agent asked; `body.stream_options = {include_usage:true}` is added for streaming; `init.signal` aborts when the agent gives up. `init.headers` includes `x-magpie-caller-*` etc. — do not forward them to the vendor (current `fetchOrbit` builds fresh orbit headers; good).
- Return a `Response`; status/headers/body go back streamed. If you rewrite a streaming body, drop `content-length`/`content-encoding`. Current streaming response is a fresh `Response` with no content-length — good.
- 401/sign-in: a bare 401 marks the account (unless the body says only that the model isn't served, or `staleAccess` says the OAuth access was merely stale); `X-Magpie-Sign-In` values: `expired` (refused, any status incl. 403/502), `kept` (leave as is), `renewed` (clear mark); header is stripped before the agent. Thrown errors with `signIn:'expired'` have the same effect. Current plugin does not set the header — fix for 403/envelope-auth and first-frame stream errors.
- `X-Magpie-Shape-Refused: 1` on a 400 tells routing groups to try the next member instead of resting the account (useful for images/unsupported shapes). `X-Magpie-Sent-Model` reports a wire model id magpie can't infer.
- Abort: pass `init.signal` to `/chat/new`, `/local-turns`, `/local-agent/messages`, and cancel the orbit body on stream cancel. Current does; ensure catalog/usage probes also honor signals.

### 4.5 `auth.usage(getAuth, provider, options?)`

- Returns `{plan, user, until, renew, balance, error, windows, resets, signIn, actions}`; every field optional. Window: `{name, used (percent; may exceed 100), resetsAt (ISO/epoch), span (seconds), startsAt, display, amount, limit, unit, model(s)/notModels, aside, free, balance (wallet only), balanceText, marker, runsOutAt, runsOut, outlasts, credits}`.
- Times: ISO strings or epoch seconds/ms; parse Beijing wall-clock as `+08:00` (current `beijingTimeToIso` is correct); invalid time → omit (never fall back to now).
- Both 5h and 7d are concurrent constraints: send both as normal windows (no `aside`), so `Allowance.For` uses max used and `Full` treats either window full as used up. Do not set `sum_items`/add them.
- `balance` is for a prepaid wallet with no total: magpie shows “left” and routing uses `Left`; mixing it with `used`/`limit` on allowance windows changes card/routing semantics. Prefer `used`+`amount`+`limit`+`unit`+`display`; keep `balance` only if intentionally wallet-like (and clamp ≥0).
- On error: return `{error, windows:[]}`; without `signIn`, only error text matching `sign-in has (expired|lapsed)|sign in again` marks the account. Return `signIn:'expired'` for 401/403 auth failures, `kept` for account-disabled/model-only, none for transient network errors. Current does not.

### 4.6 `auth.checkin` / `auth.action` / `auth.refresh` / `chat.headers`

- `auth.checkin(getAuth, provider)` → `{outcome: claimed|done|ineligible|inactive|captcha|action_required|failed, credit?, streak?, message?}`; runs once per Beijing day while user has check-in on; never solve captcha; `action_required` only when `magpie.checkinActionRequired`; no read-only status hook (use `usage` or outcome message for status). Current has no checkin — see P2 #12.
- `auth.action(getAuth, provider, {id, signal})` → `{message?, messages?, url?}`; only for user-clicked card buttons; current none (fine).
- `auth.refresh(auth, provider)` → fields to merge (`access`, `refresh`, `expires`, …) or nothing; OAuth accounts only; `signIn:'expired'` marks. Current none (manual re-login; acceptable).
- `chat.headers(input, output)`: `input.sessionID` is magpie's stable conversation id; `input.model` is the model; `input.caller`; add headers to `output.headers` (they reach `init.headers`). Use this for `(model, conversation)` chat affinity.

### 4.7 SSE/gateway behavior to know

- Magpie adds `stream_options:{include_usage:true}` to Chat requests and parses usage from chunks (chat.go:1025, 1625-1760). It recognizes `reasoning_content`/`reasoning`/`reasoning_text`; it handles mid-stream `{"error":{...}}`; a 200 stream whose first frame is an error is not a failover; an empty/reasoning-only reply can trigger empty-reply retry/failover. `content-type` should be `text/event-stream` for streams and `application/json` for non-stream.
- Streaming `[DONE]`: magpie reads SSE lines and passes through; `[DONE]` is expected by OpenAI clients. No `content-length`; keepalive comments are allowed.

---

## 5. Edge cases and failure modes to test

Mark each on mock **and** a real orbit call where feasible:

**Auth / sign-in**
- [ ] No token / bad token / expired JWT → authorize fails with actionable error; no account saved.
- [ ] Token valid on `/local-agent/models` but 401 on `/chat/new`/`local-turns`/`messages`; 401/403 on `/credits/balance`; HTTP 200 envelope `{code:401}` / `{code:403}` on each endpoint (currently silent — see P0 #2).
- [ ] 403 disabled account vs 403 model-only; `X-Magpie-Sign-In: expired` vs `kept`; account marked in `magpie plugin --json`/Providers; re-login clears.
- [ ] Multiple accounts (two desktop credentials / two pasted tokens): per-account pool, catalog cache, usage; same `accountId` re-login replaces; different `accountId` adds.
- [ ] Browser `uaa-token` vs desktop credential JWT against real orbit; token `jti`/ssoUid present vs absent (`id` header missing); missing Keychain entry; wrong safeStorage password; `v10` format change; non-macOS platform error.

**Orbit protocol**
- [ ] `/chat/new` invalid/zero/non-integer id; envelope `code != 0`; missing `data`.
- [ ] `/local-turns` 404/`404002 turn not found` (HTTP 404 and HTTP 200 envelope), chat deleted, stale pool entry; verify fresh-chat retry.
- [ ] `/local-agent/messages` 406 with JSON Accept, 422 for each missing/wrong-shape field (`thinking` bool, `system` block array, `tool_choice` string, `locale:'zh-CN'`, `turn_id:'t1'`, `tool_result.content` array, missing `client_version`), `Accept: text/event-stream`; `metadata.locale` zh/en.
- [ ] SSE: `message_start` missing; `usage` before/after `message_end`; `message_end` missing/truncated; error before first event / after content; malformed JSON frame; `[DONE]` early; `stop_reason` variants (`end_turn`, `tool_use`, `max_tokens`, unknown, missing); only-thinking reply.
- [ ] Tool calls: single; two parallel; interleaved `tool_input_delta`; missing/duplicate tool id; `tool_input_delta` for unknown id; `tool_use_start` without id; `tool_use_end`; invalid JSON arguments; `tool_choice` auto/required/named/none/any; tool result single/multiple/out-of-order/`is_error`; assistant text+tool_calls.
- [ ] Messages: multiple system messages; `developer` role; top-level `system`; empty messages/content; image-only; image+text; very long system; assistant `content:null`; unknown role.
- [ ] Unsupported params (`temperature`, `max_tokens`, `response_format`, `stream_options`, `parallel_tool_calls`, `stop`, `n`) do not cause 422; document ignored ones.
- [ ] Model: `Auto`, `书生-S2.1-Flash`, every catalog id/canonical; missing `canonical_id`; duplicate `canonical_id`; missing `id`; duplicate keys; model key not routable (Chinese id when key is canonical); model `apiId` vs key; provider-prefixed model; unknown model; empty model.
- [ ] `protocol_version`/`client_version` drift; catalog `data.models` missing/empty; `supports_output_resource_limits` false.

**Quota / check-in**
- [ ] Balance: normal, overspent (>100%), disabled 5h/7d, missing windows, negative/zero remaining, invalid/absent `next_recover_at` (omit reset, never now), `available_credits` string, envelope `code != 0`, HTTP 401/403, network timeout.
- [ ] Usage card shows both windows; routing marks account used-up when either window is full; no `sum_items`; `magpie quota`/`/v1/magpie/quotas` output.
- [ ] If check-in added: GET status vs POST claim only in checkin; `has_received` true → done; false+claimable → claimed; false+not claimable → ineligible/inactive; never POST during usage polling; `magpie.checkinActionRequired`.

**Magpie/gateway**
- [ ] `magpie plugin add`, `magpie plugin --json` (no load errors), `magpie plugin login`, `magpie provider test`, `magpie models inkstone-agent`, `magpie quota`, `magpie plugin logout`.
- [ ] Streaming via `/v1/chat/completions`, `/v1/messages` (Anthropic), `/v1/responses`; non-streaming via each; `stream:false`; `stream_options`; usage/token counts in `usage.jsonl`/quotas.
- [ ] Failover: two accounts; one 401/403/429/5xx; one first-frame error; routing group with another provider; `X-Magpie-Sign-In` marking; account rests/recovers.
- [ ] Abort: client cancels before headers, mid-stream, during non-stream aggregation; server-side abort; no leaked fetch/reader; chat not reused after abort.
- [ ] Chat pool: 4 turns same chat; 5th turn new chat; concurrent requests (no shared in-flight chat); different models (should not share); different conversations/sessionIDs; chat deleted upstream; `chat.headers` session affinity if added.
- [ ] Proxy: user proxy set for provider; global proxy; direct; loopback; `fetch` in authorize/models/usage goes through proxy; `magpie.proxy` not needed for global fetch.
- [ ] Provider id collision with community `intern-inkstone`; both installed; model names; plugin switching; package icon/name/summary; npm search keywords (currently no `opencode` keyword; `magpie` keyword present).
- [ ] Non-macOS / no Keychain / no `security` binary; missing desktop credentials dir; unreadable/oversized credential files; env overrides (`INKSTONE_USER_DATA_DIR`, `INKSTONE_CREDENTIAL_JSON`, `INKSTONE_ORBIT_BASE_URL`, `INKSTONE_TOKENPLAN_BASE_URL`, `INKSTONE_CLIENT_VERSION`).

---

## 6. Buddy-proxy findings vs magpie plugin expectations — discrepancies that can break the port

| Buddy proxy / research | Magpie plugin reality | Consequence / action |
|---|---|---|
| Credential is Electron safeStorage `credential_*.bin`; Keychain password; desktop app only for login (buddy §3, credentials.py). | Plugin accepts only pasted browser `uaa-token`; no safeStorage/import. | P0 #1: verify token provenance; add desktop import/decrypt + `auth.import`; keep paste fallback. |
| `/v1/models` exposes `aliases` (canonical_id) and `accepts_model` matches id/canonical/display. | Magpie has no model aliases for plugin models; routing matches model key only; `api.id` is sent upstream but not routable. | P1 #6: canonical-key model list means Chinese ids 404; choose key strategy or add explicit duplicate entries; document. |
| HTTP 200 can still be an error envelope (`code != 0`); `_raise_for_envelope` checks. | `orbit.mjs` only checks `res.ok`. | P0 #2: silent fallback/empty usage/generic 502; add envelope check + code mapping. |
| `translate_event` turns orbit `error` into content `\n[error] …` + finish stop. | Magpie gateway expects SSE `{"error":{message,type,code}}`; it emits KError. | Current plugin correctly emits error frames (better than buddy); keep, and don't add `[DONE]` after error; also handle first-frame error before 200. |
| Non-stream aggregation in buddy; 406 on JSON Accept. | Magpie passes `stream` from agent and expects JSON `chat.completion` when non-stream; gateway adds `stream_options.include_usage` when streaming. | Current aggregation/headers good; ensure usage included even without `stream_options`; map error status; no 200+`[error]`. |
| Chat pool: same chat up to 4 turns, verified consecutive turns only. | Magpie has stable conversation `input.sessionID` via `chat.headers`; no chat affinity by default. | P1 #5: pool currently ignores model/session; add `chat.headers` + `(model,session)` keying; discard on abort/error. |
| Quota card: `sum_items` must not be set; 5h/7d concurrent; reset times are `next_recover_at` (+08:00), not expiry. | Magpie windows: `used` >100 allowed; `balance` = wallet (routing/card); `aside` excluded; no `sum_items` concept. | P1 #11: don't clamp used; avoid `balance` on allowance windows; add amount/limit/display; check envelope; `signIn`. |
| Check-in shape: `supports_checkin`, `checkin_status` (GET free-grant-status), claim action. | Magpie has only `auth.checkin` action hook (no read-only status); runs once/Beijing day; outcome enum; `action_required` gated. | P2 #12: optional checkin hook; never POST on usage poll; or document omission. |
| Images dropped because orbit blocks reject images and all models `supports_attachments=false`. | Boot rows and mock set `supports_attachments:true` for several models; plugin silently drops images. | P1 #10: set all boot/mock false; reject image requests with shape-refused; fix README. |
| `tool_choice` only `{"type":"auto"}` verified; buddy maps `required`→auto, named→`{type:'tool',name}`. | Magpie/agents (Claude Code/Codex) may send `required`/named/none; orbit shape unverified. | P1 #7: test real orbit; map forced/named correctly or 400+shape-refused. |
| `system` is string array; `thinking` object; `tool_result.content` string; `metadata.locale` zh/en. | Same strict schema; current conversion matches. | Keep; add tests for `developer`, empty blocks, multiple tool results. |
| Login expiry 14 days; buddy has no auto login. | Plugin has no `auth.refresh`; manual re-login. | Acceptable; document; if desktop file re-read, optional refresh. |
| Provider naming: buddy `inkstone`; community plugin `intern-inkstone` (TokenPlan API key + uaa-token). | Plugin id `inkstone-agent`; README says community `@magpie-community/opencode-inkstone-auth` and `discovery-api.intern-ai.org.cn/v1` (not verified in research). | Safe id; fix README naming/endpoint; ensure docs distinguish desktop agent channel vs TokenPlan API. |
| Buddy login guide: run `buddy login inkstone` / desktop client. | README instructs browser Local Storage `uaa-token`. | P0 #1: verify against real orbit; provide desktop import; clarify. |

---

## 7. Live verification still required (cannot be proven by mock tests)

1. **Token provenance**: browser `uaa-token` vs desktop safeStorage JWT on `/api/orbit/v1` (models, chat/new, local-turns, messages) and `/api/tokenplan/v1/credits/balance`; whether `id` header is mandatory; whether token from desktop app can be obtained via `auth.import`.
2. **`Auto` and all 12 catalog models**: `/v1/models` shows `inkstone-agent/auto` + canonical keys; `provider test` sends `Auto`/`书生-S2.1-Flash`; upstream accepts both id and canonical for `model` in `/local-turns` and `/messages` (buddy verified both 200, but test through plugin).
3. **Forced/named/none tool_choice** shapes accepted by orbit; **parallel tool calls** and **multiple tool_result** message grouping; whether orbit accepts two `tool_use` blocks in one assistant message and two `tool_result` messages.
4. **Error ordering**: does orbit ever emit `{"type":"error"}` before `message_start`, after content, or HTTP 200 with `code != 0`? Capture real responses; confirm status/headers/sign-in mapping.
5. **Usage event order** and `message_end` shape for all models; whether `stop_reason` can be `end_turn` with tool calls; whether `usage` can follow `message_end`.
6. **Chat reuse across models/conversations** on the real desktop app: inspect the user-visible session list and whether orbit rejects model switches; decide pool keying.
7. **Image behavior**: confirm orbit 422 on image content blocks (buddy says yes) and whether magpie/gateway sends images despite `modalities`; verify 400 + `X-Magpie-Shape-Refused` behavior in a group.
8. **Quota windows** with real 5h/7d data: card display, routing used-up when either window full, overspend >100%, reset time parsing (+08:00), monthly free grant status.
9. **Magpie integration**: real `magpie` sandbox with mock (already done) and with real token: `magpie plugin add`, `magpie plugin --json`, `magpie plugin login`, `magpie provider test`, streaming/non-stream through `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, abort, two accounts, failover, proxy.
10. **macOS safeStorage**: Keychain access from magpie's Bun host (if desktop import added); `security` CLI path; non-macOS error; `v10` decryption and expired credential handling.

---

## 8. What is already correct (keep)

- Strict orbit inference body: all required fields, `thinking` object, `system` strings, `tool_choice` object, `metadata.locale` zh, `tools` array, block-array messages, `tool_result` string + `is_error`, lowercase UUID `turn_id`, numeric `chat_id`.
- Headers: `Accept: text/event-stream` only on `/messages`; `Accept: application/json` elsewhere; `Authorization` + `id` (ssoUid); `Content-Type`; no forwarding of magpie caller headers.
- Base URL split: orbit `/api/orbit/v1` vs tokenplan `/api/tokenplan/v1`; query `supports_output_resource_limits=true`; catalog envelope parsing; Auto/canonical dedupe; `api: {id: row.id}` fix; missing canonical handled; duplicate canonical gets distinct key.
- SSE translation: role chunk, `reasoning_content`, content, tool call start/args, usage, finish_reason mapping, non-stream aggregation, `[DONE]`, SSE headers, `content-type` check, abort via signal, upstream error frame (not content), `[DONE]` after error needs decision.
- Magpie hooks: `config` with `??=`, `provider.models` per-account catalog with `fellBack`/`fellBackWhy` and `signIn:'expired'`, `auth.methods` api+prompt+authorize with probe, `loader` per-account pool/token capture, `usage` shape, provider id unique, entry exports clean, tests 21/21.
- Quota: Beijing time parsed as `+08:00` with invalid time omitted; both windows normal (no aside); span values; string credits parsed.

---

*End of review. Snapshot hashes at top; re-check diffs if the lead edits files after 17:03 CST.*

---

## Addendum (2026-12-31 17:35 CST): image support and fixes after this review

- **Image support corrected.** The review snapshot said orbit content blocks reject images (from buddy-proxy 0.2.13 research). Inspecting the InkStone **0.3.5** desktop app (`app.asar` → `out/main/index-*.js`) shows `/local-agent/messages` receives Anthropic-style image blocks directly: `{type:"image", source:{type:"base64", media_type:"image/png"|"image/jpeg"|"image/webp"|"image/gif", data:"..."}}`, and the catalog carries `supports_attachments`. The plugin now converts OpenAI `image_url`, Responses `input_image`, and Anthropic `image` blocks to that shape; remote http(s) URLs are downloaded and inlined; limits are 100 images / 10 MB each / 40 MB total; unsupported media types return 400 + `X-Magpie-Shape-Refused: 1`. Boot rows and `modelObject()` again advertise image input for models whose catalog says `supports_attachments: true`.
- **Fixed from the review:** HTTP-200 `{code != 0}` envelope checks in all orbit helpers; `X-Magpie-Sign-In: expired`/`kept` on auth/permission errors and `signIn` in `usage`; first-SSE-frame error returns non-2xx (no 200 error stream), mid-stream errors emit an error frame without `[DONE]`, truncated streams error; `chat.headers` + pool keyed by `(model, sessionID)`, fresh chat when no session; `developer` treated as system; `tool_choice` required/any → `any`, none → `none`, named → `tool`; missing tool ids generated, deltas map by id/last-opened; quota `used` unclamped with `amount`/`limit`/`unit`/`display` and no wallet `balance`; `auth.import` for token/credential text; monthly free-grant `checkin`; independent `request_id`; abort signals on models/usage/authorize probe; `Auto` display name `Auto (Default)`.
- **Still open:** macOS desktop safeStorage `credential_*.bin` is not decrypted (browser `uaa-token` or imported plaintext credential JSON is used); forced/named `tool_choice`, multi-`tool_result` grouping, and real chat reuse still need verification with a real account. **Live image call is now verified:** `deepseek-v4.1-flash-1214` answered “红色” to a generated 2×2 red PNG through the running magpie gateway (HTTP 200).
