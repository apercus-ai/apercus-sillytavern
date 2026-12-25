# 插件 API 接口规格

> v0.6。登记 15 条插件内部路由：13 条沿用 v0.5 的登记（`/login` 仍为固定 501 的保留骨架），`/memory/count`、`/memory/chat` 为记忆后台请求（2026-12-26 登记，已随实现批落地，契约条款未变）。memory-* 是 #4 三篇设计稿的接口摘要；memory-1 四个估算函数与 memory-4 的面板/后台流程已随实现批落地（隔离测试通过，未实机验收），memory-2 / memory-3 的助手工具仍未实现。模型表现的正式路由契约见 plugin-2.5。变更记录：[api-changelog.md](api-changelog.md)。
> 实现依赖与核对基准见 [api-changelog.md](api-changelog.md)。
> 本文只写插件内部契约；网关侧端点、字段、错误码与权限不在本仓库重新定义，以 Gateway 仓库 `docs/api/api.md` 为准。

## general-1. 范围与全局约定

| 项 | 约定 |
|---|---|
| 挂载前缀 | `/api/plugins/apercus-gateway` |
| 传输 | UTF-8 JSON；成功响应由各端点定义 |
| 缓存 | 所有响应 `Cache-Control: no-store` |
| 响应头 | `Content-Type: application/json; charset=utf-8`、`X-Content-Type-Options: nosniff` |
| 身份 | 只取 ST 注入的 `req.user.directories`；不读请求中的 user id，不回落默认用户 |
| 凭据 | 服务端只写 `apercus_gateway` 与 `api_key_custom`；写失败不标记已授权 |
| 上游目标 | 只有编译期常量：网关 `https://gateway.apercus.ai`、数据面 `https://api.apercus.ai`；禁止请求方覆盖，不跟随重定向 |
| 上游响应体 | 成功响应默认上限 512 KiB；网关面超限按 502 `upstream_unavailable`，`/plan`、`/memory/chat` 超限按 502 `upstream_invalid_response`，`/memory/count` 超限按 200 `unavailable` + `count_invalid_response`；超限正文不解析、不回显。非 2xx 先快照状态码，读错误体失败只当拿不到 code；账户摘要按 plugin-2.4 的白名单决定透传 403/503 或折叠 502 |
| 网关字段 | 查询面会投影或透传网关字段。本文只描述插件自己的投影与校验：字段名、类型、插件写死的取值和格式上限；字段的业务语义、合法取值与业务错误码以 Gateway 契约为准，不在本仓库定义 |
| 浏览器 | 不写 `localStorage`/`sessionStorage`；不保存或回显原始 key、登录凭据、`Authorization`、Cookie |
| 状态分层 | 「已授权」不等于「已连接」；`connected` 恒 `false`，酒馆连接态由 UI 读取 ST |
| 世代 | API 字段 `auth_generation` 是持久化账号代际，非空字符串、≤64、不含控制字符；重绑时更新，普通写入原样保留，老记录缺失时由服务端惰性回填。服务端内存中的绑定状态 epoch 不对外暴露。`binding_changed` 只由查询面返回，具体触发见 general-2 与 plugin-2.4；写面（`/connect`、`/apply-model`、`/plan`、`/memory/chat`、`/memory/count`）的同类冲突返回 409 `not_connected`，见各端点。重绑会同时更新二者；`binding_changed` 不保证 `auth_generation` 未变，客户端不得假设其未变 |

## general-2. 鉴权与访问控制

| 项 | 规则 |
|---|---|
| Host | 所有路由（含 GET）：默认仅 `localhost`、`127.0.0.1`、`::1`；反代域名用 `APERCUS_ALLOWED_HOSTS` 追加；不替代 ST `hostWhitelist` |
| 身份 | 缺少 `req.user` → 401；`directories` 缺失或非法 → 403 |
| POST 同源 | 严格同源（`POST /login` 除外）：`Sec-Fetch-Site` 为 `same-origin` 时直接放行；否则（含 `none` 和不带该头）必须带 `Origin`，且与请求的 Host（含端口）、协议同源（反代读 `X-Forwarded-Proto`） |
| GET 同源 | `/status` 与五条查询路由的软闸：`same-origin`、`none` 放行，`cross-site` 拒绝；其余情况 `Origin` 存在则校验同源，否则放行 |
| 专用同源 | 仅 `GET /connect/status`：`Sec-Fetch-Site` 存在时（大小写不敏感、允许首尾空白）必须为 `same-origin`，其余取值（含 `none`）即使 `Origin` 同源也拒绝；`Origin` 存在时必须与 Host、协议同源；两个头都缺时放行。与 POST 的差异：本端点对 `Sec-Fetch-Site` 做大小写与空白归一；不强制 `Origin` 在场；不接受带同源 `Origin` 的非 `same-origin` 请求 |
| 登录凭据 | `/keys`、`/models`、`/balance`、`/account-summary`、`/model-health` 需要；无凭据 → 409 `not_connected` |
| 部署前置 | 多用户隔离仅在 ST `enableUserAccounts: true` 下成立；反向代理认证只产生单一 principal，不能替代 ST 用户边界。DNS rebinding / host 防护须 ST `hostWhitelist` 开启并列出实际 host，或置于认证反代之后；`APERCUS_ALLOWED_HOSTS` 不是 `hostWhitelist`/认证反代的替代。见 `AGENTS.md` 规则 7 |

### 写副作用

