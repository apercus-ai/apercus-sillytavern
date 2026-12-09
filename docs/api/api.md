# 插件 API 接口规格

> v0.1（契约先行）。12 条现有路由按 v3 实现批（`feat/v3-plugin-e2e`）登记，main 在实现批合并前可能尚未全部挂载；记忆部分为已定稿、未实现接口。变更记录：[api-changelog.md](api-changelog.md)。
> 本文只写插件内部契约；网关侧端点、字段、错误码与权限以 Gateway 仓库 `docs/api/api.md` 为准。

## general-1. 范围与全局约定

| 项 | 约定 |
|---|---|
| 挂载前缀 | `/api/plugins/apercus-gateway` |
| 传输 | UTF-8 JSON；成功响应由各端点定义 |
| 缓存 | 所有响应 `Cache-Control: no-store` |
| 响应头 | `Content-Type: application/json; charset=utf-8`、`X-Content-Type-Options: nosniff` |
| 身份 | 只取 ST 注入的 `req.user.directories`；不读请求中的 user id，不回落默认用户 |
| 凭据 | 服务端只写 `apercus_gateway` 与 `api_key_custom`；写失败不标记已授权 |
| 浏览器 | 不写 `localStorage`/`sessionStorage`；不保存或回显原始 key、登录凭据、`Authorization`、Cookie |
| 状态分层 | 「已授权」不等于「已连接」；`connected` 恒 `false`，酒馆连接态由 UI 读取 ST |

## general-2. 鉴权与访问控制

| 项 | 规则 |
|---|---|
| Host | 默认仅 `localhost`、`127.0.0.1`、`::1`；反代域名用 `APERCUS_ALLOWED_HOSTS` 追加；不替代 ST `hostWhitelist` |
| 身份 | 缺少 `req.user` → 401；`directories` 缺失或非法 → 403 |
| POST 同源 | 严格同源：`Sec-Fetch-Site: same-origin`，或 `Origin` 与 Host/协议同源 |
| GET 同源 | 查询面软闸；`GET /connect/status` 专用严格闸 |
| 登录凭据 | `/keys`、`/models`、`/balance`、`/account-summary` 需要；无凭据 → 409 `not_connected` |

### 写副作用

| 路由 | 副作用 |
|---|---|
| `GET /status` | 可能探活刷新信封、回填 `auth_generation`、重试 Custom 同步、结算延迟失效 |
| `GET /connect/status` | 批准后写 `apercus_gateway`；失败保留取件重试 |
| `POST /apply-model` | 写 `api_key_custom` 与信封 `custom_keys` |
| `POST /plan` | 数据面 401 时刷新信封并尽力同步 Custom |
| `POST /logout` / `POST /release-custom-key` | 清理插件自有凭据 |
| 查询面 401 | 清理 `apercus_gateway` 与插件自有 `api_key_custom` |

## general-3. 错误信封与状态码

```json
{ "error": { "code": "not_connected", "message": "..." } }
```

| HTTP | code | 说明 |
|---|---|---|
| 401 | `unauthorized` | 缺少 `req.user` |
| 403 | `forbidden` | 用户目录缺失或非法 |
| 403 | `host_not_allowed` | Host 不在允许清单 |
| 403 | `origin_forbidden` | 跨源写请求或跨站查询 |
| 409 | `not_connected` | 无绑定、登录失效或连接冲突 |
| 409 | `binding_changed` | 绑定代际变化；查询面 401 遇连接在途或复读失败也返回 |
| 409 | `logout_in_flight` | 正在退出登录 |
| 422 | `invalid_request` | 请求体字段或体积不合法 |
| 429 | `rate_limited` | 每用户固定窗口限流 |
| 501 | `pass_binding_unavailable` | 登录/凭据交付未开放 |
| 502 | `custom_source_write_failed` | Custom 源 key 明确未写入 |
| 502 | `custom_source_write_partial` | Custom 源写入结果不确定 |
| 502 | `logout_local_clear_failed` | 退出时本地凭据清理失败 |
| 500 | `internal_error` | 未归类内部错误 |

> 上游/网关错误由插件折叠为 502/504，不展开网关错误码；账户摘要的 403/503 业务错误按 Gateway 契约透传。

## plugin-0. 端点总表

| 方法 路径 | 鉴权 | 说明 |
|---|---|---|
| GET `/status` | ST 用户 | 当前绑定状态 |
| GET `/keys` | ST 用户＋登录凭据 | 脱敏 key 列表 |
| GET `/models` | ST 用户＋登录凭据 | 模型目录投影 |
| GET `/balance` | ST 用户＋登录凭据 | 余额快照 |
| GET `/account-summary` | ST 用户＋登录凭据 | 账户摘要＋绑定代际 |
| POST `/login` | ST 用户 | 固定 501，未实现 |
| POST `/connect` | ST 用户＋严格同源 | 发起网页授权 |
| GET `/connect/status` | ST 用户＋专用同源 | 轮询连接；批准后写密钥库 |
| POST `/logout` | ST 用户＋严格同源 | 退出并清理本地凭据 |
| POST `/apply-model` | ST 用户＋严格同源＋已授权 | 写 Custom 源 key |
| POST `/release-custom-key` | ST 用户＋严格同源 | 清理插件自有 Custom key |
| POST `/plan` | ST 用户＋严格同源＋已授权 | 防截断分节规划转发 |

