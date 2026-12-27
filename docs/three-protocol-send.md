# 三协议发送设计稿（chat / responses / anthropic）——最终选型 v1.1

**状态：最终选型，已在本地分支实现（未验收、未生产启用）。** 本稿为历史设计稿；阶段 0 的 `AGENTS.md` 硬边界修订与插件内部契约已在本分支登记（`docs/api/api.md` 当前 v0.42），实现与回归测试本地完成，待 C1/C2/C3 与真实 ST 门控验收。未定字段、端口与错误码以「待拍板」标注，见 §9。

> **实现修订（2026-12-25，PR #18 审阅；2026-12-26 复审收尾）**：启动阶段只做清理与归属撤销，不自动签发/轮换 relay credential、不激活内存映射、不查询模型目录；`POST /relay-sync` 是 relay credential 唯一签发/写入路径。网关正式批准并交付 relay credential 凭据类型前，非 chat 面保持编译期禁用。下文涉及启动清理的段落已按当前实现改写；若与 `docs/api/api.md` 或 `server/relay-startup.js` 冲突，以后者为准。

## 0. 最终决定（先看这里）

**选定方案 D1：`chat` 继续由 SillyTavern Custom 源直连网关；`responses` / `anthropic` 由插件服务端的固定回环端口中继转发并翻译。**

- `chat`：沿用 v3 已验证路径——`custom_url = https://api.apercus.ai/v1`，`api_key_custom` 的 active 条目放当前绑定网关 key，ST 服务端直连网关。
- `responses` / `anthropic`：`custom_url = http://127.0.0.1:<固定端口>/<face>/v1`，`api_key_custom` 的 active 条目放插件服务端发行的 per-process relay credential（不是网关 key）；中继解析到当前用户绑定后，用绑定信封里的网关 key 请求固定网关路径。
- 非 chat 面首期（P0）只允许从**空 Custom 配置**或**插件自有 Custom 配置**进入；第三方 URL / 非插件 `api_key_custom` 条目在确认后也不覆盖，提示用户先自行清空。清理确认后（且用户未在非 chat 期间手动添加非插件条目时），非 chat 状态下 ST `api_key_custom` 不保留插件网关 key 或用户自有 key 的 inactive 条目，避免 ST 1.19 `secret_id` 选中历史条目；残余见 §6.3。
- 不选 D2（三面全部走中继）：D1 保留 v3 现有 chat 连接、key 刷新、Custom 源清理与 UI 回滚逻辑，chat 不依赖中继存活/端口绑定；代价是 chat 继续保留 v3 已有的 ST Custom 源残余（见 §6.3），该残余已在项目部署边界内登记。
- 不修改 SillyTavern 源码、不新增后端 source、不手填/共享 key、不引入网关侧替代凭据；relay credential 仅用于 ST 服务端到本插件回环中继的本地认证，不能直接认证网关数据面，但持有它可通过回环中继、以绑定用户的网关 key 发起模型调用（受中继准入、绑定状态与网关配额/策略约束），是受保护的本地 bearer 能力。
- 关键实现决定：固定回环端口（不放退路，编译期常量 `17861`）、非 chat 用不透明 relay credential、模型列表复用网关插件查询面 `/api/plugin/me/models`、`/status.protocols` 保持现状不冒充已连接、P0 只做纯文本 + 流式/非流式；face 与目标 URL 由服务端求值并强制校验，不信任请求字段。
- **网关依赖**：按 Gateway 最新 `origin/main`（`3889b2b9`）核对，`POST /v1/responses` 在 v1.30 批次为**契约先行、实现批未挂载**（部署前 `/v1/responses` 不可达、按 JSON 404；旧 `/responses/v1/responses` 的 501 占位已随 v1.30 退役）；首个可交付面优先 `anthropic`，`responses` 适配器可先实现/单测，但真实 ST 门控必须在网关挂载且有目标模型后进行，未挂载前 UI 与服务端均不启用该面。

## 1. 核对基准与仓库现状

### 1.1 实现基线

设计稿基线 `main` 为 `4471f20`（含 v3 连接/查询实现、model-health 与退出登录并发修复，以及 v0.5 契约文档对齐），不再是最初的未接通骨架；旧 `84b41e2` 中的 `gw.apercus.ai` / `/api/user/balance` 常量已被替换。**本稿以 `main`（`4471f20`）为设计基线**；实现分支已合并后续 `main`（`86a9484`，含 #16 B2 返工），实际连接代码在：

- `server/gateway-client.js`：连接域与查询面客户端；`PORTAL_ORIGIN = https://gateway.apercus.ai`，使用固定 `/api/connect/requests`、`/api/connect/requests/poll`、`/api/plugin/me`、`/api/plugin/me/keys`、`/api/plugin/me/key`、`/api/plugin/me/models`、`/api/plugin/me/model-health`、`/api/plugin/me/balance`、`/api/plugin/me/account-summary`、`/api/plugin/logout`。
- `server/core.js`：`DATA_ORIGIN = https://api.apercus.ai`、`GATEWAY_CUSTOM_BASE_URL = https://api.apercus.ai/v1`；`/apply-model`、`/plan`、`/status`、`/connect`、`/logout` 等路由。
- `server/secrets-binding.js`、`server/binding-store.js`：`apercus_gateway` 信封、`api_key_custom` 写入、`custom_keys` 归属、key 刷新与清理。
- `ui/index.js`、`ui/logic.mjs`：模型选择、`custom_url`/`custom_model` 写入与回滚、预设切换清理、状态展示。

补充核对（`4471f20`）：`docs/api/api.md` v0.5 已把 `GET /model-health` 标为已实现（#13，`dc24b84`），并登记 `/plan` “不设超时、不自动重试”为契约先行；后续 #16 已合入主线（`86a9484`），`/plan` 不设超时、不自动重试及一次性返回节名单与分层已实现，本实现已合并该变更。

设计稿若与 v3 实际代码不一致，以“网关契约 + v3 现有连接实现”为准；插件内部契约变更先走 docs PR 登记。

### 1.2 网关契约（Gateway `docs/api/api.md`）

- 数据面唯一命名空间 `/v1`：`POST /v1/chat/completions`（chat）、`POST /v1/responses`（responses）、`POST /v1/messages`（anthropic messages）；鉴权一律 `Authorization: Bearer <用户 key>`，`x-api-key` 不是数据面鉴权方式；路径绑定协议面，无协议翻译。
- **responses 面状态**：网关契约将 `POST /v1/responses` 记为 v1.30 契约先行、实现批未挂载——部署前新 `/v1/responses` 不可达（JSON 404），旧 `/responses/v1/responses` 的 501 占位与面前缀已随 v1.30 退役；实现与启用前必须向 Gateway 仓库最新 `main` 核对实际挂载与目标模型，未挂载不得把 responses 标为可用。
- 连接/查询面：`https://gateway.apercus.ai` 的 `/api/connect/*`（匿名发起/轮询）与 `/api/plugin/*`（登录凭据 Bearer）；`GET /api/plugin/me/models` 返回与 `/v1/models` 同一可见集的独立投影，条目额外带 `protocol_faces`。
- 数据面 `GET /catalog/models` 存在但当前 v3 插件不使用；本设计复用插件现有 `/api/plugin/me/models` 查询面，不新增数据面目录路径。
- responses 面特殊约束：`previous_response_id` / `conversation` / `background` 一律 400 `invalid_request_body`；流式单事件 4MiB 上限；流式错误帧有 responses 方言第三臂；非流式 2xx 内嵌 `response.failed` 等失败事件时网关原样透传（已知残余）。
- 错误归一化：网关对多数上游错误返回固定文案；但未识别 SSE、非 SSE Content-Type、压缩降级、非流式 responses 失败体等有直通残余，客户端必须校验响应形态。
- `apercus_antitrunc` / `apercus_antitrunc_sections` 仅在 chat 面生效。
- 网关侧是否重试/换道以 Gateway 仓库现行契约为准（本稿不依赖“网关必然换道重试”作为中继不重试的前提；中继自身始终不重试）。

### 1.3 SillyTavern 源码核对（1.19.1；1.17.0 结论复用）

- Custom 源 `POST ${custom_url}/chat/completions`，请求头 `Authorization: Bearer <readSecret(SECRET_KEYS.CUSTOM, request.body.secret_id)>`；`/generate` 可按请求体 `secret_id` 选择任意 `api_key_custom` 条目（含 inactive 历史条目），缺省才读 active。模型列表/状态检查发 `GET ${custom_url}/models`；服务端合并 `custom_include_body` / `custom_include_headers` 并应用 `custom_exclude_body`。
- ST `SecretManager.writeSecret` 追加新条目并停用全部旧条目；`deleteSecret` 删除指定条目后，若无 active 条目会重新激活数组第 0 项。只读回 active 值不能证明 `secret_id` 实际选中了哪一条。
- `/generate` 使用浏览器提交的 `request.body.custom_url`，不是服务端 settings.json 的值；ST 对该任意 URL 仍附上选中的 `api_key_custom`。`/apply-model` 校验 settings 只防误配，不是运行时安全边界。
- ST 1.19.1 Custom 前端 `generate_data` 带有 `messages`、`model`、`temperature`、`frequency_penalty`、`presence_penalty`、`top_p`、`max_tokens`、`stream`、`logit_bias`、`stop`、`n`（仅多 swipe）、条件出现的 `logprobs`（`request_token_probabilities`）与 `seed`（`settings.seed >= 0`；CUSTOM 在 `seedSupportedSources` 内），以及 `reasoning_effort`、`verbosity`、`custom_prompt_post_processing` 与四个 `custom_*`；Custom 分支不设置 `top_k`、`max_completion_tokens`。服务端为 Custom 源构造 `requestBody` 时取显式字段 `messages/model/temperature/max_tokens/max_completion_tokens/stream/presence_penalty/frequency_penalty/top_p/top_k/stop/logit_bias/seed/n`（其中 `top_k`/`max_completion_tokens` 默认 undefined 被 JSON 序列化省略），并展开 `bodyParams`（`logprobs`/`top_logprobs`、`custom_include_body`、`response_format`（json_schema）、工具调用开启时的 `tools`/`tool_choice`）；`reasoning_effort` 在模型命中 `OPENAI_REASONING_EFFORT_MODELS` 或 Custom 下 `koboldcpp/` 前缀时加入 `bodyParams`，`verbosity` 在模型匹配 `OPENAI_VERBOSITY_MODELS`（`/^(?:gpt-5|gpt-6-astra)/`）时加入；`custom_prompt_post_processing` 不进入该 `requestBody`（后处理已作用于 `messages`）；`custom_include_body` 可追加任意键，`custom_include_headers` 可覆盖请求头。
- 作者注默认角色是 `SYSTEM`，世界书 depth 注入默认也是 `SYSTEM`；Custom 源默认原样透传，因此默认配置下 `messages` 可能出现非开头的 `system` 消息。`custom_prompt_post_processing` 非 `NONE` 时 ST 服务端会重排/改写 messages。
- Claude 源发送 `${reverse_proxy || api.anthropic.com}/messages`，鉴权头是 `x-api-key`（`proxy_password` 或 Claude secret），不带 `Authorization`；`proxy_password` 在浏览器可见设置中。与网关 Bearer 不兼容，不采用。
- ST 1.19.1 没有 Responses 完成源。
- 插件路由挂载在 `/api/plugins/<id>`，位于 CSRF 与登录中间件之后；ST 服务端向 Custom 上游发出的请求没有会话 Cookie/CSRF，不能直接使用插件路由作为 `custom_url`。
- ST 1.19.1 的 `tryParseStreamingError()` 内部 `throw` 被自身 `catch` 吞掉；`forwardFetchResponse()` 对上游流没有源流错误处理。200 提交后的流内错误/断流不能保证被 ST 判为失败；流式路径还可能把上游 401 改写成 400。
- `saveSettingsDebounced` 无完成 Promise；v3 UI 使用 `saveSettings()` + `SETTINGS_UPDATED` 事件确认的 `persistSettings()`，不确定时回滚/不写凭据。
- ST `allowKeysExposure: true` 时原生 `/api/secrets/view` 与 `/api/secrets/find` 可回显 `api_key_custom` 及 `apercus_gateway` 信封原值（默认 `false`）；插件流程不调用它们，但部署前置必须保持关闭，见 §6.2。
- ST Custom 分支在 `chat-completions.js` 以 `console.debug` 记录 `requestBody` 与非流式响应（默认 `logging.minLogLevel: 0` 即 DEBUG）；记录 prompt/回复内容，不记录 Authorization 头。中继自身不记录请求/响应内容，但无法消除 ST 自身日志。
- ST `requestProxy.enabled` 会替换全局 HTTP(S) Agent，可能把发往 loopback 的请求（含 Authorization）送到代理；`privateAddressWhitelist.enabled` 可被用户配置排除 loopback。
- 多用户隔离仅在 ST `enableUserAccounts: true` 下成立；反向代理认证只产生单一 principal，不能替代 ST 用户边界。

### 1.4 v3 现有连接实现给我们的约束

- 连接只经网关网页授权契约交付 `login_credential` + `key` + `username`，写入 `apercus_gateway` 信封；插件不创建/删除/重置 key，不提供手填 key 入口。
- 查询面（`/models` 等）使用 `login_credential` 访问 `gateway.apercus.ai`；`/plan` 使用 `key` 访问 `api.apercus.ai/v1/chat/completions`，遇 401 可凭登录凭据刷新 key。
- 现有模型接入只允许 `custom_url = https://api.apercus.ai/v1`，`/apply-model` 把当前 key 写入 `api_key_custom` 并记入信封 `custom_keys`；UI 在 `custom_url` 不等于网关 base 时触发清理，预设切换也有清理路径。
- 因此新增非 chat 面必须接入同一套信封/归属/清理体系，不能另起一套独立 secret 或绕过现有授权流程；进入非 chat 时须把插件自有网关 key 条目从 ST `api_key_custom` 清掉（信封仍保留网关 key，供切回 chat 重写）。