| 路由 | 副作用 |
|---|---|
| `GET /status` | 可能探活刷新信封（超过 8 把 key 时淘汰最旧的 key 并删除其 Custom 条目）、回填 `auth_generation`、在 Custom URL 仍指向网关时重试 Custom 同步（否则保留待同步标记；settings 不可读时放行）、结算延迟失效；探活 401 且内部 epoch 未变时：无连接会话且非发起中则按查询面同一流程清理两个命名空间并挂失效标记，复读失败只登记延迟失效；有连接会话或正在发起时只登记延迟失效；epoch 已变时忽略迟到结果，不清理；logout 在飞时跳过探活与 Custom 同步重试，并按 invalid 回答；无既有 `login_invalidated` 标记时为暂态 `login_invalid_pending` |
| `GET /account-summary` | 老信封缺世代时回填 `auth_generation` 并写盘 |
| `POST /connect` | `finally` 结算延迟失效，可能清理已撤销凭据的信封 |
| `GET /connect/status` | 入口与 `finally` 各结算一次延迟失效。批准后写 `apercus_gateway`：换账号或换 key 时先删旧绑定在 Custom 源里的插件自有 key，没清干净就不覆盖信封；写库失败保留取件重试；logout 在飞或内部 epoch 变化时丢弃取件并返回 `invalid`；已取到但未落盘的 approved 凭据被丢弃时尽力撤销，撤销失败不改变本次响应 |
| `POST /apply-model` | Custom URL 指向网关时写 `api_key_custom` 与信封 `custom_keys`（settings 不可读时按无法判定放行）；超过 8 个时淘汰最旧的 key 并删除其 Custom 条目，清不掉就拒绝写入 |
| `POST /memory/chat`、`POST /memory/count` | 数据面 401 时刷新信封：副作用与 `POST /plan` 完全相同（见下一行） |
| `POST /plan` | 数据面 401 时刷新信封（同样受 8 把 key 上限约束）并尽力同步 Custom；Custom URL 已不指向网关时不写 Custom，保留待同步标记（settings 不可读时放行）；刷新时撞到查询面 401 且连接在途或发起中，只登记延迟失效，不当场清理；logout 在飞时不登记、不清理（清理归 logout 收尾），直接按 409 `not_connected` 回答 |
| `POST /logout` | 清理插件自有凭据；撤销信封中的登录凭据及已取到但未落盘的 approved 凭据（去重）。仅当至少有一条凭据、全部撤销成功（网关 204，或 401 表示已撤销）且信封读取成功时 `remote_revoked:true`；没有可撤销凭据、任一撤销失败或信封读取失败为 `false`，不阻止本地清理 |
| `POST /release-custom-key` | 清理插件自有 Custom key |
| 查询面 401 | `/keys`、`/models`、`/balance`、`/account-summary`、`/model-health`：logout 在飞或内部 epoch 已变时返回 409 `binding_changed`，不登记、不清理；epoch 未变且无在途操作时，仅当复读到的信封凭据等于本次 401 的凭据才清理 `apercus_gateway` 与插件自有 `api_key_custom`；对不上时不清理、不登记，`/keys`、`/models`、`/model-health`、`/balance` 回 409 `not_connected`（固定失效文案），`/account-summary` 回 409 `binding_changed`；连接在途、发起中或复读失败时只登记延迟失效。`/plan`、`/memory/chat`、`/memory/count` 刷新 key 的 401 副作用相同，但冲突按该端点说明返回 409 `not_connected` |

## general-3. 错误信封与状态码

```json
{ "error": { "code": "not_connected", "message": "..." } }
```

| HTTP | code | 说明 |
|---|---|---|
| 401 | `unauthorized` | 缺少 `req.user` |
| 403 | `forbidden` | 用户目录缺失或非法 |
| 403 | `host_not_allowed` | Host 不在允许清单 |
| 403 | `origin_forbidden` | 跨源写请求、跨站查询，或 `/connect/status` 不满足专用同源 |
| 409 | `not_connected` | 无绑定、登录失效或连接冲突；登录失效的 `message` 固定为「登录已失效或已撤销，请重新连接 Apercus 网关。」，409 客户端按该文本识别登录失效并按失效清理。该文本不保证服务端已完成绑定清理：`/plan`、`/memory/chat`、`/memory/count` 的凭据不匹配、复读失败等未确认分支，以及 `/keys`、`/models`、`/model-health`、`/balance` 的 401 凭据不匹配分支也会返回它；最终以 `GET /status` 的 `state` / `reason` 为准。`GET /status` 200 的 invalid 响应也使用该 message，但终态/暂态只看 `reason` |
| 409 | `binding_changed` | 服务端绑定状态 epoch 变化，或服务端无法确认绑定仍属本请求；仅查询面 `/keys`、`/models`、`/balance`、`/account-summary`、`/model-health` 返回，含其 401 遇 logout 在飞、连接在途或复读失败；`/account-summary` 回填后仍无可用代际时也返回。写面 `/connect`、`/apply-model`、`/plan`、`/memory/chat`、`/memory/count` 的同类冲突返回 409 `not_connected` |
| 409 | `logout_in_flight` | 退出登录进行中；仅 `/account-summary` |
| 422 | `invalid_request` | 请求体字段或体积不合法；或 `/apply-model` 写入前发现 ST Custom URL 不等于 `https://api.apercus.ai/v1`。读取 settings.json 时优先取 `oai_settings.custom_url`，`oai_settings` 缺失或为 null/基本类型时回退顶层 `custom_url`；`oai_settings` 为数组时按对象处理（通常取不到字符串 `custom_url`，按空串处理）；可解析且顶层为对象或数组时，该源缺失或非字符串按空串处理；顶层为 null/基本类型、文件缺失或 JSON 损坏时返回 `null`，按无法判定放行 |
| 429 | `rate_limited` | 按用户的固定窗口限流；查询面另按登录凭据分桶 |
| 501 | `pass_binding_unavailable` | 仅 `POST /login` 的保留骨架：登录/凭据交付未开放。`GET /status` 200 响应里的同名 `code` 只表示未连接，不代表 `/connect` 未开放 |
| 502 | `upstream_unavailable` | 上游调用失败 |
| 502 | `binding_invalidated` | 数据面 401 且刷新无法恢复；仅 `/plan`、`/memory/chat`、`/memory/count` |
| 502 | `upstream_invalid_response` | 上游响应不合约，整包拒绝 |
| 502 | `custom_source_write_failed` | Custom 源 key 明确未写入 |
| 502 | `custom_source_write_partial` | Custom 源 key 已写或写入结果不确定 |
| 502 | `logout_local_clear_failed` | 退出时本地凭据清理失败 |
| 500 | `internal_error` | 未归类内部错误 |

> 上游/网关错误由插件折叠为 502，不展开网关错误码；插件不产生 504（`/memory/count` 的上游 504 按 200 `unavailable` + `count_timeout` 回答，见 plugin-3.4）。账户摘要仅透传 `(403, quota_relation_invalid)` 与 `(503, quota_unavailable)` 两对状态/错误码，message 用插件固定文案；其余 403/503 折叠为 502 `upstream_unavailable`，不转发上游正文。