## plugin-1. 状态与连接

### plugin-1.1 GET `/status`

请求：无。

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `authAvailable` | boolean | 当前固定 `false` |
| `connected` | boolean | 当前固定 `false` |
| `code` | string | `pass_binding_unavailable` / `connect_pending` / `authorized` / `login_invalidated` |
| `message` | string | 状态文案 |
| `protocols` | object | `chat` / `anthropic` / `responses` 当前均 `false` |
| `state` | string | `not_connected` / `pending` / `authorized` / `invalid` |
| `connect_pending` | boolean | 仍有存活连接请求 |
| `st_connection` | object | `{state:"unknown"}`，酒馆连接态由 UI 读取 ST |
| `username?` | string | authorized 且有值时出现 |
| `auth_generation?` | string | authorized 且已铸代际时出现 |
| `reason?` | string | invalid 时出现 |
| `local_cleared?` / `custom_cleared?` | boolean | 仅 `login_invalidated` 时出现 |

错误：401 / 403 / 409。

### plugin-1.2 POST `/connect`

请求：`{}`。

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `status` | string | 固定 `pending` |
| `authorize_url` | string | https 且 host 为 `gateway.apercus.ai` |

同用户已有存活请求时复用；`polling_secret` / `request_ref` 不出服务端。

错误：401 / 403 / 409 / 502。

### plugin-1.3 GET `/connect/status`

请求：无。

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `status` | string | `connecting` / `pending` / `authorized` / `invalid` |
| `username?` | string | `authorized` 时可选 |
| `write_retry?` | object | `{attempt,max:4}`，写库重试时出现 |

服务端至少间隔 5 秒轮询；`authorized` / `invalid` 为终态。

错误：401 / 403 / 502 / 504。

### plugin-1.4 POST `/logout`

请求：`{}`。

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `status` | string | `logged_out` |
| `remote_revoked` | boolean | 远端撤销是否成功 |
| `local_cleared` | boolean | 成功时 `true` |
| `custom_cleared` | boolean | Custom 是否确认清理 |

错误：401 / 403 / 502。

## plugin-2. 查询面

### plugin-2.1 GET `/keys`

成功 200：`{keys:[{id,name,masked,status}]}`。最多 100 条，不含明文 key。

### plugin-2.2 GET `/models`

成功 200：`{items:[{name,protocol_faces,modality?,capabilities?,classification_name?}]}`。最多 500 条；`protocol_faces` 允许 `chat`、`responses`、`anthropic`、`image`、`tts`、`embedding`、`video`，未知值整包拒绝。目录展示不等于可连接。

### plugin-2.3 GET `/balance`

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `permanent_balance`、`debt`、`weekly_quota`、`weekly_quota_used`、`weekly_quota_remaining` | string | 六位小数金额 |
| `quota_date` | string \| null | `YYYY-MM-DD` 或 `null` |
| `needs_refresh` | boolean | 是否需要刷新 |
| `wallet_source` | string | 固定 `pass` |
| `wallet_stale` | boolean | 余额是否陈旧 |
| `observed_at` | string | ISO 8601 |
| `penalty_input_threshold`、`penalty_multiplier` | string | 非法值由 UI 降级显示 |

### plugin-2.4 GET `/account-summary`

成功 200：`{generation, summary:{...}}`。

| 字段 | 类型 | 说明 |
|---|---|---|
| `generation` | string | 绑定代际 |
| `summary.paid_balance` … `summary.total_remaining` | integer | 非负微度金额，≤ 2^53-1 |
| `summary.plan_total` … `summary.plan_expires_at` | integer \| null | 四键同 null 或同非 null；`plan_expires_at` 为 0 非法 |
| `summary.observed_at` | integer | ≥1 的安全整数 |

错误：401 / 403 / 409 / 502 / 503 / 504；其中 403 / 503 的业务 code 由网关契约定义，插件透传。

## plugin-3. 模型接入与规划

### plugin-3.1 POST `/apply-model`

请求：`{model:string, switchSource:boolean}`。字段严格白名单，体上限 16 KiB。

成功 200：`{status:"applied", model}`。

服务端写 `api_key_custom`，并把 key 记入信封 `custom_keys`（≤8）；不写 ST 的 source 设置。明确完全未写 → 502 `custom_source_write_failed`；已写或结果不确定 → 502 `custom_source_write_partial`。

错误：401 / 403 / 409 / 422 / 429 / 502。

### plugin-3.2 POST `/release-custom-key`

请求：`{}`。