## 2. 方案对比与最终选择

| 方案 | 做法 | 结论 |
|---|---|---|
| A. 切 ST 原生 source | chat 用 Custom；anthropic 用 Claude 源 + `reverse_proxy`；responses 等 ST 支持 | 拒绝：Claude 源 `x-api-key` 与网关 Bearer 不兼容；`proxy_password` 会把 key 带入浏览器可见设置；ST 无 Responses 源 |
| A2. ST 原生 Claude 源 + 薄中继换鉴权头 | ST 用 Claude 源指向本地薄中继，由中继替换 `x-api-key` 为网关 Bearer | 拒绝：设 `reverse_proxy` 后 ST 从请求体 `proxy_password` 取 key，relay credential 会进入浏览器可见设置并随请求体回传，违反“凭据不进浏览器/不写其他 secret”的硬边界；虽可复用 ST 原生工具/图片/thinking，仍不采用 |
| B. 插件路由直接当上游 | `custom_url` 指向 `/api/plugins/apercus-gateway/...` | 拒绝：插件路由在 CSRF + 登录中间件之后，ST 服务端请求没有会话/CSRF；关闭 CSRF 不可接受 |
| C. 前端 monkeypatch / 自造 source | 扩展改写 ST 前端请求逻辑 | 拒绝：依赖未文档化 ST 内部实现，跨版本脆弱，易绕过 ST 生成/停止/流式逻辑 |
| **D1. chat 直连 + 非 chat 固定回环中继（选定）** | chat 保持 v3 Custom 直连；非 chat 由插件服务端固定 `127.0.0.1` 端口中继，ST Custom 源指向它；非 chat 用 relay credential 解析绑定并调用固定网关路径 | **采用**：最大化复用 v3 已验证 chat 路径；chat 不依赖中继；非 chat 不把网关 key 留在 ST Custom secret/loopback；代价是新增回环 HTTP 面、relay credential 生命周期与两份协议适配器 |
| D2. 三面全部走中继 | 连 chat 也经固定回环中继（chat 直通转发） | 不选：能消除 chat 面 `api_key_custom` 持网关 key 的同源脚本外泄面，但会让所有 chat 依赖中继存活、需要重写 v3 chat 的 key 同步/清理/回滚路径并回归全部现有测试；在当前“可信本机/认证反代”部署边界下 D1 收益/风险更优。若未来将同源脚本/XSS 纳入威胁模型，可再评估 D2 |

D1 的边界说明：chat 面的网关 key 仍在 ST 服务端 `api_key_custom` 的 active 条目中，ST `/generate` 信任请求体 `custom_url` 的固有暴露仍存在；非 chat 面则不会把网关 key 留在 ST Custom secret 条目或回环请求中（进入非 chat 时删除插件自有网关 key 条目，信封仍保留供切回 chat）。所有残余见 §6.3。

## 3. 总体架构（D1）

```text
SillyTavern 前端 (Custom 源，模型名 = 网关调用名)
        │  POST /api/backends/chat-completions/generate
        ▼
ST 服务端 chat-completions.js (source=custom)
        │  custom_url =
        │    chat:       https://api.apercus.ai/v1
        │    responses:  http://127.0.0.1:17861/responses/v1
        │    anthropic:  http://127.0.0.1:17861/anthropic/v1
        │  Authorization: Bearer <SECRET_KEYS.CUSTOM 选中的条目>
        │    chat:       网关 key（v3 既有行为）
        │    非 chat:    relay credential（不是网关 key）
        ▼
插件服务端
  ├─ chat：ST 直连网关 /v1/chat/completions（不经过中继）
  └─ 非 chat：固定回环中继 http://127.0.0.1:17861/<face>/v1/...
        │  校验 Host/来源/方法/路径/体 + relay credential → 当前用户绑定
        │  从绑定信封读取网关 key / 登录凭据（不落盘、不打印）
        │  adapter: OpenAI chat ⇄ responses / anthropic
        ▼
https://api.apercus.ai（编译期常量）
  ├─ POST /v1/responses（需网关已挂载）
  ├─ POST /v1/messages
  └─ (chat 面由 ST 直连 /v1/chat/completions)
模型列表 GET /<face>/v1/models → 中继用绑定 login_credential 调
  https://gateway.apercus.ai/api/plugin/me/models 后按 face 过滤
        │ 上游流式/非流式响应
        ▼
adapter 翻译回 OpenAI chat JSON / SSE → ST 服务端 → ST 前端
```

固定目标（服务端全部为编译期常量，不接受请求方覆盖）：

- `https://gateway.apercus.ai`：`/api/connect/requests`、`/api/connect/requests/poll`、`/api/plugin/me*`、`/api/plugin/logout`（连接/查询面，v3 已有）。
- `https://api.apercus.ai`：`/v1/chat/completions`（ST 直连 + `/plan`）、`/v1/responses`、`/v1/messages`（中继）。
- 中继不需要也不使用数据面 `/catalog/models`；模型列表复用插件查询面。

## 4. 详细设计

### 4.1 模型到协议面选择

1. 候选面 = 网关模型查询面返回的 `protocol_faces` ∩ `{chat, responses, anthropic}`。
2. 只有账户 `state === authorized`、模型声明该面、该面适配器已落地且（非 chat）中继可用、且该 face 在服务端已验证集合 `VERIFIED_FACES` 内时才可选；未落地面（例如网关未挂载的 responses）继续禁用。`chat` 不依赖中继可用性；UI 选择公式为“`protocol_faces` 含 `chat`，或 `protocol_faces` 与 `status.relay.faces`（仅非 chat 已验证且中继可用的面）有交集”，不能因为中继不可用就禁用 chat。
3. 多面模型优先级：`chat > responses > anthropic`（chat 零翻译且不依赖中继；responses 与 chat 同属 OpenAI 语义，排在 anthropic 前）。网关未挂载 responses 时即使目录声明 responses 也不可选。
4. 不自动回退：选中 `responses` 就只发 `/v1/responses`；网关返回 `model_not_found` / `no_channel` / 400 时如实展示，不尝试其他面。
5. 后续若加手动选面，只改变写入 ST 的 `custom_url`（face 路径）与 `custom_model`，不改变 ST source。
6. **服务端强制同一门控**：`face`、中继目标 `base_url` 与 ST `custom_url` 只由服务端按模型可见面 ∩ `VERIFIED_FACES` ∩ 中继可用面（`responses` 还需网关已挂载门控）从编译期常量求值，不接受请求方提供目标 URL/face；`/apply-model` prepare、`/relay-sync`、中继路由均拒绝未验证或未挂载 face（中继返回 404），即使绕过 UI 直接调用也必须被服务端拒绝。`VERIFIED_FACES` 只在服务端定义/检查，UI 通过 `status.relay.faces` 获得结果，不单独读取该常量；`responses` 还额外受编译期网关挂载门控，未确认实际挂载时不进入 `VERIFIED_FACES`/`relay.faces`，服务端与 UI 一致拒绝。
7. 不把目录展示或 `GET /status` 200 当作可连接；`/status.protocols` 保持现有全 `false` 语义（见 §4.9）。

### 4.2 中继生命周期、固定端口与资源控制

- `init(router)` 创建 `node:http` server，只绑定 `127.0.0.1` 的**单个编译期常量端口**（`17861`，已按契约登记）。不使用 OS 临时端口：临时端口随 ST/插件重启变化，旧设置、旧标签页、恢复预设会指向旧端口；旧端口被本机其他进程抢占后会收到带凭据请求。
- **固定端口不放退路**：`listen` 遇 `EADDRINUSE` 或任何失败，不得换端口重试；记录 `relay unavailable`，不激活 relay credential 接受路径，UI 禁用非 chat 面，`/apply-model` prepare 与 `/relay-sync` 对非 chat 拒绝。同机多个 ST 实例只有一个能启用非 chat 面；chat 直连不受影响。
- **启动清理（只清理与归属撤销；插件 `init(router)` 在 ST 开始监听前由插件加载器调用）**：通过 ST users 模块 `getUserDirectoriesList()` 枚举现有用户目录定位用户（不自行猜路径；启动阶段没有 `req.user`，必须逐用户按精确归属处理，不能按请求身份回落）。读取绑定信封里的 `relay_ownership`（目标 URL/face、active/pending/history 指纹）与已释放 `attempt_id` 墓碑；无 `relay_ownership` 且当前 `attempt_id` 未命中 `released_attempts` 的用户跳过。任何对 ST `settings.json` 的写都必须是原子读-改-写，保留无关设置，且只匹配插件写入的精确 relay 目标 URL；settings 写失败不得跳过撤销映射与删除插件自有 secret。启动清理不依赖中继 bind 成功，bind 失败时同样执行：
  - settings 可读且 `custom_url` 字节等于插件 relay 目标（active base 或 pending target）：先原子清除插件自有 `custom_url`（或置明确不可用值）；
  - settings 不可读（`null`/错误）或 URL 不匹配记录目标：不写 settings/不碰 URL；仍须撤销映射并按信封归属处理 `api_key_custom` 中的插件自有条目（见下），fail-closed；
  - 按 §4.3 归属删除插件自有 `api_key_custom` 条目（chat 网关 key 按值匹配 `custom_keys`/信封 key；relay 条目按 SHA-256 指纹匹配 `relay_ownership.active/pending/history`），按条目 id 删除并重新枚举确认 active 不含插件值且无 inactive 插件条目；用户自有/非插件条目绝不删除；
  - 插件条目清理成功后才清除 `relay_ownership`（保留绑定信封其余字段）；清理失败/无法确认则保留记录供重试，保持 URL 已清除（若可读且匹配）并 fail-closed。
- **启动阶段不签发新凭据、不激活映射、不查询模型目录**：只做清理与归属撤销；`POST /relay-sync` 是 relay credential 唯一签发/写入路径，用户重新接入时由 `/relay-sync` 签发新凭据并激活映射。
  - 逐用户清理先撤销内存映射，再重读绑定信封确认最新归属；settings 可读且 `custom_url` 精确等于记录目标（active base 或 pending target）时原子清插件 relay URL；否则不写/不碰 URL。
  - 按 §4.3 归属删除插件自有 `api_key_custom` 条目并读回确认；清理成功且 URL 已确认/清理后才清 `relay_ownership`，URL 未确认、settings 不可读、重读失败或清理失败时保留 `relay_ownership` 供下次启动重试并 fail-closed。
  - 当前 `attempt_id` 命中 `released_attempts`（已释放墓碑）的用户即使没有 `relay_ownership` 也执行插件产物清理。
  - 仅 prepare 未持久化（`pending` 无 `new_fingerprint`、无 `active` 归属且 URL 不匹配）且 settings 仍精确处于 chat 网关模式时只清 stale pending，保留 chat 网关 key 与 URL；清理成功后重读信封，仍有 active 归属时继续按归属清理；`pending_has_credential` 按 fail-closed 全量清理；其余清理失败保留 chat 网关 key/URL 与归属并记为失败供下次启动重试。
  - 启动清理失败一律 fail-closed（撤销映射、可读且匹配时原子清插件 relay URL、禁用该用户非 chat），不得让旧凭据继续可用；启动阶段不补写凭据，UI 加载后的 `/relay-sync` 需重新签发/同步。
- **启动失败不能影响插件初始化与 chat 直连**：所有 relay 启动/清理异常都要捕获，路由照常挂载；不得抛出到 `init(router)` 导致整个插件（含 chat/查询面）不挂载。bind 失败且清理成功时，旧标签页最多把请求正文和已失效旧 relay 凭据发到被占端口（清理成功且无非插件用户条目时，P0 非 chat 不保留用户 key/网关 key 条目；用户添加条目/清理失败残余见 §6.3）。运行时中继监听失败/关闭，立即撤销全部内存映射并停止接受新请求（在途按 §4.6 abort），直到下一次成功启动重新建立；停用/删除的 ST 用户由 ST 登录层拦截，启动清理只枚举现存用户目录，运行中遇到目录/绑定不可读按失效清理撤销映射并 fail-closed。
- **离开中继目标即撤销 token（插件可观测路径）**：切回 chat、`/release-custom-key`、logout/失效清理、预设切换钩子（`OAI_PRESET_CHANGED_BEFORE`/切换后）、下一次插件路由（含 `/status`）发现 `custom_url` 已改为网关 base/第三方 URL、以及启动清理，都必须立即撤销该用户内存映射中的 relay token；不能只在 `/relay-sync` 替换时撤销。ST 原生设置被用户在插件钩子之外修改时，服务端只能在下一次插件路由或启动清理时发现，无法承诺同一时刻撤销；UI 必须在预设应用前（当前设置仍显示旧 relay URL）与生成前继续触发清理钩子，且 `/release-custom-key` 无条件执行撤销与插件自有条目清理。
- `exit()`：先 abort 所有在途上游请求，再关闭 server；优雅关闭有截止时间（例如 1 秒），超时 `closeAllConnections`，不阻塞 ST 退出。
- 资源上限：请求体 32 MiB（与网关一致）；非流式响应 4 MiB（与网关文本响应上限对齐，超限固定失败）；SSE 单事件统一上限 4 MiB（responses 与网关 4MiB 上限对齐；其他面网关可能更严，如通用默认 1MiB，中继 4MiB 只是本地防膨胀硬上限，不替代/放宽网关自身限制）；`GET /models` 响应 512 KiB；中继并发硬上限（常量如 16），超限固定 503，不无限排队。流式转发使用 Node 原生 `node:stream`（`Readable.fromWeb` + 自定义 SSE `Transform` + `stream/promises.pipeline`）获得背压与错误传播，取消/超时用 `AbortController` 合并信号（不手写 drain，不整段缓存）；只有 SSE 事件大小门控、首事件提交前门控与固定错误帧转换需要自定义。
- 上游等待不设短于网关契约的超时；网关超时（非流式 300s、流式空闲 300s / 总时长 1800s）和客户端断开 abort 共同收口；中继只加防悬挂兜底，不提前截断合法长流。
- 端口与可用面通过现有受 ST 登录态保护的 `GET /status` 的 `relay` 字段暴露给 UI（`{ base_url, faces, listening }`，已按契约登记）；`faces` 是服务端按已落地/已验证/网关挂载门控适配器与中继状态求出的非 chat 交集；不新增 `/relay-info` 路由，不得返回 key、relay credential 或指纹。