## plugin-0. 端点总表

| 方法 路径 | 鉴权 | 说明 |
|---|---|---|
| GET `/status` | ST 用户 | 当前绑定状态 |
| GET `/keys` | ST 用户＋登录凭据 | 脱敏 key 列表 |
| GET `/models` | ST 用户＋登录凭据 | 模型目录投影 |
| GET `/model-health` | ST 用户＋登录凭据 | 模型表现六键投影＋可选账号代际 |
| GET `/balance` | ST 用户＋登录凭据 | 余额快照 |
| GET `/account-summary` | ST 用户＋登录凭据 | 账户摘要＋账号代际 |
| POST `/login` | ST 用户 | 保留骨架，固定 501 |
| POST `/connect` | ST 用户＋严格同源 | 发起网页授权 |
| GET `/connect/status` | ST 用户＋专用同源 | 轮询连接；批准后写密钥库 |
| POST `/logout` | ST 用户＋严格同源 | 退出并清理本地凭据 |
| POST `/apply-model` | ST 用户＋严格同源＋已授权 | 写 Custom 源 key |
| POST `/release-custom-key` | ST 用户＋严格同源 | 清理插件自有 Custom key |
| POST `/plan` | ST 用户＋严格同源＋已授权 | 防截断分节规划转发 |
| POST `/memory/count` | ST 用户＋严格同源＋已授权 | 记忆后台请求的预检计数（只数、不发；接受完整请求视图含 `tools` / `response_format`；已实现，未实机验收） |
| POST `/memory/chat` | ST 用户＋严格同源＋已授权 | 记忆后台模型请求转发（`task`: `state` / `summary` / `profile`；已实现，未实机验收） |

## plugin-1. 状态与连接

### plugin-1.1 GET `/status`

请求：无。

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `authAvailable` | boolean | 当前固定 `false` |
| `connected` | boolean | 当前固定 `false` |
| `code` | string | 与 `state` 对应：`not_connected` → `pass_binding_unavailable`（历史取值，仅表示未连接）、`pending` → `connect_pending`、`authorized` → `authorized`、`invalid` → `login_invalidated` |
| `message` | string | 状态文案 |
| `protocols` | object | `chat` / `anthropic` / `responses` 当前均 `false` |
| `state` | string | `not_connected` / `pending` / `authorized` / `invalid` |
| `connect_pending` | boolean | 独立于 `state` 的存活连接请求指示；`authorized` 时也可能为 `true`（换账号 / 续期 / 重新发起），客户端必须据此继续轮询 `/connect/status`，否则 approved 凭据无人领取 |
| `st_connection` | object | `{state:"unknown"}`，酒馆连接态由 UI 读取 ST |
| `username?` | string | authorized 且有值时出现；非空、≤512、不含控制字符 |
| `auth_generation?` | string | authorized 且已铸世代时出现 |
| `reason?` | string | invalid 时出现：`login_invalidated` 表示已确认失效；`login_invalid_pending` 表示延迟失效正在登记/结算、清理进行中或 logout 在飞，是暂态，不得按终态失效强清用户 Custom 配置 |
| `local_cleared?` / `custom_cleared?` | boolean | 仅 `login_invalidated` 时出现 |

错误：401 / 403。

### plugin-1.2 POST `/connect`

请求：不读请求体。

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `status` | string | 固定 `pending` |
| `authorize_url` | string | https、host 恰为 `gateway.apercus.ai`、端口缺省或 443、不含内嵌凭据、长度 ≤ 4096；不合约按 502 `upstream_unavailable` 失败 |

同用户已有存活请求时复用；`polling_secret` / `request_ref` 不出服务端。

错误：401 / 403 / 409 / 502。409 `not_connected` 表示此前的登录失效无法结算，或发起途中内部 epoch 变化。

### plugin-1.3 GET `/connect/status`

请求：无。

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `status` | string | `connecting` / `pending` / `authorized` / `invalid` |
| `username?` | string | authorized 时可选；非空、≤512、不含控制字符 |
| `write_retry?` | object | `{attempt,max:4}`，`attempt` 为 0–3，写库重试或首次写入期间并发查询返回 `pending` 时出现 |

服务端至少间隔 5 秒轮询；`authorized` / `invalid` 只是当前连接会话（含连接层失效标记）的终态，不等于整条绑定失效：本端点在无会话时给出 `invalid` 也可能只是连接层标记（如授权写库重试耗尽）或 logout/清理在飞，不等于 `/status` 的绑定失效结论——连接层标记下 `/status` 仍按有效信封报 authorized，logout/清理在飞时 `/status` 按 invalid 回答（无既有 `login_invalidated` 标记时为 `login_invalid_pending`）。客户端不得据本端点的 `invalid` 清绑定或 Custom；绑定作废以 `/status` 的 `state:"invalid"` 且 `reason:"login_invalidated"` 为准。409 固定失效文案表示客户端应按失效清理，但服务端未必已完成清理。无会话时：记录有效、无连接失效标记、无待结算或在途的失效清理（含 logout 在飞）→ `authorized`；否则 → `invalid`。logout 在飞时即使信封尚未清盘，也不得返回 `authorized`。

错误：401 / 403 / 502。

### plugin-1.4 POST `/logout`

请求：不读请求体。

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `status` | string | `logged_out` |
| `remote_revoked` | boolean | 仅当至少有一条可撤销凭据、全部撤销成功（网关 204，或 401 表示已撤销）且信封读取成功时为 `true`；没有可撤销凭据、任一撤销失败或信封读取失败为 `false`，不阻止本地清理 |
| `local_cleared` | boolean | 成功时 `true` |
| `custom_cleared` | boolean | Custom 是否确认清理 |

错误：401 / 403 / 502。信封损坏或读盘失败时无法确认 Custom 归属，返回 502 `logout_local_clear_failed`。暂时性读盘失败可重试 `/logout`；信封损坏无法由插件清理或覆盖，需手工清理 `apercus_gateway` secret，并到门户“退出所有酒馆插件”兜底撤销远端凭据。

### plugin-1.5 POST `/login`

