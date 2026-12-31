# 书生·端砚 Agent 通道（magpie 插件）

把 [书生·端砚 Intern InkStone](https://discovery.intern-ai.org.cn) 的 **agent 通道**（`/api/orbit/v1` 私有推理网关）反向代理成 magpie 的 OpenAI Chat Completions 供应商，支持文本、工具调用和多模态图片输入。

- 供应商 ID：`inkstone-agent`
- 模型形如：`inkstone-agent/sage-s2.1-flash`（模型 key 用 ASCII canonical id，显示名用端砚的中文名）
- 登录凭据：端砚登录态里的 **`uaa-token`**（JWT），不是 TokenPlan API Key
- 上游协议：`POST /chat/new` → `POST /chat/{id}/local-turns` → `POST /local-agent/messages`（只支持 SSE）
- 模型目录：`GET /local-agent/models?supports_output_resource_limits=true`
- 额度：`GET /api/tokenplan/v1/credits/balance`（5h / 7d 墨点窗口）

> 这是对端砚私有协议的逆向适配，不是官方 API。端砚升级协议后可能失效；请按下方“排障”更新 `client_version` 或重新抓包。

## 凭据来源：`uaa-token` 为什么能用

端砚网页端“科研助手”的前端 bundle（`discovery-moce-fe`）同样把 `uaa-token` 存在本地，并直接调用 `/api/orbit/v1`（`chat/new`、`chat`、`models` 等）。桌面端用 Electron safeStorage 保存的是同一类 SSO JWT（`jti` 即 `ssoUid`）。所以从浏览器登录态拿到的 `uaa-token` 就是 agent 通道的凭据；插件会把它作为 `Authorization: Bearer <token>` 发送，并在 `id` 头带上 JWT 的 `jti`（ssoUid）。

## 和社区 TokenPlan 插件的区别

| | 本插件 `magpie-inkstone-agent` | 社区 `@magpie-community/opencode-inkstone-auth`（provider id `intern-inkstone`） |
| --- | --- | --- |
| 上游 | 桌面端 agent 通道 `/api/orbit/v1` | TokenPlan 标准 API `https://discovery-api.intern-ai.org.cn/v1` |
| 凭据 | `uaa-token`（浏览器登录态，约 14 天） | TokenPlan API Key（`sk-...`），也可用控制台 token 建 Key |
| 能力 | 端砚桌面端模型目录里的模型（含 `书生-Agents-A1`、`书生-S2.1-Flash` 等） | TokenPlan 可调用的模型 |
| 额度卡 | 读取 TokenPlan 的 5h / 7d 墨点窗口 | 同左（含更多额度卡字段） |
| 图片 | 支持：OpenAI `image_url` / Responses `input_image` / Anthropic `image` 块转为 orbit 的 `{type:"image", source:{type:"base64",...}}`；远程 URL 会先下载内联；png/jpeg/webp/gif，单请求 ≤100 张、单图 ≤10MB、总计 ≤40MB | 支持（有大小/张数预检） |
| 会话 | 每次推理会在端砚会话列表里留下/复用一个会话；按“模型 + 会话”隔离，每个会话最多复用 4 轮 | 无 |
| 签到 | 支持 `auth.checkin` 领取月度免费墨点（幂等） | 支持 |

如果只是想要 TokenPlan 的标准 API，优先用社区插件；本插件适合想复用端砚登录态、直接走桌面端 agent 通道的场景。

## 安装

```sh
# 方式一：从 GitHub 安装
magpie plugin add github:xingling66666/magpie-inkstone-agent

# 方式二：直接从本地目录加载（开发时最方便）
magpie plugin add /home/dsh/dsh-workspace/magpie-inkstone-agent

# 方式三：在 magpie 界面里 Plugins → Add a plugin → 选择这个目录
```

仓库地址：<https://github.com/xingling66666/magpie-inkstone-agent>

安装后检查：

```sh
magpie plugin --json          # 应无加载错误
magpie plugin list            # 应出现 magpie-inkstone-agent
```

## 登录（获取 uaa-token）

1. 在浏览器打开 <https://discovery.intern-ai.org.cn> 并登录。
2. 打开开发者工具 → Application / 应用 → Local Storage → `https://discovery.intern-ai.org.cn` → 找到 `uaa-token`，复制它的值（一串 `eyJ...` 的 JWT）。
   也可以复制整段 Cookie 里 `uaa-token=...` 的部分；插件会自己提取。
3. 登录插件：

```sh
magpie plugin login inkstone-agent
# 粘贴 uaa-token 值，或 uaa-token=... 的 Cookie 片段
```

也可以在 magpie 界面：Providers → 书生·端砚 Agent 通道 → 登录 → 粘贴令牌。

### 从文件导入（可选）

Providers 页面还提供 `auth.import`（“从文件导入账号”）：文件内容可以是每行一个 `uaa-token` / `uaa-token=...`，也可以是端砚 credential JSON（如 `{"credential":{"token":"eyJ..."}}`）。插件会校验令牌并逐个加入账号；多个账号可同时使用。

> `uaa-token` 有效期约 14 天，过期后需要重新从浏览器复制。插件不做静默续期，也不会读取或改动你的浏览器配置；macOS 端砚桌面端的 safeStorage `credential_*.bin` 不直接解密（可先把明文 token 放进上述文本/JSON 文件导入）。

## 使用

```sh
magpie models inkstone-agent
# 例如：
curl -s http://127.0.0.1:3425/v1/chat/completions \
  -H "content-type: application/json" \
  -d '{"model":"inkstone-agent/sage-s2.1-flash","messages":[{"role":"user","content":"你好"}]}'
```

agent 侧（Claude Code、Codex、OpenCode、DSH 等）把 magpie 当网关即可，模型名用 `inkstone-agent/<模型 key>`。

### 图片（多模态）

端砚 0.3.5 的 agent 通道接受 Anthropic 风格的图片块：`{type:"image", source:{type:"base64", media_type:"image/png"|"image/jpeg"|"image/webp"|"image/gif", data:"..."}}`。插件会：

- 把 OpenAI `image_url`（data URL 或 http(s) URL）、Responses `input_image`、Anthropic `image` 块转换成上述格式；
- 远程 http(s) 图片会先下载并内联为 base64（20 秒超时）；
- 限制：单请求 ≤100 张、单图解码后 ≤10MB、总解码字节 ≤40MB；仅 png/jpeg/webp/gif；超限返回 400 + `X-Magpie-Shape-Refused: 1`；
- 模型能力来自 `/local-agent/models` 的 `supports_attachments`（冷启动兜底清单里对多模态模型标 true）。

### 模型 key

模型列表是**实时**从 `GET /api/orbit/v1/local-agent/models?supports_output_resource_limits=true` 读取的，没有硬编码的权威清单。

- 路由 key 用 `canonical_id`（ASCII，如 `sage-s2.1-flash`、`agents-a1`、`auto`）；
- 请求体里的 `model` 用端砚客户端名（`api.id`，如 `书生-S2.1-Flash`、`Auto`）；端砚两者都接受；
- magpie 只按模型 key 路由，所以 `inkstone-agent/书生-S2.1-Flash`、`inkstone-agent/Auto` 不会命中；请用 `inkstone-agent/sage-s2.1-flash`、`inkstone-agent/auto`；
- `Auto` 的显示名是 `Auto (Default)`；
- 冷启动/离线时回退到 `lib/catalog.mjs` 里的兜底清单。

## 行为说明

- **错误与登录态**：HTTP 非 2xx 和 HTTP 200 的 `{code != 0}` 业务错误都会映射成对应状态（401/403/404/429/502）；401/403 认证类错误会带 `X-Magpie-Sign-In: expired`（仅模型权限类 403 为 `kept`），`provider.models` 抛 `signIn: "expired"`，`auth.usage` 返回 `signIn`。
- **流式错误**：先读首个 SSE 事件；首帧就是 `error` 时返回非 2xx JSON（带登录态头），让 magpie 能 failover/休息账号；流中错误输出 OpenAI 错误帧且不再追加 `[DONE]`；流在 `message_end` 前结束按截断错误处理。
- **会话池**：`chat.headers` 把 magpie 的 `sessionID` 作为 `x-inkstone-session` 传给 fetch；会话池按 `(model, sessionID)` 隔离，同一会话最多复用 4 轮，最多缓存 8 个 chat；没有 `sessionID` 时每次新建；错误/中止/截断不复用。
- **工具调用**：OpenAI `tools` → 端砚 `{name, description, input_schema}`，去掉 `required: []`；`tool_choice` 映射：`auto`→`auto`、`required`/`any`→`any`、`none`→`none`、具名→`{type:"tool",name}`（强制/具名形状来自 Anthropic 风格推断，尚未在真实端砚上验证）；缺 id 的 `tool_use_start` 生成 `call_<n>`；连续 `role:"tool"` 结果合并进一条 user 消息的多个 `tool_result` 块。
- **思考**：端砚只有布尔 `thinking.enabled`；`reasoning_effort`/`reasoning`/`thinking`/`enable_thinking` 任一显式开启即开启，不区分档位。
- **非流式**：上游只接受 `Accept: text/event-stream`，插件内部聚合 SSE 后返回完整 `chat.completion` JSON。
- **不支持/被忽略的 OpenAI 参数**：`temperature`、`top_p`、`max_tokens`/`max_completion_tokens`、`stop`、`n`、`response_format`、`stream_options`、`parallel_tool_calls`、`service_tier`、`user`、`prompt_cache_key`、`logprobs` 等不会发给端砚；需要 `response_format` 的请求不会生效。
- **额度**：agent 通道与 TokenPlan 共用账号额度；额度卡显示 5 小时 / 7 天两个并存窗口（`used` 可超过 100%，带 `amount`/`limit`/`unit`/`display`，不设 `balance`）。
- **签到**：`auth.checkin` 先查 `/users/free-grant-status`，未领取才 `POST /users/free-grant`，已领取返回 `done`；未绑定手机号等返回 `ineligible`。

## 环境变量（测试 / 自建代理）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `INKSTONE_ORBIT_BASE_URL` | `https://discovery.intern-ai.org.cn/api/orbit/v1` | agent 通道基址；测试时指向 mock 上游 |
| `INKSTONE_TOKENPLAN_BASE_URL` | `https://discovery.intern-ai.org.cn/api/tokenplan/v1` | 额度 / 签到接口基址 |
| `INKSTONE_CLIENT_VERSION` | `0.2.13` | 请求体 `metadata.client_version`，端砚升级后可能需要改 |

## 已知限制

- **非官方协议**：端砚升级可能改字段/事件名；当前按 0.2.13 实测协议实现。
- **真实账号验证范围**：已用真实 `uaa-token` 通过运行中的 magpie 验证了模型目录、实时模型能力（`images` 标记）和真实图片请求（`deepseek-v4.1-flash-1214` 收到 2×2 红色 PNG 并回答“红色”）；`tool_choice` 的 `any`/`none`/具名形状、多 `tool_result` 合并、真实错误码顺序、多模型/多会话的 chat 复用行为仍需更多真实请求确认。
- **图片**：支持 png/jpeg/webp/gif 的 base64/data URL；远程 URL 由插件拉取后内联。模型图片能力按公开模型目录的 `input_types` 补全（orbit 目录的 `supports_attachments` 对多模态模型也常为 false）；已用真实账号验证图片请求。
- **非流式请求内部仍走 SSE**：上游只接受 `Accept: text/event-stream`，插件聚合后再返回完整 JSON。
- **会话可见**：`/chat/new` 会在端砚会话列表里创建会话；插件按“模型 + 会话”复用会话（默认每个会话最多 4 轮，最多缓存 8 个），避免刷屏。
- **凭据过期**：`uaa-token` 过期后上游返回 401，magpie 会把账号标成需要重新登录；重新 `magpie plugin login inkstone-agent` 即可。
- **桌面端 safeStorage**：不直接解密 macOS Keychain 里的 `credential_*.bin`；请用浏览器 `uaa-token` 或导入明文 credential JSON。

## 排障

| 现象 | 可能原因 / 处理 |
| --- | --- |
| 登录时提示 401/403 | uaa-token 过期或复制错；重新登录 discovery 后复制新的 `uaa-token`。 |
| 模型列表为空/只剩兜底 | 令牌无效，或端砚模型目录接口变更；`magpie plugin --json` 看插件日志。 |
| 推理 422 / `invalid JSON request` | 端砚严格 schema 变更；对照 `lib/convert.mjs` 的字段（`thinking` 对象、`system` 字符串数组、`metadata.locale` 只能是 `zh`/`en`）。 |
| 推理 406 `SSE_ACCEPT_REQUIRED` | 请求没有走 SSE；检查插件 fetch 是否被中间层改写。 |
| 推理 404 `turn not found` | 会话在端砚侧被删除；插件会对新会话重试一次，仍失败则重开会话。 |
| 请求带图片被拒 | 确认图片是 png/jpeg/webp/gif 且未超过张数/体积限制；远程图片拉取失败时看插件日志，或改用 data URL。 |
| 端砚升级后请求被拒 | 尝试设置 `INKSTONE_CLIENT_VERSION` 为桌面端当前版本；仍不行则重新抓包更新 `lib/orbit.mjs` / `lib/convert.mjs`。 |

## 测试

```sh
cd magpie-inkstone-agent
npm test                 # 45 个单元/集成测试，全部走本地 mock 上游，不访问真实端砚
bash scripts/smoke.sh    # 隔离 HOME 下用真实 magpie 加载插件并跑完整网关（见 scripts/VERIFY.md）
```

## 隐私

插件只把你的请求转发到 `discovery.intern-ai.org.cn` 的端砚接口；不记录、不上报对话内容。`uaa-token` 保存在 magpie 的 `plugin-auth.json`（宿主管理，权限 600）。

## 许可

MIT