成功 200：`{cleared:true}`、`{cleared:false}` 或 `{cleared:false, reason:"read_failed"}`。

只清理插件自有 `api_key_custom` 条目；无绑定仅在能确认 Custom 命名空间无条目时按幂等成功返回。

错误：401 / 403 / 429。

### plugin-3.3 POST `/plan`

请求：`{model:string, prompt:string}`；`model` ≤512、`prompt` ≤32768，体上限 64 KiB。

成功 200：`{text}`。

数据面 key 失效时可刷新一次 key 后重试；查询面 401 或世代/凭据冲突返回 409，重试后仍失败按 502/504 返回。

错误：401 / 403 / 409 / 422 / 429 / 502 / 504。

## plugin-4. 限流

按 `req.user.directories.root` 固定 60 秒窗口；查询面同时按登录凭据分桶。

| 路由 | 上限 |
|---|---|
| `/keys`、`/models`、`/balance`、`/account-summary` | 60 次/分 |
| `/plan` | 6 次/分 |
| `/apply-model` | 10 次/分 |
| `/release-custom-key` | 30 次/分 |
| 其余 | 无专用限流 |

## memory-1. Token 估算接口（已定稿，未实现）

| 接口 | 输入 | 输出 |
|---|---|---|
| `countMessageTokens` | `messages, {model, source}` | `{counts: Map<messageid, number>, total, accuracy, tokenizer}` |
| `estimateVisibleStoryTokens` | `messages, {model, source}` | `{total, accuracy}` |

`messages` 至少含 `messageid`、`text`、`is_system`、`extra[symbols]`；记忆模块不自行实现第二套分词。

## memory-2. 记忆检索工具（已定稿，未实现）

| 工具 | 类型 | 参数 | 返回 |
|---|---|---|---|
| `read_summaries` | 读 | `offset?`、`limit?`（默认 30）、`order?`、`role?`、`tags?`、`people?`、`places?`、`messageid_from?`、`messageid_to?` | `{items:[Entry], next_offset, has_more, total}`；超限 `{error:"too_large", total_chars, max_chars:16000}` |
| `read_hidden_floors` | 读 | `floors:number[]`（1–8）、`radius?`（0–2，默认 0） | `{items:[{messageid,role,npc?,text}], total_chars}`；超限同上 |

只返回有效 Entry：`status:'ok'`、所有来源 `hiddenByMemory:true`、当前隐藏且 `messageid/hash/role/npc` 匹配。工具不做语义排序。

## memory-3. 记忆助手工具（已定稿，未实现）

| 工具 | 类型 | 说明 |
|---|---|---|
| `memory_list` / `memory_search` / `memory_get` | 读 | 列表、检索（含 `stale/orphan`）、完整 Entry |
| `memory_patch` | 写 | 改 `s/t/p/l/e/ext`，带 `expected_rev` |
| `memory_delete` / `memory_restore` | 写（确认） | 删除事件并写墓碑 / 精确移除墓碑 |
| `memory_resummarize` / `memory_rebuild_all` | 写（确认） | 单事件或区间重摘 / 全量重建，带 `snapshot_token` |
| `summary_config_get` / `summary_config_patch` | 读 / 写 | 摘要配置；prompt 的 dry_run 不写配置 |
| `state_get` / `state_patch` / `state_validate` / `state_analyze` | 读 / 写 | 长期状态；`state_analyze` 需确认 |
| `profile_get` / `profile_patch` / `profile_resume_auto` / `profile_reset` | 读 / 写（确认） | 画像；直接改 `text` 同时写 `guidance` 并锁定 |
| `chat_context` / `read_hidden_floors` / `docs_search` | 读 | 助手上下文、隐藏原文、文档检索 |
| `plugin_config` | 读写 | 只接受 `STATE_CONFIG_SCHEMA` 属性名；摘要配置走 `summary_config_*` |

## memory-4. 长期状态与画像（已定稿，未实现）

| 数据 | 说明 |
|---|---|
| `chat_metadata.apercus_state` | `blocks`、`cursors`、`scheduler`、`recentDiffs`、`previous`、`history`、`config` |
| `StateBlock` | `rev/why/rel/commit/rule/arc/ext` |
| `StateConfig` | `enabled/everyNReplies/maxCommit/maxRule/maxInjectChars/analysisWindow` |
| `extension_settings.apercus_state_profile` | `schema/text/guidance/entries/locked/shallowCount/updatedAt` |

写协议：助手写入带 `expected_rev` 或 `expected_updatedAt`；批量重摘先 `dry_run` 返回 `snapshot_token`，正式执行重新核对 rev 与来源 hash。完整 schema 见设计稿。

## plugin-5. 变更纪律

- 新增或修改插件路由、字段、错误码时同步更新本文与测试。
- 契约变更走独立 docs PR，并在 `api-changelog.md` 登记。
- 记忆接口未实现前不得暴露为 HTTP 路由；网关能力未批准前不得新增网关字段或权限。