请求：不读请求体，无同源闸。仅因当前固定返回 501；若未来改变该路由状态或交付凭据，必须先补同源闸并走契约变更。

响应：固定 501 `pass_binding_unavailable`。保留骨架，未实现；连接走 `POST /connect`。

错误：401 / 403。身份与 Host 闸在 501 之前，未通过时按闸返回。

## plugin-2. 查询面

`/keys`、`/models`、`/model-health`、`/balance` 的 200 响应都带可选的 `auth_generation`。这是插件附加的字段，不是网关字段：账号代际非空时出现，老信封不带。`/account-summary` 里同一个值叫 `generation`。

### plugin-2.1 GET `/keys`

成功 200：`{keys:[{id,name,masked,status}], auth_generation?}`。最多 100 条，不含明文 key；任一条目带 `key` / `secret` / `plaintext` 字段时整包拒绝（502 `upstream_invalid_response`），不做字段过滤。`id` / `name` / `masked` / `status` 各为非空、≤512、不含控制字符的字符串，越界整包 502。

错误：401 / 403 / 409 / 429 / 502。

### plugin-2.2 GET `/models`

成功 200：`{items:[{name,protocol_faces,modality?,capabilities?,classification_name?}], auth_generation?}`。最多 500 条；`protocol_faces` 允许 `chat`、`responses`、`anthropic`、`image`、`tts`、`embedding`、`video`，出现未知值或超过 500 条时整包拒绝（502 `upstream_invalid_response`）；`modality` 只接受 `text`、`image`、`embedding`、`tts`、`video`，未知值同样整包 502；`name` 为非空、≤512、不含控制字符的字符串，`capabilities` 为 ≤8192 字符的字符串，`classification_name` 为非空、≤512、不含控制字符的字符串；包体超限按 502 `upstream_unavailable`。目录展示不等于可连接。

错误：401 / 403 / 409 / 429 / 502。

### plugin-2.3 GET `/balance`

成功 200：

| 字段 | 类型 | 说明 |
|---|---|---|
| `permanent_balance`、`debt`、`weekly_quota`、`weekly_quota_used`、`weekly_quota_remaining` | string | 非负六位小数金额 |
| `quota_date` | string \| null | `YYYY-MM-DD` 的有效日期或 `null` |
| `needs_refresh` | boolean | 是否需要刷新 |
| `wallet_source` | string | 固定 `pass` |
| `wallet_stale` | boolean | 余额是否陈旧 |
| `observed_at` | string | 可解析时间字符串且 ≤64 字符，越界或不可解析整包 502；网关侧格式以其契约为准 |
| `penalty_input_threshold`、`penalty_multiplier` | string | 非法值由 UI 降级显示 |
| `auth_generation?` | string | 插件附加的账号代际，见本节开头 |

字段语义由网关余额契约定义；本节列出插件透传的字段、类型与插件侧校验的格式。

错误：401 / 403 / 409 / 429 / 502。

### plugin-2.4 GET `/account-summary`

成功 200：`{generation, summary:{...}}`。

| 字段 | 类型 | 说明 |
|---|---|---|
| `generation` | string | 持久化账号代际，等同响应读取时的 `auth_generation` |
| `summary.paid_balance` / `project_free_balance` / `reserved` / `debt` / `pending_topup` / `issuable` / `total_remaining` | integer | 非负微度金额，≤ 2^53-1 |
| `summary.last_updated` | integer | 非负安全整数；时间语义以 Gateway 契约为准 |
| `summary.plan_total` / `plan_weekly_used` / `plan_weekly_remaining` / `plan_expires_at` | integer \| null | 非负安全整数或 null；四键同 null 或同非 null；`plan_expires_at` 必须 ≥1 |
| `summary.observed_at` | integer | ≥1 的安全整数 |

错误：401 / 403 / 409 / 429 / 502 / 503；403 / 503 仅透传 `(403, quota_relation_invalid)` 与 `(503, quota_unavailable)` 两对（message 用插件固定文案），其余 403/503 折叠 502 `upstream_unavailable`。

### plugin-2.5 GET `/model-health`

请求：无；不解析查询参数，无 422 面。实现状态：已实现（#13，合入主线 `dc24b84`）。

数据源是 Gateway 契约的 `GET /api/plugin/me/model-health`。本节只描述插件自己的投影与校验，网关侧字段的业务语义、合法取值、错误码与权限以 Gateway 仓库 `docs/api/api.md` 为准，不在本仓库重新定义。

成功 200：`{items:[{name, success_rate, sample_count, ttft_ms_p50, tps_p50, last_observed_at}], auth_generation?}`。`items` 必填且为数组，最多 500 条；`items` 缺失或非数组、任一条目不是对象或超过 500 条，整包拒绝（502 `upstream_invalid_response`）。`auth_generation?` 是插件附加的账号代际，语义见 plugin-2 开头。

| 字段 | 类型与规则 |
|---|---|
| `name` | string；非空、≤512、不含控制字符 |
| `success_rate` | string \| null；`0.00`–`1.00` 的两位小数字符串，或 null |
| `sample_count` | integer；非负安全整数 |
| `ttft_ms_p50` | integer \| null；非负安全整数（整数毫秒），或 null |
| `tps_p50` | number \| null；有限非负数（tok/s），或 null |
| `last_observed_at` | string \| null；非空、可解析时间字符串且 ≤64 字符，或 null |

每个条目六个必填键任一缺失或对应值不合约，整包拒绝（502 `upstream_invalid_response`）；每个条目内以及顶层 `items` 之外的多余字段忽略丢弃，不投影到插件响应，也不因多余字段拒绝。包体超限按 502 `upstream_unavailable`；超限正文不解析、不回显。

鉴权、GET 同源软闸、登录凭据 401 清理与 `binding_changed` 分支、共享限流桶均按 general-2、general-3 与 plugin-4 执行。错误：401 / 403 / 409 / 429 / 502。

插件侧设计说明与逐文件执行步骤见 [model-health.md](../model-health.md) 与 [model-health-execution-plan.md](../model-health-execution-plan.md)，均非 API 契约。

## plugin-3. 模型接入与规划

### plugin-3.1 POST `/apply-model`