### 4.3 relay credential 与归属

**非 chat 面不能把网关 key 放进 ST `api_key_custom` 发往回环。** ST 的 generate/status 请求会附上 `api_key_custom`，而 `custom_url` 与 `secret_id` 都可来自持久化设置或请求体；旧标签页/预设/被复用端口可能把选中条目发出去。因此：

- **前置状态（P0）**：非 chat 只允许从**空 Custom 配置**或**插件自有 Custom 配置**进入。
  - 空配置：settings 可读，`custom_url` 为空/未设置，且 ST `api_key_custom` 无条目或仅含插件自有条目（通常为空）。
  - 插件自有配置：`custom_url` 为网关 base 或本插件 relay 目标，且 ST `api_key_custom` 全部条目都属于插件自有值（chat 网关 key 的 `custom_keys`/信封 key，或本插件 relay 指纹）。
  - 第三方 URL、非插件 `api_key_custom` 条目（含用户自己保存的 key）：P0 拒绝非 chat 切换，UI 提示用户先自行清空 Custom URL/凭据后再接入；插件不覆盖、不删除、不持久化用户旧 secret。第三方直接切入留待 P1 评估。
- **relay credential**：服务端通过 ST SecretManager 写入 `api_key_custom` 的是随机 ≥128-bit、每用户绑定每进程轮换、仅对回环中继有效的 relay credential；响应体不回显，插件流程不把原值交给浏览器/前端状态/日志（ST 自身 `allowKeysExposure: true` 时 `/api/secrets/view`、`/find` 可回显 secret 原值，部署前置必须保持关闭，见 §6.2）。它不是网关凭据，不能直接认证网关数据面，也不改变“只经网关连接契约取回网关 key”的规则；它是受保护的本地 bearer 能力——持有者可通过中继以绑定用户网关 key 发起模型调用（受中继准入、绑定状态与网关配额/策略约束）。
- **内存映射与单活跃 token**：relay credential 与当前绑定身份、`auth_generation`、登录凭据及 ST 用户目录关联。内存映射保存 token 校验材料（SHA-256）→ 当前用户绑定/目录；每绑定/用户最多一个活跃 token，替换时在同一用户锁内原子撤销旧映射并写入新映射，旧 token 立即 401；并发同步按用户锁串行。映射失败一律 401 fail-closed；不把 handle、root 或 URL 形状当鉴权。每次中继请求在验证凭据后固定绑定快照（`loginCredential`、`auth_generation`、用户 root、`relay_ownership` active 指纹），读取绑定时及其后再次核对映射与世代；期间发生 logout/重绑/轮换/撤销则立即 401，绝不使用新绑定的 key 继续旧请求。
- **`secret_id` 与 inactive 条目**：ST 1.19 `/generate` 可按请求体 `secret_id` 选中任意 `api_key_custom` 条目（含 inactive），只读回 active 值不足以保证实际发送的是哪条。设计约束：
  - 进入非 chat 的过程中（`/relay-sync` 提交时），删除 ST `api_key_custom` 中**所有插件自有 chat 网关 key 条目**（按 `custom_keys`/信封 key 值匹配、按条目 id 删除），信封仍保留当前网关 key 供切回 chat 重写；
  - `/relay-sync` 写入新 relay credential 后，删除除当前 active relay credential 外的**所有插件自有条目**（旧 relay 凭据 + 任何残留网关 key），并重新枚举确认 `api_key_custom` 只含当前 active relay credential（无 inactive 插件条目）；若发现非插件条目则 fail-closed（不删除、禁用非 chat、清插件 relay URL）；
  - 在清理确认（`api_key_custom` 只含当前 active relay credential、无 inactive 插件条目）的不变量下，旧 `secret_id` 指向已删除/旧条目时 ST `readSecret` 返回空串或旧 relay credential，中继一律 401，不会选中网关 key 或用户 key；切回 chat 时同样先删 relay 条目再写当前网关 key。若清理未确认或用户之后手动添加非插件条目，残余见 §6.3。
- **单记录 `relay_ownership`（schema 已按契约登记）**：绑定信封扩展单一 `relay_ownership` 记录，字段至少覆盖 `base_url`、`face`、`active`（当前活跃 relay credential 的 SHA-256 指纹）、可选 `pending`（`target_base_url`、`face`、可选的 `new_fingerprint`）、可选 `history`（历史 relay 指纹，有界）；**relay credential 在信封中只存指纹，不存明文**。`custom_keys` 继续按 v3 管理 chat 网关 key（raw 值，≤8，仅 chat 状态）；relay 指纹不进入 `custom_keys` 的 LRU。旧 relay 凭据被替换后进入 `history`，淘汰前先按指纹匹配 ST 条目并删除；任何路径不得淘汰当前活跃 relay 指纹。**所有信封重序列化路径**（`backfillAuthGeneration`、`writeBinding`、`refreshKey`、`writeCustomSourceKey` 及其回滚/写入失败回滚等）必须完整保留既有 `relay_ownership`，不得丢失或截断；`writeBinding` 同账号同 key 重连保留既有 `relay_ownership`，换账号/换 key 在覆盖前先按旧信封清理插件自有网关 key 与 relay 条目，新信封不继承旧 `relay_ownership`。active 与 pending 并存时只按 settings `custom_url` 精确匹配的目标决定当前归属；URL 均不匹配即视为 stale，按 §4.2 在确认清理插件自有条目后清除。
- **归属判定（统一规则）**：
  1. **URL 归属**：只有 settings `custom_url` 字节等于 `relay_ownership` 记录的插件写入 relay 目标 URL（active base 或 pending target）时，才允许清理/重写/同步该 URL；否则视为用户配置不碰。
  2. **secret 归属**：ST `api_key_custom` 条目值匹配以下任一才属于插件自有：信封当前网关 key、`custom_keys` 历史网关 key、`relay_ownership.active/pending/history` 的 SHA-256 指纹。清理按条目 id 删除并读回确认；非插件条目绝不删除。
  3. **非插件条目**：P0 非 chat 前置态禁止其存在；若运行中发现（用户手动添加/旧版本残留），fail-closed：撤销映射、清插件 relay URL、禁用非 chat，保留用户条目。
- **写入/删除后的读回校验（按操作定义 postcondition）**：ST `deleteSecret` 删除 active 条目时会在无 active 时重新激活剩余数组第 0 项。每次插件触发的 `api_key_custom` 写入/删除/轮换后都重新枚举并校验对应操作的 postcondition：
  - chat `/apply-model` 成功：active == 信封当前网关 key；除该 key 外不新增其他插件条目；用户自有条目不动；
  - `/relay-sync` 成功：active == 本进程当前 relay credential，且不存在任何 inactive 插件自有条目（`api_key_custom` 只含当前 active relay credential）；若发现非插件条目则 fail-closed；
  - logout/重绑/clearBinding/启动清理/`/release-custom-key` 成功：不再存在任何插件自有条目（不要求 active == 网关 key；用户自有条目保留，`deleteSecret` 复活的非插件条目不被删除，但若复活出插件旧值则清理失败并 fail-closed）；
  - `refreshKey` / `retryCustomSync`：仅当 settings 可读、从 `relay_ownership` + `custom_url` + active 值确认处于 chat 网关模式（`custom_url == https://api.apercus.ai/v1`、无 active/pending relay 归属、active 为插件自有网关 key 或空）时才把新网关 key 写入 Custom，成功后 active == 新网关 key；URL 非网关、settings 不可读或无法确认模式（含 relay 模式）时绝不把网关 key 写入 `api_key_custom`；relay 模式下若意外发现插件网关 key 条目按归属清理并读回，失败即 fail-closed。
  - 任一操作读回不符合其 postcondition（含残留插件条目、活性值不符、非预期复活）：立即 fail-closed（撤销映射、禁用 relay、必要时原子清插件 relay URL 并留下待修复记录），不得假设删除只影响目标值；**不得把“任意写入/删除后都要求 active == 网关 key 或 relay credential”当作统一不变量**（logout/rebind/release 等 no-write 清理路径只要求插件条目消失）。
- **写入协议与 partial 处理**：
  - `/apply-model` 非 chat 仅做 prepare：在每用户目录锁内验证服务端求值的 face ∈ `VERIFIED_FACES`（`responses` 还需编译期网关挂载门控）、中继已绑定固定端口、settings 可读、无自定义注入、`custom_prompt_post_processing` 非启用、前置态为空或插件自有、不存在未清理的旧 `pending`（有则先由清理/启动处理）；服务端通过当前绑定 `login_credential` 调用 `/api/plugin/me/models`（或经严格校验的短期缓存）核对 `model` 可见及 `protocol_faces`，网络/解析失败 fail-closed；`base_url`/`face` 只取自服务端常量与模型可见 `protocol_faces`，不接受请求方提供 URL/face（请求体维持 `{model, switchSource}` 严格白名单，不新增 face/url 字段）；写入 `relay_ownership.pending`（目标 `base_url/face`）并落盘；**不要求当前 URL 等于目标、不写 `api_key_custom`**。若模型没有任何已启用/已验证 face 或前置态不明，直接拒绝。
  - chat `/apply-model` 与所有 gateway-key 写入路径（含 `refreshKey`/`retryCustomSync`）在任何写入前必须证明 settings 可读且处于 chat 网关模式（无 active/pending `relay_ownership`、`custom_url` 精确等于网关 base 或现有空配置按契约定义）；`readCustomUrl()` 返回 `null`/读失败、`relay_ownership` 存在或模式不明时一律 fail-closed，不写网关 key（收紧现有 v3“settings 不可读时放行”的行为，列入 §7 契约变更）。
  - UI 持久化 `custom_model`/`custom_url` 后统一调用 `POST /relay-sync`（relay credential 唯一对外 HTTP 写路由与签发路径，不新增路由）。`/relay-sync` 在用户锁内：核对绑定与服务端求值的 face/target ∈ `VERIFIED_FACES`（`responses` 需网关挂载门控）、重新查询/校验 settings `custom_model` 仍可见且声明该 pending face（prepare 后模型/目录/设置变化则拒绝）、settings `custom_url` 等于 pending target 或 active base、`api_key_custom` 为空或全部插件自有、active/pending 与目标 URL 一致（有 pending 且 URL 等于 pending target 按提交处理；无 pending 且 URL 等于 active base 按轮换/幂等处理；否则拒绝）；生成新 relay credential；把 `pending.new_fingerprint` 落盘；写 `api_key_custom` 并读回确认 active 等于新凭据；删除所有其他插件自有条目（chat 网关 key + 旧 relay）并读回确认只剩当前 active relay credential；更新 `relay_ownership.active`（指纹）、清除 pending；**secret 写入、旧条目清理与信封 active 归属都确认后才激活内存映射**。任一步失败返回失败/partial、撤销旧映射、不激活新映射、不回显凭据；pending/新指纹保留供启动清理与重试。
  - 重复 `/relay-sync`：若当前进程活跃 relay credential 与 `relay_ownership.active`、settings、active `api_key_custom` 且无其他插件条目完全一致，直接返回已同步，不重复写 secret；否则按上述轮换。
  - 崩溃窗口：写 URL 后、写 relay credential 前中断（`relay_ownership.pending` 存在、URL 等于 pending target、active key 为空或插件旧值），启动清理在 settings 可读且 URL 匹配时清 URL 并按归属删插件条目、按清理结果保留/清除归属；启动阶段不签发新凭据、不补写，需用户重新经 `/relay-sync` 签发/提交；在补写完成前 fail-closed，不把旧网关 key 当非 chat 凭据。
- **退出登录/重绑/失效清理**：先撤销内存映射；按 §4.2 原子清插件写入的 relay URL（仅当 settings 可读且精确匹配插件目标；写失败不阻止后续撤销/删除），再按归属删除插件自有 `api_key_custom` 条目（网关 key 与 relay 指纹）并读回确认无插件条目残留；确认清理成功后才清除 `relay_ownership`，失败则保留供重试并 fail-closed；用户自有条目不动。`/release-custom-key` 无条件执行撤销映射与插件自有条目清理，不以当前保存的 `custom_url` 已变为第三方为前提；只有保存的 URL 精确等于插件 relay 目标时才清 URL。

### 4.4 中继路由与模型列表

- `POST /<face>/v1/chat/completions`，`face ∈ {responses, anthropic}` 且 `face ∈ VERIFIED_FACES`（`responses` 还需网关已挂载门控）；`chat` 不接受走中继。未验证/未挂载 face 与未知路径同形 404，不读体、不请求上游。
- `GET /<face>/v1/models`：为 ST `/api/backends/chat-completions/status` 的 Custom 模型列表请求提供服务（ST 该请求为无请求体、无 `Content-Type` 的 GET）。仅对已启用 face 提供；中继用当前绑定的 `login_credential` 调 `GET https://gateway.apercus.ai/api/plugin/me/models`（复用 `gateway-client.fetchModels` 的严格校验/投影，不重新定义网关字段），按 `protocol_faces` 是否含当前 face 过滤，投影为 `{ object: "list", data: [{ id: name, object: "model" }] }`；失败返回固定错误、不回显上游正文，不混入其他面的模型。
- 其他方法、路径、带 query 的请求、未知或未启用 face 一律 404/405，不读取体；路径按原始 URL 精确匹配，不做宽松解码。中继只接受路径 face 与当前凭据所映射 `relay_ownership` 的 active/pending face 一致的请求，防止同一 credential 跨 face 调用。
- 中继不提供任何插件管理/写 secret 路由；`/relay-sync` 等写路由仍挂在 `/api/plugins/apercus-gateway` 下（§4.9、§7）。

### 4.5 请求准入与安全边界

按顺序执行，任一失败即本地拒绝、不发上游：

1. Host 头严格等于 `127.0.0.1:<固定端口>`（含端口；精确比对）。
2. 拒绝带 `Origin` 或任何 `Sec-Fetch-*` 的请求：浏览器页面不能直接调用中继；只允许 ST 服务端的非浏览器 fetch。
3. 方法/路径/face 精确匹配且 face 已启用；POST 的 `Content-Type` 必须 `application/json`（可带 charset）；`GET /<face>/v1/models` 允许无请求体且不要求 `Content-Type`。
4. `Authorization` 必须是 `Bearer <relay credential>`，形状校验（非空、≤512、无控制/换行）；**先校验 credential（不读请求体）**，失败 401，不请求上游、不打印/回显 credential。通过后固定绑定快照（`loginCredential`、`auth_generation`、用户 root、mapping token 校验材料），核对路径 face 与该快照 `relay_ownership` 的 active/pending face 一致，并在读取绑定后再次核对 mapping/世代；不一致（logout/重绑/轮换/撤销竞态）一律 401，不使用新绑定 key。
5. 读取请求体有界（32 MiB），超限 413；拒绝路径不解析/不回显请求体。
6. 请求体是 JSON 对象并通过对应适配器字段/结构校验；不合法 400 固定错误。`GET /models` 同样要求有效 credential 与绑定快照核对。

发往网关的请求只带固定构造头：`Content-Type: application/json`、`Accept: application/json` 或 `text/event-stream`、`Authorization: Bearer <当前绑定网关 key>`；anthropic 路径可带固定 `anthropic-version: 2023-06-01`。不转发 ST 的其他请求头（Cookie、CSRF、Origin、User-Agent 等不透传）。中继不写任何 ST secret（写入只走 `/apply-model`（chat 网关 key）、`/relay-sync`（relay credential）与清理路径，均在插件正常登录态下由服务端执行；`POST /relay-sync` 等插件写路由必须与其他写路由一样执行 `assertAllowedHost` 与 `assertSameOrigin`，不能只依赖 ST CSRF 中间件）。

### 4.6 上游调用、流式转发与 ST 兼容错误

- `fetch` 目标为编译期常量 `https://api.apercus.ai` + 固定路径，`redirect: 'error'`；不重试（网关自身是否换道重试以网关现行契约为准；中继重试会重复计费/语义不清）。
- 客户端断开（ST 取消生成/停止）立即 abort 上游 fetch 并销毁响应；不把取消转成成功结束。
- 流式逐块读出、按增量处理并立即写回，不缓冲完整回复；SSE 单事件统一本地硬上限 4 MiB（见 §4.2，不替代网关按面限制）；写回遵守背压。非流式响应有界读取并校验 JSON 形态。
- 上游非 2xx：不读取/不回显上游错误正文与响应头；按固定错误表返回（§5）。成功响应也校验 Content-Type 与形态：`stream=true` 期望 `text/event-stream`，非流式期望合法 JSON 对象；不符合（含网关已知直通残余、非流式 200 内嵌 `response.failed`/错误对象）统一固定失败，不伪装成功。
- **200 提交前错误门控**：流式请求先不写 200 头；收到上游首个有效协议事件/内容前若发现错误或非法事件，转为 HTTP 非 2xx 固定错误，让 ST 走 `!response.ok` 路径。首个合法内容事件后再提交 200 并流式输出。
- **流中错误（ST 已知限制）**：200 提交后，ST 1.19.1 的 `tryParseStreamingError` 可能吞掉异常并把部分输出当正常结束；`forwardFetchResponse` 没有源流错误监听；ST 流式路径还可能把上游 401 改写成 400。因此中继：
  - 不突然 destroy ST 响应（避免未处理流错误导致 ST 服务端异常）；
  - 流中错误时输出固定 OpenAI error 事件并终止（不再写 `[DONE]`），但不承诺 ST 把已产生部分输出标为失败；
  - 真实 ST 流式失败行为必须作为启用非 chat 面前的 P0 门控（§8 阶段 1B）。
- 中继自身不记录请求体、响应体、relay credential、Authorization、prompt/回复内容；日志最多记录路由、状态类别、耗时、字节数。ST 1.19.1 自身以 `console.debug` 记录 Custom `requestBody`/非流式响应（默认 DEBUG，见 §1.3/§6.3），不在中继控制范围。

### 4.7 key 刷新与会话同步

- 网关 key 只在绑定信封（`apercus_gateway`）维护；中继每次从绑定读取当前 key。上游 401 时中继可凭 `login_credential` 走现有 `gateway-client.fetchMeKey` + `refreshKey` 刷新流程（不重发本次模型请求，避免重复计费），更新信封后返回固定 401；下一次请求使用新 key。刷新失败或登录失效走既有失效清理路径。
- `refreshKey` / `retryCustomSync` 必须识别当前模式：只有 settings 可读、无 active/pending `relay_ownership`、`custom_url` 精确等于网关 base 且 `api_key_custom` 为空或插件自有网关 key 时才可把新网关 key 写入 Custom（收紧现有 `readCustomUrl() === null` 放行行为）；当 `custom_url` 指向中继、settings 不可读、模式不明或存在 `relay_ownership` 时绝不把网关 key 同步写进 `api_key_custom`，仅更新信封中的网关 key；若 relay 模式下发现插件网关 key 条目按归属清理并读回，无法确认则 fail-closed 撤销映射。用户自有值始终不动。
- `/status` 探活、Custom 同步、`/release-custom-key`、`/logout` 的归属判断必须同时覆盖网关 key 与 relay credential；用户第三方 URL/值不动。`/release-custom-key` 无条件撤销映射并按归属清理插件自有条目（不依赖当前 URL 已变为第三方）；仅当保存的 URL 精确匹配插件 relay 目标时才清 URL。
- ST/插件重启后固定端口不变，上一进程 relay credential 由启动清理移除（不签发新凭据、不激活映射）；UI 加载/状态刷新触发受保护的 `POST /relay-sync` 重新签发/幂等同步。插件可观测到用户改成第三方 URL/值时立即撤销 relay 映射、不覆盖/不写入并禁用 relay 面；ST 原生设置被外部修改超出插件钩子时，只能在下一次插件路由/`/status` 或重启清理时发现，不承诺即时。

### 4.8 协议翻译

翻译层放在服务端纯逻辑模块（例如 `server/relay/adapters.js`，仅 Node 原生能力，可被 `node:test` 直接驱动），HTTP/回环代码只做传输与准入。每个 face 只接受经过核实的字段子集；**未知/不支持且影响语义的字段必须 400 拒绝，不能静默丢弃**。

#### 4.8.1 通用输入约束

- `model`：非空字符串（≤512）；`messages`：数组，元素 `{role, content}`；`stream`：可选布尔，默认 false。
- `messages` 中 `system` / `developer` 仅允许开头连续块（P0），映射到目标协议顶层系统指令；出现在首个非 system 消息之后，400 拒绝（不改变作用域）。**已知冲突**：ST 默认作者注/世界书 depth 注入会产生非开头 system 消息，P0 会 400；见 §4.9 设置检查与 §6.3 残余。
- ST 可能生成 `presence_penalty` / `frequency_penalty` 等默认 0 字段：默认/空时省略；非默认且目标面不支持的，400 拒绝。
- `n`：只接受缺省或 1；大于 1 首期拒绝。
- `logit_bias`、`logprobs`、`seed`、`top_k` 等目标面未核实字段：出现且非空时拒绝。
- `max_tokens`：ST 1.19.1 Custom 前端只发送 `max_tokens`，P0 以它为输出上限字段；目标协议要求输出上限而请求缺失时 400，绝不编造上限；必须正整数。`max_completion_tokens` 不在 Custom 前端路径，出现时按未核实字段拒绝（P1 再核实）。
- 数值与序列限制按目标协议公开规范校验（temperature/top_p 范围、stop/stop_sequences 数量与元素类型、字符串长度上限）；不把 OpenAI 宽范围直接透传给更严格的协议。
- `messages[].content`：字符串或数组部件；P0 只接受文本部件（`type:"text"`）；图片/音频/未知部件在能力开启前 400 拒绝。
- 附件/工具/reasoning/response_format 等按 §4.8.5 能力表处理；首期不支持的能力在请求携带时显式报错。
- 中继实际收到的 Custom `requestBody` 字段：`messages`、`model`、`temperature`、`presence_penalty`、`frequency_penalty`、`top_p`、`max_tokens`、`stream`、非空 `logit_bias`、非空 `stop`、多 swipe 时的 `n`、`seed`（`settings.seed >= 0` 时）、条件出现的 `logprobs`/`top_logprobs`、`reasoning_effort`（模型命中 ST `OPENAI_REASONING_EFFORT_MODELS` 或 Custom 下 `koboldcpp/` 前缀时）、`verbosity`（模型匹配 `OPENAI_VERBOSITY_MODELS` 时），以及工具调用开启时的 `tools`/`tool_choice`、`response_format`（json_schema）与 `custom_include_body` 注入的键；**`top_k`、`max_completion_tokens` 不在 Custom 默认路径，`custom_prompt_post_processing` 不进入 `requestBody`**（都可能由 `custom_include_body` 注入）。适配器只接受允许字段：`presence_penalty`/`frequency_penalty` 默认 0 时省略，空/未设置 `logit_bias` 省略，空 `stop` 视为未设置；其余不支持的非空字段（`seed`、`reasoning_effort`、`verbosity`、工具、`response_format`、`logprobs`/`top_logprobs`、`top_k`、`max_completion_tokens`、`n>1`，以及 `custom_include_body` 注入的其他键）按能力表固定拒绝，不因 ST 默认附带字段误判。测试与真实 ST 门控必须覆盖 `seed >= 0`、命中 reasoning/verbosity 列表的模型名（含 `koboldcpp/*`、`gpt-5*`/`gpt-6-astra`）与 `custom_include_body` 注入分支。
- 空数组 `stop` 视为未设置；`stream` 必须与产出 SSE/JSON 响应一致。

#### 4.8.2 `responses` 适配器（OpenAI Chat ⇄ OpenAI Responses）

> 依赖：网关 `POST /v1/responses` 挂载并可用前，此适配器只做离线 fixture/单测，不进入 `VERIFIED_FACES`。

请求映射：

| 输入（ST chat） | 输出（gateway responses） | 约束 |
|---|---|---|
| 开头 `system` / `developer` | `instructions`（按顺序拼接） | 只接受开头连续块；后续出现 400 |
| `user` / `assistant` | `input` 项数组（文本内容块） | 文本保序、角色/内容不丢 |
| assistant `tool_calls` | `function_call` 输出项 | P1；id/name/arguments 保真 |
| `role: 'tool'` | `function_call_output` 项 | P1；`tool_call_id` → `call_id` |
| `model` | `model` | 原样（网关校验合法性） |
| `max_tokens` | `max_output_tokens` | 映射；缺省/非法按 4.8.1 |
| `stream` | `stream` | 透传布尔 |
| `temperature` / `top_p` | 同名 | 仅给出时映射，按 Responses 规范校验 |
| `stop` | 无对应字段 | 带非空 `stop` 时 400（不静默丢弃） |
| `tools` / `tool_choice` | Responses 对应形状 | P1 |
| `response_format` | `text.format` | P1；未核实前拒绝 |
| 其他顶层字段 | 无 | 显式忽略清单之外 400 |

硬性约束：

- 永远不发送 `previous_response_id`、`conversation`、`background`；总是无状态独立请求，`store: false`。
- 不发送 `stream_options`。
- 响应 `model` 网关归一后按原值回填；缺失时使用请求的 `model`。

响应处理：

- 非流式（HTTP 200 也严格校验）：
  - `status === 'completed'`：提取 `output` 中的 `message` 文本 / `function_call`；有工具调用 `finish_reason: 'tool_calls'`，否则 `'stop'`。
  - `status === 'incomplete'`：`incomplete_details.reason === 'max_output_tokens'` → `length`；`'content_filter'` → `content_filter`；其他/缺失原因按固定失败。
  - `status === 'failed'` / `'cancelled'` / 顶层非空 `error` / 缺失或非法 `status` / 未知状态 / 未知 output item 类型：固定失败（502 类），绝不组装空成功 completion。
  - `output` 为空的 completed 按空文本完成（保留真实终态）；错误字段存在必须优先失败。
- 流式：解析 `response.*` SSE，未知/忽略事件不产出正文。
  - `response.created` / `response.in_progress` 等仅作状态忽略；
  - `response.output_text.delta` → `choices[0].delta.content`；
  - `response.output_item.added` / `response.function_call_arguments.delta` → `choices[0].delta.tool_calls[]`（P1；按 item 维护 id/name/arguments）；
  - `response.completed` → 按 `response.status` 走终态校验后输出终止 chunk（`finish_reason`、usage）再 `[DONE]`；
  - `response.failed` / `response.incomplete` / `error` / 非法终态 → 不补成功终止态；首内容前转 HTTP 非 2xx，已提交后按流中错误；
  - 未知事件忽略，不当文本；重复/缺失终止事件按非法流。

#### 4.8.3 `anthropic` 适配器（OpenAI Chat ⇄ Anthropic Messages）

请求映射：

| 输入（ST chat） | 输出（gateway messages） | 约束 |
|---|---|---|
| 开头 `system` / `developer` | 顶层 `system`（字符串或文本块，按顺序） | 只接受开头连续块；后续出现 400 |
| `user` / `assistant` | `messages`（仅 user/assistant） | 相邻同角色可合并为多 block 消息，保持内容顺序 |
| 文本内容 | `content` 字符串/文本块 | 不丢文本 |
| 图片 data URL | `image` block（base64 + media_type） | P1；仅核实后的 `data:` URL，http(s) 首期拒绝 |
| assistant `tool_calls` | `tool_use` block（id/name/input） | P1；arguments JSON 解析失败 400 |
| `role: 'tool'` | user 消息中的 `tool_result` block | P1；`tool_call_id` → `tool_use_id` |
| `model` | `model` | 原样 |
| `max_tokens` | `max_tokens` | Anthropic 必填；缺失/非法 400，不自造（ST 1.19.1 Custom 前端发送 `max_tokens`） |
| `temperature` / `top_p` | 同名 | Anthropic 范围更窄，越界 400；仅给出时映射 |
| `top_k` | 同名 | P1；ST Custom 前端不发送，出现时 P0 拒绝 |
| `stop` | `stop_sequences` | 字符串/数组归一；数量/元素校验；空数组省略 |
| `stream` | `stream` | 透传 |
| `tools` / `tool_choice` | Anthropic 工具形状 | P1；`parallel_tool_calls` 等未核实字段拒绝 |
| 其他顶层字段 | 无 | 显式忽略清单之外 400 |