请求：`{model:string, switchSource:boolean}`，`model` 为非空、≤512 的字符串，`switchSource` 为布尔值。字段严格白名单，体上限 16 KiB。`switchSource` 只是 UI 确认标记，服务端只校验类型、不读取其值、不改变行为。

成功 200：`{status:"applied", model}`。

写入前服务端读取 ST 当前 `custom_url`：不等于 `https://api.apercus.ai/v1`（包括空串）时返回 422 `invalid_request`，不写 Custom key、不写信封 `custom_keys`。读取 settings.json 时优先取 `oai_settings.custom_url`，`oai_settings` 缺失或为 null/基本类型时回退顶层 `custom_url`；`oai_settings` 为数组时按对象处理（通常取不到字符串 `custom_url`，按空串处理）；可解析且顶层为对象或数组时，该源缺失或非字符串按空串处理；顶层为 null/基本类型、文件缺失或 JSON 损坏时按无法判定放行。通过前置检查后写 `api_key_custom`，并把 key 记入信封 `custom_keys`（≤8）；不写 ST 的 source 设置。写入结果：

- 非冲突且可证明完全未写 → 502 `custom_source_write_failed`。
- 已写或结果不确定 → 502 `custom_source_write_partial`。
- 写入期间内部 epoch、绑定记录或登录凭据变化：可证明完全未写 → 409 `not_connected`；否则按 `custom_source_write_partial`。

上述 `custom_url` 检查只防误配与持久化设置漂移，不构成运行时安全边界：能改 ST 运行时 `custom_url` 的同源代码可在不落盘的情况下让 ST 把 `api_key_custom` 发往第三方；settings 不可读时按无法判定放行（fail-open）。部署前置见 `AGENTS.md` 规则 7。

错误：401 / 403 / 409 / 422 / 429 / 502。

### plugin-3.2 POST `/release-custom-key`

请求：不读请求体。

成功 200：`{cleared:true}`、`{cleared:false}` 或 `{cleared:false, reason:"read_failed"}`。

只清理插件自有 `api_key_custom` 条目；无绑定仅在能确认 Custom 命名空间无条目时按幂等成功返回。

错误：401 / 403 / 429。

### plugin-3.3 POST `/plan`

请求：`{model:string, prompt:string}`；`model` / `prompt` 均为非空字符串，`model` ≤512、`prompt` ≤32768，体上限 64 KiB。

成功 200：`{text}`。

插件（界面与服务端两侧）不为 `/plan` 设超时（运行时自带的默认上限不在本契约内；401 后的 key 刷新走查询面，不属于本条范围），也不自动重试。运行时或网络层产生的超时、连接失败与上游 5xx 一律 502 `upstream_unavailable`，由用户手动重试；其他非 200 状态同为 502 `upstream_unavailable`（与 v0.4 一致）；200 但正文超限、不可解析或缺少 `choices[0].message.content` → 502 `upstream_invalid_response`，同样不重试。数据面 401 时刷新一次 key 后重发一次（既有行为）；刷新无法进行，或刷新失败（下文各 409 分支除外）→ 502 `binding_invalidated`。重发不再刷新、不再重发，结果按首次发送的同一规则映射，其中仍 401 → 502 `binding_invalidated`。无绑定或登录已失效 → 409。刷新时撞到查询面 401 也返回 409：没有在途操作就当场清理登录；logout 在飞时不登记、不清理，直接按冲突回答；连接在途或发起中、复读失败时只登记延迟失效。凭据不匹配或复读失败等未确认分支按固定失效文案回 409 `not_connected`，客户端会据此清 Custom，但服务端未必已完成清理；最终以 `/status` 为准。刷新路径上内部 epoch 已变 → 409，不写信封。

错误：401 / 403 / 409 / 422 / 429 / 502。

### plugin-3.4 POST `/memory/count`

实现状态：已实现（`server/core.js`，随实现批落地；隔离测试通过，未实机验收，不代表生产可用）。

请求：`{model, messages, tools?, tool_choice?, response_format?}` 的 JSON 对象，只接受这些字段。`model` 为非空字符串、≤512。`messages` 为 1–64 项的数组，每项只接受 `role`、`content`，`assistant` 可另带 `tool_calls`，`tool` 可另带 `tool_call_id`：

- `role` ∈ `system` / `user` / `assistant` / `tool`。
- `content` 为字符串、≤1,000,000 字符；`system` / `user` / `tool` 非空；`assistant` 带非空 `tool_calls` 时可省略或为空串。
- `assistant` 的 `tool_calls` 为 1–16 项数组，每项恰好 `{id, type, function}`：`id` 为 1–128 字符的字符串，`type` 为 `"function"`，`function` 恰好 `{name, arguments}`，`name` 为 1–128 字符，`arguments` 为 ≤131,072 字符的字符串。`system` / `user` / `tool` 不得带 `tool_calls`。
- `tool` 必须带 `tool_call_id`（1–128 字符的字符串）；其余角色不得带它。

`tools` 可选：1–8 项数组，每项为 JSON 对象（OpenAI function tool 形状），序列化后每项 ≤32,768 字符。`tool_choice` 可选：`auto` / `none` / `required` 之一，或 `{type:"function", function:{name}}`（`name` 1–128 字符）；只能与 `tools` 一起出现。`response_format` 可选：JSON 对象，序列化后 ≤65,536 字符（本仓库目前只发 `{type:"json_schema", json_schema:{name:"summary_events", schema:SUMMARY_EVENT_SCHEMA}}`）。全部 `content` 字符数合计 ≤2,000,000；请求体上限 4 MiB。

用途：记忆模块的后台请求（摘要、召回搜索、状态分析、画像学习）发送前，先数「这次请求一共多少输入 token」；也是 memory-1 `countRequestTokens` 的网关来源通道。本路由不发送模型请求。

成功 200，两种结果：