响应处理：

- 非流式：校验 `content` 数组、`stop_reason`、`usage`，把 `text` / `tool_use`（P1）投影成 `chat.completion`，未知 block 类型不冒充文本；`stop_reason` 映射：
  - `end_turn` / `stop_sequence` → `stop`
  - `max_tokens` / `model_context_window_exceeded` → `length`
  - `tool_use` → `tool_calls`
  - `refusal` → `content_filter`
  - `pause_turn` → 固定失败（需要继续生成的暂停态，P0 不伪装完成；P1 评估续写）
  - 未知非空值 → 固定失败；缺失 `stop_reason` 按非法响应处理。
- 流式：
  - `message_start` 初始化 id/model/usage；`ping`/未知事件忽略；
  - `content_block_start`（text / tool_use / thinking）建立块状态；`thinking` 在 ST 字段未核实前不映射正文；
  - `content_block_delta`：`text_delta` → `delta.content`；`input_json_delta` → `delta.tool_calls[].function.arguments`（P1）；`thinking_delta` 不冒充正文；
  - `content_block_stop` 仅关闭块状态，不是流终止；
  - `message_delta`：`stop_reason` 可能为 null——null 不终止，只更新 usage；只记录非空 `stop_reason`；
  - `message_stop` 必须有来自 `message_delta` 的非空 `stop_reason` 并按上面映射输出终止 chunk；**没有可用 stop_reason 一律按失败**（即使已有内容/工具调用，也不得按 `stop` 收口）；
  - `error` 事件 → 错误终态，不追加 `[DONE]`。
- 网关已把部分内容策略拒绝归一为 HTTP 400 `upstream_rejected` 或带内错误帧；中继按错误处理，不依赖原生 `refusal`。

#### 4.8.4 usage 映射

- 目标 usage 字段固定 `prompt_tokens`、`completion_tokens`、`total_tokens`（整数、非负）；可选 details 仅在核实后透传，不伪造。
- Anthropic → chat：`prompt_tokens = input_tokens + cache_creation_input_tokens + cache_read_input_tokens`（缺失 cache 字段按 0，输入必须非负整数）；`completion_tokens = output_tokens`；`total_tokens = prompt_tokens + completion_tokens`。形态不符按非法响应处理。
- Responses → chat：`prompt_tokens = usage.input_tokens`，`completion_tokens = usage.output_tokens`，`total_tokens = usage.total_tokens`（缺失取前两者之和）；`input_tokens_details.cached_tokens` / `output_tokens_details.reasoning_tokens` 仅作可选 details 透传。
- 上游未提供 usage 时省略 usage 字段，不合成 0；提供但类型非法按非法响应处理。测试 fixture 固定断言每个映射（含 cache tokens）。

#### 4.8.5 分阶段能力矩阵

| 能力 | P0（首个可用版本） | P1（验证后开启） |
|---|---|---|
| 纯文本系统指令 + user/assistant，流式 + 非流式 | 必须 | — |
| temperature/top_p/输出上限/stop 校验与映射 | 必须 | — |
| anthropic `top_k` | ST Custom 前端不发送，出现即 400 | 核实来源与范围后再开 |
| 工具/函数调用 | 请求携带即固定 400 拒绝，不静默丢 | 映射 tools/tool_choice/tool_use/tool_result，补全量测试与流式 tool 参数状态机 |
| 图片（data URL） | 请求携带即 400 | 核实 gateway 与 ST 图片编码后开启 |
| reasoning/thinking（含 `reasoning_effort`/`verbosity`） | 不透传、不伪造；请求出现即固定 400 | 核实字段与 ST 解析后再开 |
| `response_format` / `stop`（Responses）/ `n>1` / `logit_bias` / `seed` / `logprobs` / `max_completion_tokens` | 固定 400 | 逐项核实 |
| 工具声明与网关工具准入 | 不触发工具声明路径（纯文本） | 开启后遵守网关工具准入策略 |

P0 目标是让只有 `anthropic` / `responses` 面的文本模型完成正常对话与流式输出；未验证能力不得由 UI 宣称支持。`anthropic` 可作为首个可交付面；`responses` 需网关已挂载且通过门控。**已知交互**：`docs/memory-retrieval.md` 经 ST Chat Completions 带 `tools` 发搜索请求，非 chat 面 P0 会 400；ST 函数工具、token 概率、多 swipe 与 B2 同样不支持，UI 确认前必须提示。

### 4.9 ST 设置写入、UI 与现有清理逻辑

沿用 v3 模型接入确认流程，不偷偷改 source：

1. 用户选择模型；多面模型展示将使用的面（例如 `anthropic`）。
2. **前置态检查**：非 chat 面只允许从空 Custom 配置或插件自有配置进入（§4.3）；若检测到第三方 URL 或非插件 `api_key_custom` 条目，阻止并提示用户先自行清空 Custom URL/凭据（插件不删除用户配置）；用户确认后才继续。
3. 确认弹窗写明将写入的 ST 设置（`custom_url`、`custom_model`、是否需要切换 Custom 源）与凭据种类（chat＝网关 key；非 chat＝relay credential）；说明非 chat 会删除 ST `api_key_custom` 中的插件自有旧网关 key/旧 relay 条目（信封保留网关 key 供切回 chat），且 P0 不支持工具/图片/reasoning/memory 检索、默认作者注/世界书 system 注入会 400、`custom_prompt_post_processing` 必须为 `NONE`；同时提示 ST 可能因设置或模型名附带 `seed`、`reasoning_effort`、`verbosity`、`logprobs`/`top_logprobs` 等字段，P0 会固定 400；用户确认后才写。
4. 写入顺序（沿用 v3 `persistSettings()`：原生 `saveSettings()` + 等待 `SETTINGS_UPDATED`；不确定/未确认时回滚或停止，不继续写凭据）：
   - **非 chat 面 `/apply-model` 仅 prepare**：UI 在改 `custom_url` 前调用 `POST /apply-model`（非 chat 只做 prepare），服务端在每用户目录锁内验证服务端求值的 face ∈ `VERIFIED_FACES`（`responses` 还需网关挂载门控）、中继已绑定固定端口、settings 可读、无自定义注入、`custom_prompt_post_processing` 未启用、前置态为空或插件自有；写入 `relay_ownership.pending`（目标 `base_url/face` 只来自服务端常量/求值，不接受请求字段）并确认落盘；**不校验当前 `custom_url` 等于目标**（此时尚未改设置），不写 `api_key_custom`。任一项不满足直接拒绝，UI 不得先改 `custom_url`。
   - UI 把 `oai_settings.custom_model` 设为模型名，`custom_url` 设为：
     - `chat`：`https://api.apercus.ai/v1`（既有行为）；
     - `anthropic`：`http://127.0.0.1:17861/anthropic/v1`；
     - `responses`：`http://127.0.0.1:17861/responses/v1`；
   - 调用 `persistSettings()`；保存不确定/失败时按 v3 规则恢复并停止（已写入的 pending 保留待修复或由清理路径处理，不继续写凭据）；
   - 保存成功后，非 chat 面统一调用 `POST /relay-sync` 完成提交：服务端核对 face ∈ `VERIFIED_FACES`（`responses` 需网关挂载）、settings `custom_model` 仍可见并声明该 face、当前 `custom_url` 等于 pending target（或 active base）、当前 `api_key_custom` 为空或插件自有且无 nonplugin 条目，按 §4.3 写入协议写 relay credential、清理 ST `api_key_custom` 中所有旧插件条目（含 chat 网关 key 与旧 relay）、确认只剩当前 active relay credential、更新 `relay_ownership.active` 并清除 pending；**`/relay-sync` 是 relay credential 唯一对外 HTTP 写路由与签发路径，启动阶段只做清理不签发**；chat 面仍走 `POST /apply-model` 写网关 key（并清理 relay 条目/撤销映射，要求 settings 可读且证明 chat 模式，否则 fail-closed）；**中继 bind 失败、settings 不可读或模式不明时，`/apply-model` 与 `/relay-sync` 对非 chat 均拒绝**；
   - **失败/不确定回滚**：不得把旧网关 key 写回仍指向中继的 `api_key_custom`；若旧值是插件网关 key，先确认 settings 可读、`custom_url` 已恢复网关 base 且无 `relay_ownership` 才能恢复，否则清除插件自有凭据/URL，或保留 pending 供启动与 `/relay-sync` 修复，同时 UI 禁用非 chat 面；P0 不修改/不删除用户自有 secret（清理枚举需要读取以识别归属）；settings 不可读时不得回落到旧放行逻辑；
   - 仅当用户确认切源时，才通过 ST 原生切换入口改 `chat_completion_source`。
5. **非 chat 面硬性拒绝用户自定义注入**：`custom_include_body`、`custom_exclude_body`、`custom_include_headers` 任一非空时，禁止应用/切换到非 chat 面（确认前提示阻止，`/apply-model`、`/relay-sync`、`/status` 设置检查都拒绝）；这些字段会覆盖 `stream`/`model`/`messages`/Authorization 等语义或造成 ST 与中继响应类型判断不一致。`custom_prompt_post_processing` 非 `NONE` 时同样拒绝/要求关闭（ST 服务端会重排 messages）。这些值也会随浏览器请求进入 ST 服务端（`custom_include_headers` 在 Authorization 合并之后覆盖）；设置检查只是前置，运行时由中继按最终请求体/响应形态 fail-closed 校验（错误凭据被覆盖则 401 不转发），残余见 §6.3。
6. 固定端口与 relay credential 同步：ST 设置保存固定回环端口 URL；服务端 `init()` 只做启动归属清理与归属撤销（不签发新凭据、不激活映射）；ST/插件重启后 UI 加载触发受保护的 `POST /relay-sync` 重新签发/同步；用户经插件可观测路径改成第三方 URL/值时立即撤销 relay 映射，不覆盖、不写入并禁用 relay 面。中继状态/可用面通过 `GET /status` 的 `relay` 字段发现（`{ base_url, faces, listening }`），不新增 `/relay-info`。ST 原生设置若在插件钩子之外被修改，服务端只在下次插件路由（含 `/status`）或重启清理时发现，不承诺同一时刻撤销。
7. 退出登录/失效清理：按 §4.3 归属规则清理插件拥有的 `api_key_custom`（网关 key 或活跃/旧 relay credential 条目）与插件写入的 relay `custom_url`；先撤销映射，再尝试原子清插件 relay URL（仅当 settings 可读且精确匹配插件目标；写失败不跳过后续步骤），再按归属删除插件条目并读回确认无插件条目残留；清理确认后才清除 `relay_ownership`，失败保留记录并 fail-closed；不把 ST 复活的历史网关 key 发往回环；用户自有配置保留。`/release-custom-key` 无条件撤销映射并清理插件自有条目，不只依赖保存的 URL 已变为第三方。
8. 浏览器侧：插件不写 `localStorage` / `sessionStorage`；`custom_url` 只含 loopback 地址与 face，不含 key/credential；插件流程不把敏感值放入前端状态。敏感值只在 ST 服务端 secret（v3 既有命名空间与 `api_key_custom`）与中继进程内存。relay credential 由 `/relay-sync` 经 ST SecretManager 写入，不经过浏览器/前端状态。**例外**：若部署把 ST `allowKeysExposure` 设为 `true`，ST 原生 `/api/secrets/view`/`/find` 可回显 secret 原值；部署前置必须保持默认 `false`（§6.2）。
9. 现有 v3 UI 清理逻辑（`isGatewayCustomTarget`、`isNonGatewayCustomUrl`、`cleanupCustomKey`、预设切换清理）必须把“插件自有的固定 relay URL + relay credential”识别为合法目标，不能在生成前/预设切换时误删 relay credential；当前 `isNonGatewayCustomUrl` 会把任何非 `api.apercus.ai` HTTPS 目标（包括 `127.0.0.1` 中继）判为非网关，实施时必须增加精确的插件自有 relay 目标分支。`OAI_PRESET_CHANGED_BEFORE` 触发清理时保存的设置仍是旧 relay URL，而预设即将切到第三方 URL：UI 必须在该钩子调用 `/release-custom-key` 并无条件撤销映射/清理插件条目，不能等保存 URL 变成第三方后才清理；生成前检查同样继续触发。非 chat 面禁用防截断分节（B2），不注入 `apercus_antitrunc*`。

### 4.10 状态与能力发现

- `GET /status` 的 `connected` 继续固定 `false`，`/status.protocols` 保持现有全 `false` 语义，不把适配器可用显示成“已接通”。
- `GET /status` 增加受登录态保护的 `relay` 字段（`{ base_url, faces, listening }`），返回固定中继 base 与**服务端求出的非 chat 可用 face 交集**（已落地/已验证且满足网关挂载门控的适配器 ∩ 中继可用；不包含 `chat`，不暴露内部常量名）；不新增 `/relay-info` 路由。UI 模型选择条件：`protocol_faces` 含 `chat` → `chat`；否则 `protocol_faces ∩ status.relay.faces`；不依赖 `/status.protocols`，也不单独读取 `VERIFIED_FACES`。chat 永远不因中继不可用而禁用。
- 模型目录仍只展示网关返回的协议面；目录展示不等于可连接；`/status` 返回字段如需变化另走 docs PR。

## 5. 错误处理

中继本地错误使用 OpenAI 风格错误信封（供 ST 解析）：`{ error: { code, message } }`，HTTP 状态与固定文案（`relay_*` code 名称已按 `docs/api/api.md` 登记）。上游状态映射如下（不读取/不回显上游正文；`Retry-After` 仅在网关给出且为安全数值时透传）：

| 场景 | 状态 | code（草案） | 说明 |
|---|---|---|---|
| 缺/坏 relay credential、无效/过期 | 401 | `relay_unauthorized` | 不请求上游 |
| 非 JSON/结构不合法/不支持语义字段 | 400 | `relay_invalid_request` | 固定中文文案，按能力类别说明，不回显上游 |
| 请求体超限 | 413 | `relay_payload_too_large` | 不解析 |
| 未知路径/方法/face、未启用/未挂载 face 或 face 与绑定归属不符 | 404 | `relay_not_found` | 与未知路由同形，不读体 |
| 中继并发上限 | 503 | `relay_busy` | 固定文案，短可重试；不排队 |
| 上游 400 | 400 | `relay_upstream_rejected` | 固定文案（含上游参数/内容拒绝归一） |
| 上游 401 | 401 | `relay_upstream_unauthorized` | 可触发绑定 key 刷新，但不重发本次请求；ST 流式路径可能显示为 400 |
| 上游 403 | 403 | `relay_upstream_forbidden` | 固定文案（额度/权限拒绝） |
| 上游 404 | 404 | `relay_model_unavailable` | 固定文案（模型不存在/不可用/no_channel） |
| 上游 408/504 | 504 | `relay_upstream_timeout` | 固定文案 |
| 上游 413 | 413 | `relay_upstream_too_large` | 固定文案 |
| 上游 422 | 422 | `relay_upstream_invalid` | 固定文案（含 `quota_amount_invalid` 等） |
| 上游 429 | 429 | `relay_rate_limited` | 固定文案；安全数值型 Retry-After |
| 上游 5xx / 网络错误 | 502/503 | `relay_upstream_unavailable` | 固定文案；取消/断连不重试 |
| 上游 2xx 但形态非法/缺失必填/非流式 200 失败体 | 502 | `relay_upstream_invalid_response` | 含 Responses 非流式 `response.failed` 等直通残余；绝不伪装成功 |
| 流已开始后的上游错误/断流 | 已提交 200 | `relay_stream_failed`（带内错误帧） | 不追加 `[DONE]`；ST 1.19.1 可能仍展示部分输出（§4.6/§6.3），不宣称修复 ST 限制 |

上游成功响应只回传协议规定内容（流式 `text/event-stream`）；不向 ST 回传上游响应头（除必要的 `Content-Type`）。所有错误路径不携带 key、relay credential、Authorization、上游错误原文。

## 6. 安全边界、部署前置与已知残余

### 6.1 安全边界

- 目标固定：中继只访问 `https://api.apercus.ai` + 固定路径（`/v1/responses`、`/v1/messages`）；模型列表只访问 `https://gateway.apercus.ai/api/plugin/me/models`；无 URL/主机/端口参数；不跟随重定向。
- 回环隔离：只 bind `127.0.0.1`；固定编译期端口且无备用端口；Host 精确校验；拒绝浏览器来源头（`Origin`、`Sec-Fetch-*`）；不设 CORS；响应加 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。
- 凭据：chat 面按 v3 在 `api_key_custom` active 条目持有网关 key；进入非 chat 时删除 ST `api_key_custom` 中所有插件自有网关 key 条目（信封保留网关 key），`relay_ownership` 只存指纹，raw relay credential 只存 ST `api_key_custom` active 条目。**清理确认后的稳定态**：active 与其余插件条目只允许是当前进程 relay credential（旧 relay 在轮换后删除）；非 chat 网关 key 只在 ST 服务端绑定信封/内存中，不进入 ST Custom 源 secret、不进入 loopback 请求/响应/日志/错误体；上游只接收网关 key。ST Custom secret 写入只走服务端 `/apply-model`（chat 网关 key）、`POST /relay-sync`（relay credential）与清理路径，插件流程不向浏览器回显（ST `allowKeysExposure` 例外见下）。**非稳定态**（persist→`/relay-sync` 窗口、清理/读回失败、非插件条目由用户手动加入等）可能使回环/被占端口收到插件网关 key 或用户 key，见 §6.3，不作“任何时刻绝不暴露”的绝对保证。
- `relay credential` 权限边界：它不是网关凭据，不能直接请求 `api.apercus.ai`；但持有它可通过回环中继以绑定用户网关 key 发起模型调用，是受保护的本地 bearer 能力，不能宣称“不能访问数据面”。
- `secret_id` 约束：P0 非 chat 前置态禁止非插件 `api_key_custom` 条目；进入非 chat 及每次轮换后清理插件旧条目并校验只剩当前 active relay credential。**仅在清理确认成功的不变量下**，ST 1.19 请求体 `secret_id` 才无法选中历史网关 key/旧 relay 条目；清理失败、部分写或用户手动添加非插件条目会重新引入可选条目，按 §6.3 残余处理。
- 请求体/响应体：有界读；流式不整包缓存；非流式响应有界；错误不回显上游正文/头；不持久化。中继自身不记录请求/响应内容；ST 自身会以 `console.debug` 记录 Custom 请求体/非流式响应（默认 DEBUG，§1.3），不在中继控制范围。
- 身份：中继凭 relay credential 解析到当前绑定并固定快照/复核世代；插件正常路由只从 `req.user.directories` 取身份；启动清理通过 ST users 模块 `getUserDirectoriesList()` 逐用户按精确归属处理；不回落默认用户；多用户依赖 ST `enableUserAccounts`。
- 不假装成功：不支持字段固定 400；适配器未核实面不可选，且服务端拒绝未验证/未挂载 face；失败/非法响应（含 HTTP 200 失败体）固定错误；不自动换面/重试；流中错误按 ST 兼容限制如实记录。
- 本地威胁模型：同一 OS 用户下的本地进程本就可读取 ST 配置/secret；中继不扩大该边界。**但 ST 自定义源本身信任请求体 `custom_url` 与 `secret_id`**：同源脚本/XSS/恶意扩展/拿到认证与 CSRF 的客户端可让 ST 服务端把当前 `api_key_custom`（chat 面为网关 key，非 chat 面为 relay credential）带到任意 URL；`/apply-model` 的 settings 检查无法阻止。该暴露是 ST Custom 源/v3 固有行为，只能靠可信本机/认证反代 + `hostWhitelist` + CSRF 前置降低。`allowKeysExposure: true` 时 ST 原生 secrets 查看接口还会把 secret 原值交给已登录浏览器，部署必须保持关闭。

### 6.2 部署前置（Phase 0 起硬性，不满足不得启用非 chat）

- ST 必须启用访问认证（ST 用户账号或可信认证反向代理），不得在未认证的本地/LAN/公网暴露 `/api/backends/chat-completions/generate`、插件路由与 CSRF token；`hostWhitelist` 仅允许可信主机；CSRF 保持启用；SillyTavern 只部署在可信本机或认证反代之后。默认 `enableUserAccounts: false` 时只有共享默认用户目录/凭据，不能宣称多用户隔离；反代单 principal 不能替代 ST 用户边界。
- ST `requestProxy.enabled: true` 时，`127.0.0.1`（及 `localhost`）必须列入 `requestProxy.bypass`，否则 ST 服务端发往中继的请求可能经代理送出 relay credential/正文；插件无法覆盖 ST 全局 Agent。**该项与下一项是部署前置人工检查单与真实 ST 门控项**：插件代码不读取 ST `config.yaml`、不依赖未文档化配置模块，也不以无法确认的配置自动放行；未确认满足不得启用非 chat 面。
- ST `privateAddressWhitelist.enabled: true` 时，`allowedRanges` 必须保留 `127.0.0.0/8`（默认包含）；否则 ST 服务端到中继的 fetch 会被拦。同样由部署检查单与真实 ST 门控确认。
- ST `allowKeysExposure` 必须保持默认 `false`；为 `true` 时 ST 原生 `/api/secrets/view` 与 `/api/secrets/find` 可把 `api_key_custom`（含 relay credential）及 `apercus_gateway` 信封原值返回给已登录浏览器，插件流程无法阻止。由部署检查单与真实 ST 门控确认；若开启则“浏览器不接触 raw 凭据”不成立，不得启用非 chat。
- ST 日志：默认 `logging.minLogLevel: 0`（DEBUG）下 ST 自身会 `console.debug` 记录 Custom `requestBody`/非流式响应（prompt/回复内容，不含 Authorization 头）；部署应调高日志级别或限制日志访问，门控记录实际配置。
- 固定端口方案要求同机只有一个 ST 实例启用非 chat 面；多实例/端口被占时 fail-closed，不换端口。
- Gateway 仓库 `POST /v1/responses` 必须已挂载并有可用目标模型，才能启用 responses 面；当前契约（v1.30 契约先行、实现批未挂载，未部署前 `/v1/responses` 返回 404）下仅 anthropic 可作为首个 P0 面。

### 6.3 已知限制与残余风险

- **流中错误呈现受 ST 限制**：200 提交后 ST 会吞掉流内 error 帧异常并可能保存部分输出；中继只能避免 200 前可预知错误、避免非法响应被当成功，不能在不修改 ST 的前提下保证流中失败一定显示为失败。真实 ST 冒烟必须先验证这一点再启用非 chat 面。
- **固定端口被抢占、清理窗口与用户添加条目**：插件绑定固定回环端口失败时非 chat 面 fail-closed，不换端口；启动清理按 §4.3 归属规则，先原子清插件 relay URL（仅 settings 可读且精确匹配时），再删插件条目并读回校验。清理失败/旧标签页仍发请求时，被占端口可能收到请求正文与已失效旧 relay credential；在 persist→`/relay-sync` 窗口、清理/读回失败或 ST `deleteSecret` 复活历史网关 key 时，还可能收到插件网关 key（无法在本机文件写入失败时由插件单方面阻止）。若用户绕过前置或在非 chat 期间手动添加非插件条目，即使 settings URL 已清，旧标签页仍可携带请求体 `custom_url` 让 ST 把该 active 用户 key 发往回环；清理不删该条目但会清插件 relay URL 并禁用非 chat。**因此 P0 的结论不是“永远不泄露用户 key”，而是仅在清理确认且用户未添加非插件条目的稳态下不保留用户 key**；端口被占时该残余由可信本机/部署前置和用户行为约束承担。进程重启后启动清理移除上一进程 relay credential（不签发新凭据），后续进程不接受旧凭据，需经 `/relay-sync` 重新签发。
- **ST 信任请求体 `custom_url` / `secret_id` 与 ST secret 历史**：ST `/generate` 用浏览器提交的 `custom_url` 决定发送目标，并按 `secret_id` 选条目。同源脚本、XSS、恶意扩展或拿到认证与 CSRF 的客户端可把 chat 面的网关 key（或非 chat 面的 relay credential）重定向到任意 URL；`/apply-model` 校验 settings 不能防止。ST 1.19 `/generate` 支持请求体 `secret_id` 选择 inactive 条目；设计通过进入非 chat 删除插件网关 key、每次轮换删除旧插件 relay 条目、P0 拒绝非插件条目来消除历史条目选中风险，但该保证**仅在清理确认成功后成立**：清理失败、部分写或用户手动添加非插件 `api_key_custom` 条目时，ST 仍可能把空串/旧 relay 凭据/插件旧网关 key/用户自加条目发给中继；中继按 relay credential 校验拒绝（401），端口被占时仍有请求正文/该条目泄露残余。若该威胁在范围内，需把 chat 也移入中继（D2）或推动 ST 侧 allowlist。
- **ST `allowKeysExposure` / ST 日志**：ST `allowKeysExposure: true` 时原生 `/api/secrets/view`、`/find` 会回显 `api_key_custom` 与 `apercus_gateway` 原值；部署前置必须保持关闭（§6.2），否则“浏览器不接触 raw 凭据”不成立。ST Custom 分支默认 DEBUG 日志会 `console.debug` 记录 requestBody 与非流式响应（prompt/回复内容，不含 Authorization 头）；中继自身不记录，但无法消除 ST 日志，需调高日志级别/限制日志访问。
- **ST `settings.json` 服务端写入边界**：清理插件 relay URL 需要插件服务端原子读-改-写 ST `settings.json`（保留无关字段、只匹配精确自有目标），这是新增写面；settings 写失败不得跳过撤销映射与删除插件 secret，清 URL 不能作为唯一防线（ST 缓存前端设置可能回写文件）。ST 原生设置在插件钩子外被修改时，服务端只能在下一次插件路由（含 `/status`）或启动清理发现，不能承诺同一时刻撤销；UI 在 `OAI_PRESET_CHANGED_BEFORE`（保存 URL 仍是旧 relay 目标）与生成前持续触发 `/release-custom-key` 清理。
- **ST 请求代理/私有地址与认证配置**：`requestProxy.enabled` 未 bypass loopback 或 `privateAddressWhitelist` 删除 loopback 时，中继不可用或存在外发风险；ST 未启用认证/可信反代、hostWhitelist 过宽或 CSRF 关闭时，上述 `custom_url` 暴露可被未认证客户端利用。均为 Phase 0 硬前置。
- **ST 自定义注入与模型名条件字段**：`custom_include_body`/`custom_exclude_body`/`custom_include_headers` 非空时禁止非 chat 面；用户绕过 UI、旧标签页或预设仍可让这些字段随请求进入 ST 服务端——`custom_include_headers` 可覆盖 Authorization（凭据不匹配即 401 fail-closed，不转发），`custom_include_body`/`custom_exclude_body` 可改 `stream`/`model`/`messages` 等语义，中继按最终请求体与响应类型校验拒绝非法组合，但仍可能有语义偏差。ST 还可能按设置/模型名自动附带 `seed`（`settings.seed >= 0`）、`reasoning_effort`（模型命中 ST 列表或 Custom `koboldcpp/`）、`verbosity`（模型匹配 `gpt-5*`/`gpt-6-astra`）、`logprobs`/`top_logprobs`；P0 适配器对这些非空字段固定 400，确认弹窗提示、测试与真实 ST 门控必须覆盖这些分支，用户需关闭对应设置或避免命中模型名。
- **system 注入与 ST 默认功能**：作者注/世界书 depth 注入默认 role 为 system，Custom 源原样透传；P0 只接受开头连续 system/developer，因此这类默认配置会 400。非 chat 设置检查要求 `custom_prompt_post_processing` 为 `NONE`，确认弹窗和门控清单必须覆盖该场景；用户需把注入角色改为 user/assistant 或关闭相关注入；P0 不静默改写消息作用域。
- **能力差距与交互**：非 chat 面 P0 不支持工具调用、图片、reasoning、Responses `stop`、`n>1`、JSON schema、多 swipe、B2、token 概率；`docs/memory-retrieval.md` 的召回搜索在非 chat 面因 Custom URL 指向中继目标而不发出计数或生成请求（仅经本地 `/memory/metadata` 按请求失败归 `empty`，不把 relay credential 发往网关），中继本身也不支持带 `tools` 的请求（400）；`/plan` 仍只走 chat；上下文/token 计数仍为 ST 估算，不等同网关计费 usage。
- **第三方配置与首次接入**：P0 仅支持空 Custom 配置或插件自有配置；已有第三方 Custom URL/key 的用户需自行清空后再接入非 chat；第三方直接切换留待 P1 评估，不默默覆盖或删除用户配置。
- **无自动重试与协议回退**：中继不重试上游；网关 429/5xx 后由 ST/用户自身策略重试；不自动切换 face。
- **曲线兼容性**：各适配器只承诺测试覆盖的字段/事件；上游/网关新增事件类型或字段默认忽略/拒绝，不在未核实前透传。
- **ST 版本**：本稿做 1.19.1 源码核对与既有 1.17.0 结论复用，未加载运行；不得写支持未实测版本。