- 数到了：`{status:"ok", model, total, accuracy, scope, countedBy, tokenizer:{id, family, encoding, version}, bound?, converted?}`。`total` 为非负整数（上限 2147483647）；`accuracy` ∈ `exact` / `approx` / `rough`（上游给了不认识的值按 `rough`；`rough` 是插件的保守落点，不是网关取值）；`scope` ∈ `request` / `text`（不认识按 `text`）；`countedBy` 为 ≤64 的字符串；`tokenizer` 四个字段各为 ≤128 的字符串，缺省为空串；`bound` 只会是 `"upper"`，`converted` 为布尔，都只在上游给出且合法时出现。这些是插件自己的投影：取自网关预检计数的返回并做白名单校验；字段的业务含义与合法取值以 Gateway 契约为准（`POST /v1/chat/completions/count`，v2.05 新增、v2.06 与 v2.07 修订）。上游还可能返回 `accuracy_basis`，插件不投影。
- 没数到：`{status:"unavailable", model, reason}`。`reason` 是插件的固定码，按上游状态码归类，不读上游错误体：`count_unsupported`（400 / 404 / 413 / 422：该模型没有登记计数来源、请求形状不支持计数、模型不存在或没有可用通道）、`count_forbidden`（403；包括携带 `tools` 但权益未开放工具调用）、`count_rate_limited`（429）、`count_timeout`（上游回 504，即网关的计数来源超时；插件自己不设超时）、`count_failed`（网络错误、运行时或网络层的超时或连接失败、上游 5xx 或其他未归类的状态；不重试）、`count_invalid_response`（上游 200 但不是 `chat.completions.count`、缺 `input_tokens`、字段不合法或响应超限）。客户端把任一 `unavailable` 当作「拿不到数」，不派发对应的后台请求；在搜索中 `count_forbidden` 表示工具或检索用途未放行，按 `empty` 收口。

上游：数据面 `https://api.apercus.ai` 上的 `POST /v1/chat/completions/count`，编译期常量。鉴权与 `/plan` 相同，用绑定里的 key；请求体按校验后重建的 `{model, messages}`，带 `tools` / `tool_choice` / `response_format` 时一并转发（没有的字段不补）；这些字段共同构成网关计数的最终请求视图（`temperature` / `max_tokens` 不影响输入 token 数，所以数的输入和发的输入一致）。与 `/plan` 一样，插件（界面与服务端两侧）不设超时，也不自动重试，一次调用只发一次（数据面 401 后刷新一次 key 再重发一次除外）。网关对该端点自身的限流以 Gateway 契约为准（登记时为每用户每分钟 30 次，`token_count.rpm` 可调，与本路由 plugin-4 的上限相同）；网关版本早于该端点时，未知路由也按 404 回答，会落进 `count_unsupported`。数据面 401 的刷新流程与 `/plan` 相同（含刷新时的全部写副作用与 409 分支）；刷新无法进行、刷新失败或重发仍 401 → 502 `binding_invalidated`。重发不再刷新、不再重发。刷新路径上内部 epoch 已变 → 409，不写信封。

请求体、上游响应体、key 一律不落盘、不回显、不落日志。

错误：401 / 403 / 409 / 422 / 429 / 502。

### plugin-3.5 POST `/memory/chat`

实现状态：已实现（`server/core.js`，随实现批落地；隔离测试通过，未实机验收，不代表生产可用）。

请求：`{model, messages, task?, response_format?}` 的 JSON 对象，只接受这些字段。`model` 为非空字符串、≤512。`messages` 为 1–64 项的数组，每项恰好 `{role, content}`：`role` ∈ `system` / `user` / `assistant`，`content` 为非空字符串、≤1,000,000 字符，全部 `content` 合计 ≤2,000,000 字符。`task` ∈ `state` / `summary` / `profile`，省略时按 `state`；`response_format` 只允许在 `task:"summary"` 时出现，为 JSON 对象、序列化后 ≤65,536 字符。体上限 4 MiB。

用途：记忆模块的后台模型请求。`state` 为长期状态分析，`summary` 为摘要（含按压缩区间重摘），`profile` 为画像「应用并学习」。记忆模块实际只发送 `system` 与 `user` 两条消息。

服务端向上游发 `{model, messages, temperature:0.2, max_tokens, ...(response_format ? {response_format} : {})}`：`temperature` 与服务端 `max_tokens` 固定，请求方不能改；`task` 为 `state` / `summary` 时 `max_tokens` 为 2048（等于记忆模块的默认输出预留），`profile` 时为 16384（画像输出预留，覆盖 ≤12000 字的新画像文本）。预算判断 `输入 token 数 + 对应输出预留 ≤ 请求预算` 据此成立。

成功 200：`{text}`，只取第一候选的消息正文。

上游：数据面 `POST /v1/chat/completions`，与 `/plan` 同一个固定目标、同一把 key，失败处理也相同（plugin-3.3）：插件（界面与服务端两侧）不设超时（运行时自带的默认上限不在本契约内），也不自动重试，一次调用只发一次（数据面 401 后刷新一次 key 再重发一次除外）。运行时或网络层的超时、连接失败、上游 5xx 与其他非 200 状态一律 502 `upstream_unavailable`；200 但正文超限、不可解析或缺少 `choices[0].message.content` → 502 `upstream_invalid_response`。刷新无法进行、刷新失败或重发仍 401 → 502 `binding_invalidated`；重发不再刷新、不再重发。刷新时的写副作用与 409 分支与 `/plan` 相同。

请求体、上游响应体、key 一律不落盘、不回显、不落日志。

错误：401 / 403 / 409 / 422 / 429 / 502。

## plugin-4. 限流

按 `req.user.directories.root` 固定 60 秒窗口；查询面同时按登录凭据分桶，任一桶达上限即 429。

| 路由 | 上限 |
|---|---|
| `/keys`、`/models`、`/balance`、`/account-summary`、`/model-health` | 五条合计 60 次/分（共用一个限流器） |
| `/plan` | 6 次/分 |
| `/memory/count` | 30 次/分（独立限流器） |
| `/memory/chat` | 30 次/分（独立限流器） |
| `/apply-model` | 10 次/分 |
| `/release-custom-key` | 30 次/分 |
| 其余 | 无专用限流 |

## memory-0. 说明

memory-1 到 memory-4 摘自 #4 引入的三篇设计稿（`docs/memory-retrieval.md`、`docs/long-term-state.md`、`docs/memory-assistant.md`）。均为设计稿摘要；memory-1 与 memory-4 的面板/后台流程已随实现批落地（隔离测试通过，未实机验收），memory-2 / memory-3 的助手工具仍未实现，不得暴露为 HTTP 路由。这里列接口摘要与边界，完整 schema、权限与确认要求以设计稿为准。

## memory-1. Token 估算接口（已实现；未实机验收）

| 接口 | 输入 | 输出 |
|---|---|---|
| `countMessageTokens` | `messages, {model, source}` | `{status:'ok', model, counts:Map<messageid,number>, total, accuracy, tokenizer, countedBy, scope:'message_text', bound?}` 或 `{status:'unavailable', model, reason}` |
| `countRequestTokens` | `request, {model, source}` | `{status:'ok', model, total, accuracy, tokenizer, countedBy, scope:'request', bound?}` 或 `{status:'unavailable', model, reason}` |
| `estimateVisibleStoryTokens` | `messages, {model, source}` | `{status:'ok', model, total, accuracy, tokenizer, countedBy, scope:'visible_story', bound?}` 或 `{status:'unavailable', model, reason}` |
| `estimateNextRequestTokens` | `{fixedTokens, messages, draft, recallReserve, model, source}`（可选 `fixedTokensAccuracy`） | `{status:'ok', model, total, breakdown:{fixedTokens,historyTokens,recallReserve,draftTokens}, accuracy:'approx' / 'rough', componentAccuracy, countedBy, scope:'next_request_estimate'}` 或 `{status:'unavailable', model, reason}` |

四个函数是记忆模块唯一计数接口（阈值判断、选批、注入截断、后台请求准入与面板预览都只经它们），不另写第二套分词或估算；完整返回值与语义见 `memory-retrieval.md` §5.6。`messages` 至少含 `messageid`、`text`、`is_system`、`extra[Symbol.for('ignore')]`。`source` 为 `auto` / `gateway` / `bytes`：`gateway` 经 `POST /memory/count`（plugin-3.4）取得；`bytes` 按文本 UTF-8 字节数 ÷ 3.35 向上取整，`tokenizer` 固定为 `{id:'bytes-3.35', family:'bytes', encoding:'utf-8', version:'1'}`，`countedBy:'bytes'`，只标 `rough`；`auto` 先试 `gateway`，不可用或范围不满足时退回 `bytes` 的 `rough` 结果。`request` 是最终请求视图 `{model, messages, tools?, tool_choice?, response_format?}`，经 `/memory/count` 计数。当前 Gateway 预检计数只提供 `scope:'request'`，所以 `message_text` / `visible_story` 的 `gateway` 来源返回 `{status:'unavailable', model, reason:'scope_unavailable'}`，`auto` 退回 `bytes`。`status:'unavailable'` 是正常失败结果，不抛异常、不返回 0；调用方不得继续做预算准入。

实现状态（2026-12-26）：已随实现批落地（`ui/token/estimator.mjs`、`ui/memory/request-hooks.mjs`；隔离测试通过，未实机验收）。`/memory/count`（plugin-3.4）与 `/memory/chat`（plugin-3.5）同批合入；状态分析、摘要、搜索、画像与面板都经这四个函数计数。

## memory-2. 记忆检索工具（设计稿，未实现；V1/V5 字段已收口）

| 工具 | 类型 | 参数 | 返回 |
|---|---|---|---|
| `read_summaries` | 读 | 全部可选、模型自选：`entities?`、`q?`（关键词数组，1–8 个）、`q_mode?`（`any` / `all`，默认 `any`）、`messageid_from?`、`messageid_to?`、`order?` | `{items:[{id,s,entities}],total}`；超限信封见 `memory-retrieval.md` §4.3；不分页 |

`read_summaries` 只基于有效 Entry：`status:'ok'`、所有来源 `hiddenByMemory:true`、当前隐藏且 `messageid/hash/role` 匹配。工具不做语义排序。按实体筛选时先把名字经人物名册展开为该角色的全部叫法，再匹配内联 `entities`；名册见 memory-4。

搜索模式的启用门槛：必须先取得插件设置的 `requestTokenBudget`，并取得 `memory-retrieval.md` §5.5 要求的精确请求计数。该上限是用户可调的插件请求预算，不是模型真实窗口，也不要求 Gateway 新增模型窗口字段。`requestTokenBudget` 或精确计数来源不可用时保持不可用，不派单、不用固定常数或 `contextTokenBudget` 替代；召回按 `empty + consumed:true` 收口，助手稳定显示不可用。其余门槛（Gateway 按用途放行检索/工具权益、仅走 chat completions、目标面须支持 `tool_choice:'required'`）见 `memory-retrieval.md` §4.2。

`Entry` 是一条事件摘要：`id`、`batchId`、`sources[{messageid,hash,role,hiddenByMemory}]`、`rev`、`s`、`entities[{name,type,aliases?}]`（`type` 为 `character|object|other`）、`status:ok|stale|orphan`。实体与摘要内联存储，不单独维护实体表；`read_summaries` 只返回 `{id,s,entities}`，完整 Entry 由 `memory_get` 返回。最终搜索输出为 `{"ids":["1-1","1-2"]}`，数量不设上限，只能包含本次工具结果中出现过的摘要 id。注入时按模型顺序取前 3 个事件注入原文，其余事件只注入摘要 `s`；实际注入量受召回预算约束（`memory-retrieval.md` §4.5）。

搜索请求经 ST Chat Completions 生成端点发送（请求与响应形状见 `memory-retrieval.md` §4.2）；每轮发送前用 `countRequestTokens` 对最终请求（含 `tools` 与已回传的工具调用结果）计数，经 `POST /memory/count` 取得，`scope:'request'` 且 `accuracy:'exact'` 才发送。插件不设搜索超时，不自动重试；请求失败、计数不可用或循环超限按 `empty + consumed:true` 收口。`tools` 只含 `read_summaries`（入参 `READ_SUMMARIES_INPUT_SCHEMA`），非法入参回传 `{"error":"invalid_arguments"}`；最多 3 轮、累计最多 5 次工具调用。

## memory-3. 记忆助手工具（设计稿，未实现；工具与写协议已收口）

助手只走网关 Agent/MCP，不进入酒馆聊天上下文，也不调用 ST `generateRaw`。下表只列工具；权限、确认与撤销以 `memory-assistant.md` 为准，所有写工具都要用户先在对话里明确同意，写语义（`id/batchId/rev`、解除隐藏、失配重绑）见 `memory-retrieval.md` §3.3 与 §6。