## 7. 插件内部契约变更（已在本地分支登记）

以下为设计阶段列出的变更清单；已按该清单在本地分支更新 `docs/api/api.md` 与 `docs/api/api-changelog.md`（当前 v0.24+，尚未合入 main），原「待 docs PR」状态已完成：

1. 现有受保护 `GET /status` 增加可选 `relay` 字段（`{ base_url, faces, listening }`，已按契约登记）；`faces` 为服务端求出的**非 chat** 已验证/已挂载适配器与中继可用性的交集（不含 `chat`），不返回网关 key、relay credential、绑定凭据或指纹。不新增 `/relay-info`；`/status.protocols` 维持现状。
2. 新增受保护的 `POST /relay-sync`：必须执行 ST 登录态、`assertAllowedHost` 与 `assertSameOrigin`（与其他写路由一致，不只依赖 ST CSRF）；是 relay credential 唯一对外 HTTP 写路由与签发路径。服务端按模型可见面求值 face/target ∈ `VERIFIED_FACES`（`responses` 需网关挂载门控），从编译期常量与已落盘 pending/active 生成 `base_url/face`，不接受请求体 URL/face/凭据；按 §4.3 校验绑定存在、settings 可读且 `custom_model` 仍可见并声明该 pending face（prepare 后变更则拒绝）、`custom_url` 精确等于 pending target/active base、active `api_key_custom` 为空或插件自有且无非插件条目后，走 pending 落盘、新铸 credential、secret 后写并读回、清理所有其他插件条目并读回、更新 active 指纹、确认后激活内存映射的顺序；重复调用已一致则幂等，否则原子替换每绑定唯一活跃映射、旧 token 立即失效；并发按用户锁串行；响应不回显凭据；不匹配/模式不明/未验证 face 拒绝且不写；partial/失败撤销旧映射、保留 pending 供清理/重试，不激活新映射。
3. `POST /apply-model`：非 chat 面仅做 prepare——服务端经当前绑定 `login_credential` 调 `/api/plugin/me/models`（或严格校验短期缓存）核对 `model` 可见及 `protocol_faces`，再从模型可见面 ∩ `VERIFIED_FACES` ∩ 中继可用面（`responses` 加网关挂载门控）求值 face，验证中继已绑定、settings 可读、无自定义注入、`custom_prompt_post_processing` 未启用、前置态为空或插件自有、不存在未清理的旧 `pending`（有则拒绝），模型查询/解析失败 fail-closed；`base_url/face` 只来自服务端常量/求值，不接受请求方 URL/face；写 `relay_ownership.pending`，不写 `api_key_custom`，不校验当前 URL 等于目标。第三方 URL/非插件 secret 条目或无非 chat 已启用 face 时直接拒绝；UI 持久化 URL 后统一调 `/relay-sync` 提交。chat 面 `/apply-model` 写网关 key（并删除 relay 条目/撤销映射）前必须 settings 可读且证明 chat 网关模式（`custom_url` 精确等于网关 base、无 `relay_ownership`）；settings 不可读/模式不明/中继未绑定成功一律 fail-closed，不再沿用 v3 `readCustomUrl() === null` 放行。清理结果按操作 postcondition 校验（见 §4.3），不要求 no-write 清理路径 active 等于网关 key。
4. 绑定信封扩展单一 `relay_ownership` 记录（schema/字段名/历史上限已按契约登记）：`base_url/face`、`active`（relay credential SHA-256 指纹）、可选 `pending`（`target_base_url/face`、可选 `new_fingerprint`）、可选 `history`（历史 relay 指纹）；**raw relay credential 只允许存 ST `api_key_custom` active 条目，信封只存指纹，不存明文**；`custom_keys` 仍仅管理 chat 网关 key（raw 值、≤8）。`binding-store.js` 的 parse/serialize 与 `secrets-binding.js` 的归属清理、按指纹/条目 id 删除、写入读回校验、`refreshKey`、`retryCustomSync` 同步适配；**所有信封重序列化路径（`backfillAuthGeneration`、`writeBinding`、`refreshKey`、`writeCustomSourceKey` 及回滚）必须保留既有 `relay_ownership`**；`writeBinding` 同账号同 key 重连保留，换账号/换 key 先按旧信封清理插件网关 key 与 relay 条目、新信封不继承；active/pending 并存按 URL 精确匹配决定当前归属，URL 均不匹配按 stale 清理；启动清理只把旧指纹用于识别/删除，不签发新凭据、不激活历史或失败写入的凭据；用户自有值绝不触碰、不持久化。
5. `GET /status` 探活、Custom 同步、`/apply-model`、`refreshKey`、`retryCustomSync`、`/release-custom-key`、`/logout` 与失效清理按 §4.3 的统一 `relay_ownership` + `custom_keys` 归属规则识别插件自有 Custom URL/值，并按 §4.3 操作 postcondition 读回校验：非 chat 删除插件自有网关 key 与旧 relay 条目、确认只剩当前 active relay credential；chat/清理路径不要求 active == 网关 key；任何 gateway-key 写入（含 chat `/apply-model`、`refreshKey`/`retryCustomSync`）要求 settings 可读且证明 chat 模式，否则 fail-closed；`/release-custom-key` 无条件撤销映射并清理插件自有条目（仅 URL 精确匹配插件 relay 目标时清 URL）；`settings.json` 服务端写入需原子读-改-写保留无关字段，写失败仍继续撤销/删 secret；保留用户第三方 URL/值不动；`/status.protocols` 维持现状。
6. 模型可选择条件：`protocol_faces` 含 `chat` → `chat`；否则 `protocol_faces ∩ status.relay.faces`（`status.relay.faces` 仅非 chat 已验证/已挂载且中继可用的面）；chat 不依赖中继。UI 不单独读取 `VERIFIED_FACES`；未落地/未验证面仍禁用；服务端在 `/apply-model`、`/relay-sync`、中继路由强制同一门控；不改变“selectable ≠ connectable”。
7. 新增中继端点族（非 ST 插件路由，不挂 `/api/plugins`，不写入插件内部 API 路由表；在 README/DEPLOYMENT/设计稿说明）：`POST /<face>/v1/chat/completions`、`GET /<face>/v1/models`，仅 `127.0.0.1` 固定编译期端口；仅接受 `VERIFIED_FACES` 内且满足网关挂载门控的 face；中继模型列表调用 `https://gateway.apercus.ai/api/plugin/me/models`，不新增数据面目录路径。
8. **Phase 0 硬边界修订（先于实现）**：`AGENTS.md` 除规则 3/4 外，规则 1 的“凭据来源”口径、「固定目标」「身份」「协议声明」及规则 4 信封字段表均需修订。建议替换要点（具体条文在 docs PR 定稿）：
   - 规则 1/3：明确 carve-out——relay credential 是插件服务端生成的本地回环 bearer 凭据，不是 Pass/网关登录凭据，不来自也不替代网关授权/交付契约，不能直接认证网关数据面；持有者可通过中继以绑定网关 key 调用模型。仅由服务端经 `/relay-sync` 写入 ST `api_key_custom`，启动阶段只做清理不签发，插件流程不写入浏览器/前端状态/日志/响应；不是手填/共享/替代网关 key 方案（部署须保持 ST `allowKeysExposure: false`，否则 ST 原生 view/find 可回显）。
   - 规则 4：允许 raw relay credential 持久化在 ST `api_key_custom`（服务端以 active 条目写入，旧条目按 §4.3 清理），信封 `apercus_gateway` 只存 SHA-256 指纹；信封封闭字段表明确列出 `version`、`login_credential`、`key`、`username`、可选 `custom_keys`、`auth_generation`、`relay_ownership`，未知键解析失败；`custom_keys` 仍只管理 chat 网关 key；进入非 chat 时删除 ST `api_key_custom` 中插件自有网关 key 条目（信封保留网关 key 供切回 chat）；不持久化/不删除用户自有 secret；写入/清理均 fail-closed。
   - 固定目标：数据面增加 `/v1/responses`、`/v1/messages`；同时把固定回环监听地址/端口与 relay 目标 URL 纳入编译期常量固定目标，请求方不可覆盖；出站仍只允许 `https://api.apercus.ai` / `https://gateway.apercus.ai`。
   - 身份：插件正常路由只从 `req.user.directories` 取身份；本地回环中继以 relay credential 解析到当前用户绑定并固定快照/复核世代；启动清理通过 ST users 模块逐用户按精确归属处理；不回落默认用户、不用共享凭据。
   - 协议声明：服务端与 UI 都强制 `VERIFIED_FACES`/网关挂载门控，不只隐藏 UI；原生适配器落地前 anthropic/responses 保持禁用；`chat` 为既有可用面；`responses` 还需网关挂载并通过真实 ST 门控；不得把目录展示/状态 200 当作可连接。
   - 写面与部署前置：新增服务端对 ST `settings.json` 的原子读-改-写（仅清精确匹配的插件 relay URL、保留无关配置，失败不跳过撤销/删 secret）；部署前置包含 `allowKeysExposure: false`、ST 日志级别/访问控制、认证/反代/hostWhitelist/CSRF、`requestProxy.bypass`、私有地址白名单；写入均 fail-closed。
   - 顺序：先提交并合入 `AGENTS.md` 修订，再提交本节 1–7 的插件内部契约 docs PR；两者都合入后才能进入实现。
9. 相关 README / DEPLOYMENT 边界文字（“原生适配未落地”、部署前置 requestProxy/privateAddressWhitelist/enableUserAccounts/ST 认证与 hostWhitelist/CSRF/`allowKeysExposure: false`/ST 日志、固定端口与启动清理、settings.json 原子写、relay credential 归属与能力边界、secret_id 清理残余、ST 字段注入、responses 网关依赖、门控记录）在实现与验证完成后再更新，设计稿阶段不改。

网关侧无新增端点、字段、错误码或权限；但 `responses` 面启用依赖 Gateway 仓库实际挂载 `POST /v1/responses`，需跨仓库确认。

## 8. 分期实施与验证

### 阶段 0：确认、契约与部署前置

- 先提交 `AGENTS.md` 硬边界修订（§7.8，覆盖规则 1 的 relay credential carve-out、规则 3/4、固定目标含回环监听/目标、身份、协议声明、信封封闭字段表含 `auth_generation`、settings.json 写面与部署前置），再提交插件内部契约 docs PR（§7 的 1–7 项）；两项合入后再进入实现。实现基于 `main`（`4471f20`）新开功能分支并合并后续 `main`（`86a9484`，含 #16），不在旧 `84b41e2` 骨架上重复造连接层。
- 确认部署前置检查单（ST 访问认证/可信反代、`hostWhitelist`、CSRF、`requestProxy.bypass` 含 loopback、私有地址白名单含 loopback、`allowKeysExposure: false`、ST 日志级别/日志访问、`enableUserAccounts`）；`requestProxy`/私有地址/`allowKeysExposure`/日志项不写配置探测代码，按 §6.2 作为人工检查与真实 ST 门控项。
- 与 Gateway 仓库核对 `POST /v1/responses` 是否已挂载并有目标模型；当前最新 `main` 为 v1.30 契约先行、实现批未挂载（未部署前返回 404），未挂载时阶段 1B 首个可交付面为 `anthropic`，responses 保持禁用并记录跨仓库依赖。
- **真实 ST 门控执行约定**：由用户/维护者在隔离 ST 实例执行（agent 不修改用户 ST 安装；仅当用户明确指定测试实例并授权时按授权执行）；结果记录到 `docs/three-protocol-send-st-gate.md`（文件名实现时定稿）；代码使用单一编译期常量 `VERIFIED_FACES`（初始为空），只有已记录通过的 face 才加入，未通过/未验证 face 在 **UI 与服务端** 都不可用。**门控启动方式**：在隔离门控分支/测试构建中临时把待测 face 放入 `VERIFIED_FACES` 以完成端到端验证（仅改编译期常量，不支持运行期参数/环境变量/请求覆盖，该临时值不得合入主分支）；门控通过并记录后，正式 PR 才把已通过 face 加入 `VERIFIED_FACES`。

### 阶段 1A：中继骨架、传输与归属引擎

- `server/relay/`：固定端口 HTTP 服务、启动归属清理（只清理与归属撤销，不签发新凭据）、准入校验（先校验 credential 再读体）、服务端 face/绑定归属与网关挂载门控、relay credential 解析/绑定快照/世代复核、固定上游 fetch、有界读取、`node:stream` 背压转发与 abort 传播、并发上限、错误映射、`init()` / `exit()` 生命周期；运行时监听失败撤销全部映射。
- `relay_ownership` 单一记录与写入协议：`active`/`pending`/`history` 指纹状态机、`POST /relay-sync`（`assertAllowedHost` + `assertSameOrigin`）、`GET /status` 的 `relay` 字段、启动/失效清理、按指纹/条目 id 删除、现有 `secrets-binding` / `binding-store` 归属/按操作读回校验/`refreshKey` / `retryCustomSync` / `writeBinding` / `backfillAuthGeneration` / `writeCustomSourceKey` 适配（全部重序列化保留 `relay_ownership`）；`settings.json` 原子读-改-写 helpers；非 chat 自定义注入/后处理拒绝；离开 relay 目标撤销映射；`/release-custom-key` 无条件撤销/清理。
- 测试（`node:test`，无外部依赖/无真实网关）：
  - 准入矩阵：Host/Origin/Sec-Fetch/方法/路径/Content-Type/坏/过期 credential 先拒绝且不读体、体超限 413；`GET /<face>/v1/models` 接受无体且无 `Content-Type`；未验证/未挂载 face 与未知路径同形 404；路径 face 与 credential 绑定 face 不一致拒绝；credential 验证后发生 logout/rebind/轮换世代变化时旧快照被拒（不使用新绑定 key）；
  - 服务端 face/目标强制：绕过 UI 直接调 `/apply-model`、`/relay-sync` 或构造未验证 face 的 pending 均被拒；请求体/请求参数中的 URL/face 不生效；`responses` 在网关挂载门控关闭时服务端拒绝；`/apply-model` 后修改 `custom_model`/目录移除模型导致 `/relay-sync` 拒绝并保留 pending 待清理；`/relay-sync` 缺 Host/同源闸拒绝（即使绕过 ST CSRF）；
  - 上游 URL/路径/头必须为固定值，重定向拒绝，错误正文不回显，credential/key 不出现在响应/日志对象；不自动重试；客户端断开 abort 上游；并发上限、非流式响应上限；中继自身不日志请求内容；
  - 生命周期/归属：监听失败不换端口、不影响 chat 路由；启动清理按 §4.3 精确归属，先原子清 URL 再删插件条目并读回；bind 失败/旧标签页/预设恢复/多实例同机；exit 有界关闭；运行时监听失败撤销映射；`GET /status` 的 `relay` 字段仅受认证访问、`faces` 只含非 chat 可用 face 且不含凭据；
  - 模式与 fail-closed：settings 不可读/`null`/无 URL 时 chat `/apply-model`、`refreshKey`、`retryCustomSync` 均不写网关 key；存在 active/pending `relay_ownership` 时绝不写网关 key；chat 正常模式写 key 读回正确；relay 模式保留 active relay credential；
  - 信封保持与恢复：`backfillAuthGeneration`、`writeBinding`（同账号同 key 与换账号/换 key）、`refreshKey`、`writeCustomSourceKey`/回滚均不丢 `relay_ownership`；换账号/换 key 清旧插件条目且新信封不继承；active/pending 并存按 URL 匹配归属；active URL 匹配但 active 条目为空/网关 key/非插件值分支分别处理；启动清理不签发新凭据、不激活 `pending.new_fingerprint`/历史/失败写入凭据，仅按归属清理；
  - 前置态：空 Custom 配置/插件自有配置可进入；第三方 URL 或非插件 `api_key_custom` 条目被拒绝且不被修改/删除；`/apply-model` prepare 不要求 URL 等于目标、不写 secret；
  - `secret_id` 与 postcondition：进入非 chat 删除插件网关 key 条目；每次 `/relay-sync` 后 `api_key_custom` 只剩当前 active relay credential（无 inactive 插件条目）；旧 `secret_id` 选中缺失/旧条目得到空/旧 relay 凭据并被 401；ST `deleteSecret` 复活行为被按操作读回校验捕获并 fail-closed；logout/rebind/release 的 postcondition 是插件条目消失（不要求 active == 网关 key），用户非插件条目保留；非插件条目复活为 active 时被识别；
  - 清理/离开中继：`/release-custom-key` 在保存 URL 仍为旧 relay 目标（预设即将切换前）时无条件撤销映射并清插件条目；仅精确匹配目标时原子清 URL；settings 写失败仍撤销/删除；原生设置外部修改在下次插件路由/启动清理发现并清理；
  - 崩溃窗口：写 URL 后、写 relay credential 前中断（`relay_ownership.pending`），以及写 secret 时失败/崩溃，启动清理按 settings/归属清理（不签发/不补写），旧网关 key 不发给非插件端口，用户重新经 `/relay-sync` 接入；
  - `/relay-sync` 重复调用幂等/轮换：已一致不重写 secret；新 token 激活后旧 token 立即 401；并发调用串行；任一失败撤销旧映射且不激活新映射；离开 relay 目标立即撤销映射；
  - 启动清理：`init()` 只做归属清理与归属撤销，不依赖 UI 加载、不签发新凭据；清理失败 fail-closed；`/apply-model` prepare 在 bind 失败、settings 不可读、后处理启用、凭据不匹配、face 未验证/未挂载时拒绝非 chat，且不先写 `custom_url`。

### 阶段 1B：P0 适配器 + UI 接入 + 真实 ST 门控

- `anthropic` 适配器：文本消息、开头 system/developer、stream/non-stream、`max_tokens`、temperature/top_p/stop 校验、usage、终态映射（无 `stop_reason`/`pause_turn` fail-closed）；不支持字段固定 400。
- `responses` 适配器：无状态 chat ↔ responses 请求/响应/流式事件；强制不发送被禁会话字段与 `store:false`；校验非流式 200 failed/incomplete/错误体；仅当 Gateway `/v1/responses` 已挂载后参与门控。
- UI 设置接入：模型选择（`protocol_faces` 含 `chat` → `chat`；否则 `protocol_faces ∩ status.relay.faces`，chat 不依赖中继）、`/apply-model` prepare（服务端求值 face）→ `persistSettings()` → `/relay-sync` 提交流程、第三方配置阻止提示、清理/预设切换（`OAI_PRESET_CHANGED_BEFORE` 无条件触发 `/release-custom-key`）/`isNonGatewayCustomUrl` relay 分支、自定义注入与 `custom_prompt_post_processing` 拒绝、工具/memory/系统注入/seed/reasoning/verbosity 风险提示、非 chat B2 禁用；固定端口/凭据逻辑复用；生成前/预设切换清理不误删 relay credential。
- 测试（`node:test` fixture/stub）：
  - 两适配器请求/响应翻译 fixture、usage 映射、终态状态机（含 Anthropic null stop_reason/pause_turn fail-closed）、SSE 分块边界（UTF-8 跨 chunk、CRLF、多 data 行、事件拆分、abort、错误事件、ping）；
  - 不支持字段 fail-closed（含 `top_k`/`seed`/`reasoning_effort`/`verbosity`/`max_completion_tokens`、condition model-name/seed 设置分支）；`GET /<face>/v1/models` 按 face 过滤且 GET 无 Content-Type；UI 前置态（空/插件自有/第三方拒绝）、chat 在中继不可用时仍可选、非 chat 仅取 `status.relay.faces`、prepare/persist/`/relay-sync`/清理回滚集成、settings 不可读 fail-closed、`secret_id` 旧条目、system 注入与 `custom_prompt_post_processing` 检查、预设前清理在保存 URL 仍为 relay 时的无条件撤销。
- **P0 真实 ST 门控（启用任一非 chat 面前必须通过）**：在隔离 ST 测试实例（实际可用版本，如 1.19.1；必要时另测 1.17.0；记录实际核对版本）对已挂载且有目标模型的 face 逐 face 验证：Custom 源到中继的 `GET /models` 连接检查、流式/非流式生成、停止/取消、**流中错误/断流在 ST 中的真实表现**、设置保存回滚、重启/启动清理/`/relay-sync` 幂等同步、离开中继撤销映射（含预设切换前保存 URL 仍为旧 relay 的场景）、`secret_id` 旧条目/非插件条目场景、默认作者注/世界书 system 注入的 400 行为、`custom_prompt_post_processing` 拒绝、`seed >= 0`/模型命中 reasoning/verbosity/`custom_include_body` 注入的 400 行为、`requestProxy`/私有地址过滤/认证/CSRF/hostWhitelist/`allowKeysExposure: false`/ST 日志配置前置。门控时用阶段 0 约定的临时门控构建/分支启用待测 face（仅编译期常量，不改运行期逻辑）；结果记录后逐 face 加入正式 `VERIFIED_FACES`；任一 face 未通过或网关未挂载则只有该 face 保持编译期关闭，不得只靠单元测试宣称可用。

### 阶段 2：P1 能力与文档收口

- 工具调用、图片 data URL、reasoning、`top_k`、`seed`、`response_format` 等逐项核实并加入能力矩阵/测试；每个 face 分别过同一清单的真实 ST 门控并逐 face 加入 `VERIFIED_FACES`。
- 更新 README / DEPLOYMENT 说明与部署前置（`AGENTS.md` 硬边界已在阶段 0 修订）；测试通过不等于生产验收；部署前置检查单与门控记录归档。

## 9. 最终拍板清单

### 已选定（架构与边界）

1. **架构**：D1——chat 直连网关；responses/anthropic 走固定回环中继；不选 D2（三面全中继）。
2. **多面优先级与选择**：`chat > responses > anthropic`；后续可加手动选面，但不改 ST source；`responses` 需网关挂载。UI 选择公式为 `protocol_faces` 含 `chat` → `chat`，否则 `protocol_faces ∩ status.relay.faces`；服务端在 `/apply-model`、`/relay-sync`、中继路由强制 `VERIFIED_FACES`/挂载门控，不接受请求方 URL/face。
3. **首期范围**：P0 纯文本 + 流式/非流式；工具、图片、reasoning、Responses `stop`、`n>1`、JSON schema、`top_k`、`seed` 等 P1。
4. **前置态**：非 chat P0 只允许空 Custom 配置或插件自有配置；第三方配置提示用户清空，不覆盖/不删除。
5. **relay credential**：每用户绑定每进程轮换的不透明回环 bearer 能力（不能直接认证网关，但可经中继使用绑定网关 key）；`/relay-sync` 是唯一签发路径与对外 HTTP 写路由；信封单一 `relay_ownership` 只存指纹（active/pending/history），raw relay credential 只存 ST `api_key_custom` active 条目；进入非 chat 删除 ST `api_key_custom` 中插件自有网关 key 与旧 relay 条目（仅在清理确认后保证 `secret_id` 不选中历史条目）；插件流程不向浏览器暴露（部署须 `allowKeysExposure: false`）。
6. **流中错误**：接受 ST 1.19.1 既有流式错误限制（中继做预提交门控 + 固定错误帧 + 真实 ST P0 门控）。
7. **端口与清理**：单个编译期固定回环端口，bind 失败 fail-closed 不换端口；启动清理按精确归属处理（全部信封重序列化保留 `relay_ownership`；启动阶段不签发新凭据，重新接入经 `/relay-sync` 签发）；离开中继目标在插件可观测路径立即撤销映射，`/release-custom-key` 无条件清理（含预设前保存 URL 仍为旧 relay）；settings.json 原子写失败仍撤销/删 secret；同机多实例仅一个可启用非 chat；原生设置外部修改只能下次插件路由/启动发现。
8. **状态字段**：`/status.protocols` 保持现有全 false 语义；能力发现走 `GET /status` 的 `relay` 字段，不新增 `/relay-info`；`relay.faces` 仅含非 chat 可用 face，UI 按 §4.10/§7.6 公式使用。
9. **部署前置**：ST 访问认证/可信反代、`hostWhitelist`、CSRF、`requestProxy.bypass` 含 loopback、私有地址白名单含 loopback、`allowKeysExposure: false`、ST 日志级别/访问控制；不满足不得启用非 chat。
10. **合规前置**：Phase 0 必须先修订 `AGENTS.md` 规则 1（relay credential carve-out）/3/4、固定目标（含回环监听/目标）、身份、协议声明（服务端强制）、封闭信封字段表、settings.json 写面与部署前置，再进入实现；`responses` 依赖网关挂载确认（当前契约为契约先行、实现批未挂载）。
11. **已知行为**：ST 默认作者注/世界书 system 注入在非 chat P0 会 400，UI 警告并纳入门控；memory 检索/工具在 P0 不可用；`custom_prompt_post_processing` 非 NONE 拒绝；ST 条件附带的 `seed`、`reasoning_effort`、`verbosity`、`logprobs` 等 P0 固定拒绝，UI/门控覆盖；清理失败或用户添加非插件条目时存在用户 key/插件网关 key 泄露到被占端口残余，不作绝对无泄露承诺。

### 设计阶段待拍板项（已定稿，以 `docs/api/api.md` 与实现为准）

- 固定回环端口号：`17861`（编译期常量，已登记）。
- `relay_ownership` 精确 schema、字段名、`history` 上限与迁移格式：已定稿并实现（见 `binding-store.js` 与 API 契约）。
- `GET /status` 的 `relay` 字段精确形状：`{ base_url, faces, listening }`（已登记）。
- `relay_*` 错误码命名与固定文案：已按 `docs/api/api.md` 登记。
- `VERIFIED_FACES` 常量/文件位置：编译期常量且当前为空，待真实 ST 门控证据；门控记录见 `docs/three-protocol-send-st-gate.md`。
- 第三方 Custom 配置直接切入：P0 明确不支持，留待 P1 决策。