| 工具 | 类型 | 说明 |
|---|---|---|
| `memory_search` / `memory_get` | 读 | 与召回搜索同一套检索逻辑，关键词（可多词，`q` 数组加 `q_mode`）从摘要里匹配，命中摘要直接带回对应原文（含手动隐藏的来源）；不带条件即列表；可按状态、实体、关键词与楼号筛选，含 `stale/orphan`，`scope` 另列墓碑与失败；按 `id` 读完整 Entry。按实体筛选时先经人物名册展开该角色的全部叫法 |
| `memory_patch` | 写 | 两种用法，分开调用：改 `s`、`entities`，带 `expected_rev`；系统字段只读。或带 `characters` 字段编辑人物名册（`{op:'new', name, aliases?}` / `{op:'alias', name, alias}` / `{op:'merge', from, into}`，与 LLM 报的名册改动同一套，见 `memory-retrieval.md` §6）；名册没有修订号，这一用法不带 `expected_rev`；改正式名与勾「始终注入」只在面板里做 |
| `memory_resummarize` | 写 | 按 `batchId` 重做一个压缩区间；请求形式与首次压缩相同，只换成该区间的楼层 |
| `config_get` / `config_patch` | 读 / 写 | `scope` 选 `summary`（摘要配置）或 `state`（`StateConfig`，含 `analysisInterval`）；只接受该 scope schema 的属性名，写入带 `expected_rev` |
| `state_get` | 读 | 按角色名（正式名或别称）读状态与渲染文本；省略角色名返回全部角色 |
| `state_patch` | 写 | 按 schema 改 `why`、`whyFrom`、`rel`、`commit` 条目、`arc.moments` 与 ext，带 `expected_rev` |
| `state_analyze` | 写 | 立即分析没分析过的楼层，每次 N 楼一个请求、连着跑到读完（N 即 `analysisInterval`，单位是条消息，1–30），请求形式与自动分析相同；写回分析字段与名册改动，不动 `ext` |
| `profile_get` | 读 | 入参 `scope: summary|analysis`，返回对应画像的 `text/locked/updatedAt` |
| `profile_patch` | 写 | 入参 `scope`、`text`、`expected_updatedAt`；按用户要求改对应画像的 `text` |
| `chat_context` / `docs_search` | 读 | 当前聊天可见楼、文档检索 |

用户同意前不写数据、不调用模型。

## memory-4. 长期状态与画像（面板与后台流程已实现，未实机验收；助手工具未实现；V3 字段已收口）

| 数据 | 说明 |
|---|---|
| `chat_metadata.apercus_memory` | `schema`、`config`、`entries`、`characters`（人物名册 `{id,name,aliases,alwaysInject}`）、`recall`、`epoch`、`nextBatchId`、`excluded`、`lastCompression`、`failures` 等；完整结构见 `memory-retrieval.md` §2 |
| `chat_metadata.apercus_state` | `schema`、`epoch`、`blocks`（按名册角色 `id`）、`recentDiffs`、`previous`、`history`、`config`、`progress`（`{messageid, hash}`） |
| `StateBlock` | `rev/why/whyFrom/rel/commit/arc/ext`（别称在人物名册，不在状态块） |
| `StateConfig` | `rev/enabled/maxCommit/analysisInterval` |
| `extension_settings.apercus_state_profile` | `schema` + `summaryProfile` / `analysisProfile`（各 `text/locked/updatedAt`）；前者只注入摘要生成，后者只注入状态分析 |

画像学习：摘要画像 / 分析画像编辑器的「应用并学习」只处理该份画像（旧 `text`、用户手动保存的新 `text` 与字段级 diff），经 `POST /memory/chat`（plugin-3.5，`task:'profile'`）发送；输出为去除首尾空白的纯文本、≤12000 字。发送前 `requestTokenBudget` 有效，且 `countRequestTokens` 给出 `scope:'request'`、`exact`（或来源明确给出保守上界的 `approx`）的完整请求计数，加输出预留 16384 ≤ `requestTokenBudget`；否则不发送，保留手动保存的版本并提示。学习结果展示 diff，用户确认后写入并只复核这一份的 `updatedAt`；失败保留手动版本、不自动重试。完整规则见 `long-term-state.md` §6.2。

写协议：接受旧快照的助手写入带 `expected_rev` 或 `expected_updatedAt`；`state_analyze` 基于当前状态执行，不带快照。`memory_resummarize` 不带快照，执行前重新核对压缩区间全部来源的坐标与 hash。确认走对话里的 IDE 逻辑：用户明确同意后助手才调用写工具，插件不另设确认面板，也不设 `dry_run` / `snapshot_token`。完整 schema 见 `long-term-state.md`。

实现状态（2026-12-26）：已随实现批落地面板与后台流程（`state-panel.mjs`、`profile-panel.mjs`、`ui/memory/feature.mjs`、`compression-flow.mjs`、`recall-search.mjs` 等；隔离测试通过，未实机验收）。上表里有三处由记忆面板在界面层直接读写（经 SillyTavern 的 `saveMetadata`，不经 HTTP 路由）：`apercus_memory.characters`（人物名册）、`apercus_memory.config`（摘要配置：聊天没有配置时表单预填文档默认值与 `memory-retrieval.md` §3 的默认摘要提示词，首次保存 `rev` 为 1）、`apercus_state.config`（分析设置）。后两处的写入带它所依据的 `rev`，对不上就不写，并重新载入现存设置。状态分析的写回（`blocks`、`progress`、`history`）、画像存取与学习、摘要请求与 Entry 写回、召回搜索执行已接入；助手工具依赖网关 Agent/MCP 契约，未落地前保持不可用。

## plugin-5. 变更纪律

- 新增或修改插件路由、字段、错误码，或限流、同源、写副作用等行为语义：契约变更走独立 docs PR，先改本文并在 `api-changelog.md` 登记，合入后再改实现与测试。
- 记忆接口未实现前不得暴露为 HTTP 路由；网关侧字段、错误码与权限以 Gateway 仓库为准，本仓库不新增、不重新定义。
