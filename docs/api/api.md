# 插件 API 接口规格

> v0.45。登记 17 条插件内部路由：14 条沿用 v0.42 的登记（含 `POST /relay-sync`；`/login` 仍为固定 501 的保留骨架），`/memory/count`、`/memory/chat` 为记忆后台请求，`/memory/metadata` 为记忆 metadata 唯一持久化入口（v0.43–v0.45 登记，已随实现批接入；隔离测试通过，未实机验收）。非 chat 面（`anthropic` / `responses`）走固定回环中继（`127.0.0.1:17861`，不挂在 `/api/plugins`，不入本路由表）；服务端与 UI 共用编译期协议面门控，在网关正式批准并交付 relay credential 凭据类型且通过真实 ST 门控前，face 保持关闭。memory-* 是 #4 三篇设计稿的接口摘要：memory-1 四个估算函数为唯一计数接口，新增插件本地分词、官方预检与主响应真实 usage 三种来源；memory-2/3 工具未实现为 HTTP 路由；memory-4 的 `chat_metadata` 写回经 plugin-3.7。模型表现的正式路由契约见 plugin-2.5。变更记录：[api-changelog.md](api-changelog.md)。
> 实现依赖与核对基准见 [api-changelog.md](api-changelog.md)。
> 本文只写插件内部契约；网关侧端点、字段、错误码与权限不在本仓库重新定义，以 Gateway 仓库 `docs/api/api.md` 为准。

## general-1. 范围与全局约定

| 项 | 约定 |
|---|---|
| 挂载前缀 | `/api/plugins/apercus-gateway` |
| 传输 | UTF-8 JSON；成功响应由各端点定义；中继请求体、中继上游响应体与网关客户端响应体按严格 UTF-8 解码（非法/截断字节 fail-closed，不替换为 U+FFFD；网关响应解码失败按对应固定错误返回（查询面按 502 `upstream_invalid_response`）） |
| 缓存 | 所有响应 `Cache-Control: no-store` |
| 响应头 | `Content-Type: application/json; charset=utf-8`、`X-Content-Type-Options: nosniff` |
| 身份 | 只取 ST 注入的 `req.user.directories`；不读请求中的 user id，不回落默认用户 |
| 启动 | 插件 `init()` 挂载路由不等待启动归属清理完成；各插件路由在进入处理器前等待该请求 root 的启动清理落定（未知 root 回退等待全局启动清理完成），多用户并发启动时各 root 独立等待自己的清理完成、互不阻塞；中继运行时在清理完成前没有内存映射（fail-closed）。启动阶段只做清理与归属撤销，不签发 relay credential、不激活映射、不查询模型目录：对存在 `relay_ownership` 或已释放 attempt 的用户逐用户撤销映射，settings 可读且 `custom_url` 精确等于记录目标时原子清 relay URL（否则不写/不碰当前 URL），按归属清理插件自有 `api_key_custom` 条目与 `relay_ownership`；settings 不可读、URL 清理失败/未确认或重读绑定失败时保留 `relay_ownership` 供下次启动重试，只清已知插件条目且不宣称已清理；仅 prepare 未持久化（`pending` 无 `new_fingerprint`、无 `active` 归属且 URL 不匹配）且 settings 仍精确处于 chat 网关模式时只清 stale pending、保留 chat 网关 key 与 URL（清理成功后重读信封，仍有 active 归属则继续按归属清理；`pending_has_credential` 按 fail-closed 全量清理；其余清理失败保留 chat 网关 key/URL 与归属并记为失败供下次启动重试）；当前持久化 `attempt_id` 命中 `released_attempts`（已释放墓碑）时按上述清理处理；即使 `relay_ownership` 为空（chat 接入）也重试清理插件自有 `api_key_custom` 条目（不碰用户自有值/非 relay URL）。`exit()`/中继停止时取消在途启动清理，清 URL/清理插件产物过程中停止后续破坏性步骤，`clearRelayPendingOwnership` 清理 pending 归属同样接收停止检查，在加载/读盘/写信封前响应停止信号并保留 pending；`init()` 先校验并构造 core、挂载路由，再启动中继监听与后台清理，core 构造失败不留下监听器或后台清理任务。 |
| 凭据 | 服务端只写 `apercus_gateway` 与 `api_key_custom`；写失败不标记已授权。`apercus_gateway` 是封闭字段信封：`version`、`login_credential`、`key`、`username`、可选 `custom_keys`（≤8）、可选 `auth_generation`、可选 `attempt_id`（最近一次接入的当前令牌，`[A-Za-z0-9_-]{1,128}`；同账号同 key 重连保留、换账号/换 key 清空、服务端轮换与 `pending_only` 清理写入新的随机令牌）、可选 `released_attempts`（已取消/释放接入令牌的有界墓碑列表，≤32、去重、每项 `[A-Za-z0-9_-]{1,128}`；所有重写信封路径保留并追加，截断时不得淘汰当前 `attempt_id` 的墓碑，换账号/换 key 重绑保留既有墓碑但清空当前 `attempt_id`，进程重启后仍拒绝迟到的 `/apply-model` 与 `/relay-sync`；坏项/重复/超限按解析失败；当前 `attempt_id` 命中 `released_attempts` 时，启动核对、重连/回填恢复与运行时核对不得重新激活旧映射，按 fail-closed 清理插件产物）、可选 `relay_ownership`（只存 relay credential 的 SHA-256 指纹，`active` / `pending` / 有界 `history`；轮换截断 history 前先清理被淘汰指纹仍残留的 `api_key_custom` 条目并读回确认，清不掉则中止轮换保留原归属）；未知字段解析失败。进入非 chat 时删除 ST `api_key_custom` 中插件自有网关键条目（信封保留网关 key 供切回 chat）；raw relay credential 只允许存 ST `api_key_custom` active 条目，由服务端生成并仅经 `/relay-sync` 写入 |
| 上游目标 | 出站只有编译期常量：网关 `https://gateway.apercus.ai`、数据面 `https://api.apercus.ai`（含 `/v1/chat/completions`、`/v1/responses`、`/v1/messages`）；固定回环监听 `127.0.0.1:17861` 与 relay 目标 URL 同为编译期常量；禁止请求方覆盖，不跟随重定向；中继运行时每个请求在绑定/归属核对后再次读取 settings，前置不满足或 `custom_url` 不等于当前映射 base 时返回 401 `relay_unauthorized`；入站请求 `Content-Type` 须为严格 `application/json`（允许 `;` 后参数，拒绝 `application/json-patch+json` 等后缀，否则 400 `relay_invalid_request`）；非法 UTF-8 请求 400 `relay_invalid_request`，请求体读取超时 60 秒 408 `relay_request_timeout` 并释放并发槽，非流式上游非法 UTF-8 502 `relay_upstream_invalid_response`，非流式上游 `Content-Type` 须为 `application/json`、流式须为 `text/event-stream`（严格媒体类型，带后缀等不合约值按响应形态无效 502），SSE 流按是否已提交映射 502 `relay_upstream_invalid_response` 或固定 `relay_stream_failed` 帧；GET `/<face>/v1/models` 的网关响应形态不合约（含非法 UTF-8）返回 502 `relay_upstream_invalid_response`；中继上游 401 触发一次 key 刷新：刷新成功后按适配器复核 relay Custom 后置条件，仍待清理时 fail-closed 撤销该用户映射，随后执行统一运行时复核处理 settings/归属漂移 |
| 部署前置 | 启用非 chat 面必须满足 ST 访问认证/可信反代、`hostWhitelist`、CSRF、`requestProxy.bypass` 含 loopback、`privateAddressWhitelist` 含 loopback、`allowKeysExposure: false`、ST 日志级别/访问控制；同机只有一个 ST 实例可启用非 chat（`settings.json` 同步读-改-写只保证单进程内与 ST 同步保存互斥，不支持多进程并发写 settings.json）；`settings.json` 服务端只做原子读-改-写，仅清精确匹配的插件 relay URL、保留无关配置（写回时仅替换匹配的 `custom_url` 字符串值，保留其余原始字节、数字字面量与格式），写失败不跳过撤销/删除 secret |
| 上游响应体 | 成功响应默认上限 512 KiB；网关面超限按 502 `upstream_unavailable`，`/plan`、`/memory/chat` 超限按 502 `upstream_invalid_response`，`/memory/count` 超限按 200 `unavailable` + `count_invalid_response`；超限正文不解析、不回显。非 2xx 先快照状态码，读错误体失败只当拿不到 code；账户摘要按 plugin-2.4 的白名单决定透传 403/503 或折叠 502 |
| 网关字段 | 查询面会投影或透传网关字段。本文只描述插件自己的投影与校验：字段名、类型、插件写死的取值和格式上限；字段的业务语义、合法取值与业务错误码以 Gateway 契约为准，不在本仓库定义 |
| 浏览器 | 不写 `localStorage`/`sessionStorage`；不保存或回显原始 key、登录凭据、`Authorization`、Cookie |
| 状态分层 | 「已授权」不等于「已连接」；`connected` 恒 `false`，酒馆连接态由 UI 读取 ST |
| 世代 | API 字段 `auth_generation` 是持久化账号代际，非空字符串、≤64、不含控制字符；换账号/换 key 的重绑铸新值，同账号同 key 重连保留既有值（老信封缺失则补铸），其余普通写入原样保留，老记录缺失时由服务端惰性回填。服务端内存中的绑定状态 epoch 不对外暴露。`binding_changed` 错误码只由查询面返回，具体触发见 general-2 与 plugin-2.4；写面（`/connect`、`/apply-model`、`/plan`、`/memory/chat`、`/memory/count`）的同类冲突返回 409 `not_connected`，其中 `/apply-model`（含 logout/重绑/epoch 变化/登录失效/已成功 release 的 `attempt_id`）与 `/relay-sync` 的 409 `not_connected` 错误体额外带 `binding_changed:true`，见各端点。重绑会同时更新二者；`binding_changed` 不保证 `auth_generation` 未变，客户端不得假设其未变 |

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
| `GET /status` | 可能探活刷新信封（超过 8 把 key 时淘汰最旧的 key 并删除其 Custom 条目）、回填 `auth_generation`（回填后若存在本进程已铸出的 relay 映射，按新代际恢复/刷新并复核，无法恢复则撤销陈旧映射）、在 Custom URL 仍指向网关时重试 Custom 同步（否则保留待同步标记；settings 不可读时不写 Custom，仅保留待同步标记）、结算延迟失效；探活 401 且内部 epoch 未变时：无连接会话且非发起中则按查询面同一流程清理两个命名空间并挂失效标记，复读失败只登记延迟失效；有连接会话或正在发起时只登记延迟失效；epoch 已变时忽略迟到结果，不清理；logout 在飞时跳过探活与 Custom 同步重试，并按 invalid 回答；无既有 `login_invalidated` 标记时为暂态 `login_invalid_pending`；relay 状态读取完成后重读绑定并复核失效/logout，期间绑定变化或失效时隐藏 relay faces，不得返回旧 authorized |
| `GET /account-summary` | 老信封缺世代时回填 `auth_generation` 并写盘；与 `/status` 一致，回填后按新代际恢复/刷新本进程已铸出的 relay 映射并复核，无法恢复则撤销陈旧映射 |
| `POST /connect` | 入口先复核 relay 映射，离开 relay 目标或映射漂移时撤销内存映射（含复用既有会话的提前返回分支）；`finally` 结算延迟失效，可能清理已撤销凭据的信封 |
| `GET /connect/status` | 入口与 `finally` 各结算一次延迟失效。批准后写 `apercus_gateway`：换账号或换 key 时先删旧绑定在 Custom 源里的插件自有 key，没清干净就不覆盖信封；写库失败保留取件重试；logout 在飞或内部 epoch 变化时丢弃取件并返回 `invalid`；已取到但未落盘的 approved 凭据被丢弃时尽力撤销，撤销失败不改变本次响应 |
| `POST /apply-model` | chat 面仅当 settings 可读且 `custom_url` 精确等于 `https://api.apercus.ai/v1`（chat 网关模式）时写 `api_key_custom` 与信封 `custom_keys`；若此时存在 `relay_ownership`，先从 relay 模式切回 chat：撤销内存映射并按归属清理插件 relay 条目与 `relay_ownership`（清不干净按写入部分失败 fail-closed，不写网关 key）。settings 不可读或模式不明一律 fail-closed，不写网关 key。非 chat 面只做 prepare：写 `relay_ownership.pending`（目标由服务端求值）并把本次 `attempt_id` 持久化到信封 `attempt_id` 后确认落盘，返回 `attempt_id` 供 `/release-custom-key` 同目标清理栅栏，不写 `api_key_custom`、不要求当前 URL 等于目标；chat 面同样把本次 `attempt_id` 写入信封（即使 `custom_keys` 已含当前 key 也重写信封）；写 pending 前重读 settings 同时复核 URL/model 与 relay 前置（注入/后处理等）；仅 prepare 留下且尚无 `new_fingerprint`、当前 settings URL 已不指向该 pending 目标、且不在本进程刚 prepare 的 60 秒窗口内的 stale pending，可在用户重试本路由时先清除再重新 prepare（已持久化 pending 或已写凭据的 pending 仍拒绝）。写前/写后重读 settings 发现漂移时，若存在 relay 归属且 URL 已指向第三方或 settings 不可读，先撤销映射并按归属清理插件 active/pending 凭据、relay URL 与归属；否则仅按本次 `attempt_id` 取消 pending；错误体带 `settings_changed:true`，active 凭据清理失败额外带 `active_cleanup_failed:true`。模型目录查询 401 与查询面 401 同口径：在 root 锁内复核 epoch/logout/在途连接后当场清理绑定或登记延迟失效，再返回 409（不会只回 409 而 `/status` 仍显示 authorized）。完全未落盘失败（chat 面：从 relay 切回 chat 的归属清理失败/冲突，或 `writeCustomSourceKey` 返回 known 且 customWritten/envelopeWritten 均为 false；非 chat prepare 非 partial 失败）时回滚本次内存 `attempt_id` 到此前令牌：若适配器回滚未把该失败 `attempt_id` 写入持久化信封，此后携带该失败令牌的 `/release-custom-key` 按非当前接入返回 `superseded` 并记墓碑；若适配器回滚已把该 `attempt_id` 透传写入持久化信封，则按持久化当前接入继续清理；partial 或结果未知保留新令牌。超过 8 个时淘汰最旧的 key 并删除其 Custom 条目，清不掉就拒绝写入 |
| `POST /relay-sync` | 请求可选 `{attempt_id?:string}`（严格白名单，体上限 1 KiB，非法 422 且不撤销映射）；携带 `attempt_id` 时须与当前进程已知接入（若有）及持久化信封 `attempt_id` 一致，不匹配 409 `not_connected`（带 `binding_changed:true`）且不轮换/不撤销/不清理；attempt 校验先于运行时归属核对，迟到的旧 attempt 不会触发清理或撤销（即使 settings 不可读）；匹配时轮换保留该令牌，未携带时非幂等轮换写入新的服务端随机令牌以作废旧接入；在用户锁内按服务端门控重新核对模型/face/settings 与归属，模型目录查询与前置态读取完成后、写凭据前再次读取 settings 并复核前置/URL/model 与 epoch，模型目录查询 401 与查询面 401 同口径在锁内清理或登记延迟失效后再返回 409；非幂等轮换先撤销旧内存映射并中止该用户在中继上的在途请求，再写新 relay credential 到 `api_key_custom` 并读回、清理所有其他插件自有条目并读回确认只剩当前 active relay credential、更新 `relay_ownership.active` 清除 pending，确认后才激活内存映射；重复调用一致则幂等不重写 secret；存在 active+pending 且 pending 目标不同于 active、settings URL 仍等于 active base 时按 active 做非破坏性幂等确认（一致则 200 不轮换并保留 pending；不一致则 422 保留 active 凭据/pending，请求期间 URL 已漂到 pending target 时撤销旧 active 运行时映射并中止在途请求，否则保留映射；不按漂移清理）；失败撤销旧映射、不回显凭据；持久化 settings 偏离目标/不可读时先按归属清除可能外送的插件 relay credential 与 `relay_ownership`（不改 URL）并在错误体带 `settings_changed:true`（清不掉返回 502 partial）；写库时发现非插件/残留 Custom 条目（`nonplugin_entry` / `nonplugin_or_residual_entry`）重读最新信封并按归属清理插件条目、归属与精确 relay URL（残留分支须带上已提交的 `pending.new_fingerprint`），清不掉返回 502 partial；409 `not_connected` 错误体带 `binding_changed:true`；其余写凭据前失败保留 pending 供清理/重试，写凭据后 settings/epoch 复核或激活失败时先按归属清除已提交的 relay credential 与 `relay_ownership`（不改 URL），清不掉返回 502 `custom_source_write_partial` 并保留归属供清理 |
| `POST /plan` | 数据面 401 时刷新信封（同样受 8 把 key 上限约束）并尽力同步 Custom；Custom URL 已不指向网关时不写 Custom，保留待同步标记（settings 不可读时不写 Custom，仅保留待同步标记）；刷新时撞到查询面 401 且连接在途或发起中，只登记延迟失效，不当场清理；logout 在飞时不登记、不清理（清理归 logout 收尾），直接按 409 `not_connected` 回答 |
| `POST /logout` | 清理插件自有凭据；撤销信封中的登录凭据及已取到但未落盘的 approved 凭据（去重）。仅当至少有一条凭据、全部撤销成功（网关 204，或 401 表示已撤销）且信封读取成功时 `remote_revoked:true`；没有可撤销凭据、任一撤销失败或信封读取失败为 `false`，不阻止本地清理。有信封时若 settings 不可读或 relay URL 清理失败/结果未确认，保留信封与 `relay_ownership` 供重启/重试，返回 502 `logout_local_clear_failed`，不谎报本地已清 |
| `POST /release-custom-key` | 可选携带 `attempt_id`、`auth_generation` 与 `pending_only`：`pending_only:true` 仅清除 prepare-only pending（尚无 `new_fingerprint`），不撤销 active 映射、不清 active 凭据/URL，保留 active 归属并返回 `{cleared:true,pending_only:true}`（带可读磁盘快照；无 pending 返回 `{cleared:false, reason:"not_pending"}`，pending 已有 `new_fingerprint` 返回 `{cleared:false, reason:"pending_has_credential"}`，存储/读取/冲突等失败返回 `{cleared:false, reason:"pending_clear_failed"}`；无 pending、pending 已有 `new_fingerprint` 或清理前校验/写入失败时不写墓碑、不轮换持久化 `attempt_id`；若原子写入已完成但随后回读核对失败，服务端仍返回 `pending_clear_failed` 表示结果不确定，此时 pending 清除、墓碑追加与 `attempt_id` 轮换可能已落盘，UI 不得据此退回完整清理）；携带 `attempt_id` 时仅在 pending 清理成功的同一次信封写入中原子追加墓碑并作废内存中的当前接入令牌（迟到的同 attempt 全量 release 返回 `superseded`）；未携带 `attempt_id` 且非 `pending_only` 的无条件清理会作废内存当前接入令牌（置为 superseded 哨兵），仅 `pending_only` 未携带 `attempt_id` 时不改变内存中的 active 接入令牌（持久化 `attempt_id` 仍换成新的服务端随机令牌）。其余语义：内存当前接入与请求不同（或已被换绑/退出/无条件清理作废的哨兵）时先重读持久化信封：读取失败则记录该 attempt 的内存墓碑并返回 `{cleared:false, reason:"read_failed"}`（阻止迟到的同 attempt apply/sync 写入或激活）；持久化信封 `attempt_id` 等于请求且未记入 `released_attempts` 时按当前接入继续清理（不提前按 `superseded` 返回）；持久化 `attempt_id` 不同或已释放时返回 `superseded`（记墓碑）且不撤销/不清理；匹配当前接入时清理；被回滚的完全未落盘失败令牌视为非当前接入，携带其释放返回 `superseded` 并记墓碑；服务重启后进程内无接入记录时必须同时携带与当前持久化绑定一致的 `auth_generation` 与信封 `attempt_id`（缺失或不匹配按 `superseded` 拒绝，防止换号或较新接入激活后旧标签页误删当前凭据；其中请求 `attempt_id` 等于持久化当前接入但 `auth_generation` 缺失或不匹配时拒绝且不写墓碑，避免把当前接入误标为已释放）；无持久化绑定时未携带 `attempt_id` 的无条件清理仍按幂等清理处理，携带 `attempt_id` 因无法把墓碑落盘返回 `{cleared:false}`；`pending_only:true` 清理成功时把持久化 `attempt_id` 换成新的服务端随机令牌；清理撤销该用户内存中的 relay 映射并按归属清理插件自有 `api_key_custom` 条目（chat 网关 key 与 relay 指纹）并读回确认；未携带 `attempt_id` 且非 `pending_only` 时保持无条件清理语义并作废旧接入令牌。仅当保存的 `custom_url` 精确等于插件 relay 目标时原子清 URL；清理确认后才清 `relay_ownership`，失败保留供重试；用户自有值不动。清理成功且适配器报告 URL 清理结果时，200 响应额外带 `url_cleared`（服务器是否真的清掉了磁盘 relay URL）并在磁盘 settings 可读时附 `current_custom_url`/`current_custom_model`，供 UI 识别其他标签页已改成第三方/网关 base 的情况，避免旧快照覆盖；墓碑落盘失败（`recordReleasedAttempt` 返回非 ok、`persisted:false` 或抛错）时不继续清理并返回 `{cleared:false}`，不谎报已取消/已清理；无 `attempt_id` 的无条件清理在 root 锁内记录当时最大 `/apply-model` 请求序号作为屏障，拒绝此前已进入但尚未拿锁的迟到 apply（409 `not_connected` 带 `binding_changed:true`，若携带 `attempt_id` 同时持久化其墓碑）；无条件与当前 attempt 取消在墓碑落盘前先撤销该用户内存映射（当前 attempt 的 `pending_only` 除外），墓碑落盘失败或清理失败后映射仍保持撤销；`/relay-sync` 同时拒绝内存已记墓碑的 `attempt_id`（即使持久化墓碑写入失败） |
| `POST /memory/chat`、`POST /memory/count` | 数据面 401 时刷新信封：副作用与 `POST /plan` 完全相同（见 `POST /plan` 行） |
| `POST /memory/metadata` | 只写当前用户目录下目标聊天 JSONL 的首行 `chat_metadata`：替换 `patch` 指定的 `apercus_memory` / `apercus_state` 命名空间，并生成新 UUID 写入 `chat_metadata.integrity`；保留 BOM、原换行风格与后续消息字节。按 root 串行；失败保留原文件并清理临时文件 |
| 查询面 401 | `/keys`、`/models`、`/balance`、`/account-summary`、`/model-health`：logout 在飞或内部 epoch 已变时返回 409 `binding_changed`，不登记、不清理；epoch 未变且无在途操作时，仅当复读到的信封凭据等于本次 401 的凭据才清理 `apercus_gateway` 与插件自有 `api_key_custom`；对不上时不清理、不登记，`/keys`、`/models`、`/model-health`、`/balance` 回 409 `not_connected`（固定失效文案），`/account-summary` 回 409 `binding_changed`；连接在途、发起中或复读失败时只登记延迟失效。`/plan`、`/memory/chat`、`/memory/count` 刷新 key 的 401 副作用相同，但冲突按该端点说明返回 409 `not_connected` |

## general-3. 错误信封与状态码

```json
{ "error": { "code": "not_connected", "message": "..." } }
```

`/relay-sync` 检测到持久化 settings 在请求期间偏离目标（URL/model/前置变化或不可读）时，错误体额外带 `settings_changed: true`；`/relay-sync` 与 `/apply-model` 的 409 `not_connected`（logout/重绑/epoch 变化/登录失效/`attempt_id` 不匹配）错误体额外带 `binding_changed: true`。客户端不得据这两类错误用旧内存快照回滚并覆盖磁盘上可能更新的设置。UI 收到带安全快照的 `settings_changed`/`binding_changed` 错误或 release 快照时（涵盖 `/apply-model`、`/relay-sync` 与状态刷新触发的同步），按字段校验新鲜度：仅当本页当前 `custom_url`（或 `custom_model`）仍等于对应请求发起时的值、或快照值已等于当前值时才写入该字段；请求期间用户改成更新值的字段不覆盖并触发一次新的 `/status` 刷新。`/relay-sync` 与 `/apply-model` 的 `settings_changed`/`binding_changed` 错误在磁盘 settings 可读且 URL 可安全展示时还可附带当前 `current_custom_url` 与 `current_custom_model`；该新鲜度对齐同样适用于 `/apply-model` 的 chat/非 chat 失败分支与 relay 恢复 prepare/sync 的 `binding_changed` 错误，响应无安全快照时刷新 `/status` 并保留当前内存，不得继续用旧值覆盖磁盘（字符串，不含凭据），供 UI 将内存对齐到磁盘值，避免后续保存用旧值覆盖新设置；`/release-custom-key` 成功响应也可附带这两个字段与 `url_cleared`（见 plugin-3.3）。URL 为空串或解析后不含 userinfo、query、fragment 时才输出快照；URL 含凭据风险（userinfo/query/fragment）、不可解析或字段非字符串时两个字段一并省略，客户端按未知漂移 fail-closed，不得回显或覆盖。

| HTTP | code | 说明 |
|---|---|---|
| 401 | `unauthorized` | 缺少 `req.user` |
| 403 | `forbidden` | 用户目录缺失或非法；或 `POST /memory/metadata` 的目标目录、真实路径越界或包含符号链接 / reparse point |
| 403 | `host_not_allowed` | Host 不在允许清单 |
| 403 | `origin_forbidden` | 跨源写请求、跨站查询，或 `/connect/status` 不满足专用同源 |
| 404 | `chat_not_found` | 仅 `POST /memory/metadata`：目标聊天文件不存在 |
| 408 | `relay_request_timeout` | 固定回环中继读取请求体超时（60 秒）；仅中继端点返回，插件内部路由不产生 |
| 409 | `not_connected` | 无绑定、登录失效或连接冲突；登录失效的 `message` 固定为「登录已失效或已撤销，请重新连接 Apercus 网关。」，409 客户端按该文本识别登录失效并按失效清理。该文本不保证服务端已完成绑定清理：`/plan`、`/memory/chat`、`/memory/count` 的凭据不匹配、复读失败等未确认分支，`/apply-model` 与 `/relay-sync` 的模型目录 401 在途连接/复读失败延迟分支，以及 `/keys`、`/models`、`/model-health`、`/balance` 的 401 凭据不匹配分支也会返回它；最终以 `GET /status` 的 `state` / `reason` 为准。`GET /status` 200 的 invalid 响应也使用该 message，但终态/暂态只看 `reason` |
| 409 | `binding_changed` | 服务端绑定状态 epoch 变化，或服务端无法确认绑定仍属本请求；仅查询面 `/keys`、`/models`、`/balance`、`/account-summary`、`/model-health` 返回，含其 401 遇 logout 在飞、连接在途或复读失败；`/account-summary` 回填后仍无可用代际时也返回。写面 `/connect`、`/apply-model`、`/plan`、`/memory/chat`、`/memory/count` 的同类冲突返回 409 `not_connected` |
| 409 | `logout_in_flight` | 退出登录进行中；仅 `/account-summary` |
| 409 | `metadata_conflict` | 仅 `POST /memory/metadata`：磁盘 `integrity` 与 `expectedIntegrity` 不一致、磁盘 `integrity` 缺失 / 空时不满足引导条件（`initialize:true`、非空 `expectedIntegrity`、目标 header 中 `apercus_memory` 与 `apercus_state` 均缺失或为空对象；任一命名空间非空或不是缺失 / 空对象同样 409），或读取 / 写入复核发现目标指纹变化（基线必须来自同一次读取或同一 fd 快照）；客户端丢弃本次写并重载，不自动重试 |
| 422 | `invalid_request` | 请求体字段、体积或目标标识不合法（含 `/memory/metadata` 的严格字段、4 MiB 上限、canonical 标识符、`avatarUrl` 须以 `.png` 结尾与 `__proto__` 键）；`/apply-model` 非 chat prepare 的前置态不满足（第三方 URL、非插件 `api_key_custom` 条目、模型无可用已验证 face、自定义注入/后处理启用、旧 pending 未清）；或 chat 写入前 settings 不可读/不处于 chat 网关模式。读取 settings.json 时优先取 `oai_settings.custom_url`，`oai_settings` 缺失或为 null/基本类型时回退顶层 `custom_url`；`oai_settings` 为数组时按对象处理（通常取不到字符串 `custom_url`，按空串处理）；可解析且顶层为对象或数组时，该源缺失或非字符串按空串处理；顶层为 null/基本类型、文件缺失或 JSON 损坏时视为不可读并 fail-closed，不再放行写入网关 key |
| 429 | `rate_limited` | 按用户的固定窗口限流；查询面另按登录凭据分桶 |
| 501 | `pass_binding_unavailable` | 仅 `POST /login` 的保留骨架：登录/凭据交付未开放。`GET /status` 200 响应里的同名 `code` 只表示未连接，不代表 `/connect` 未开放 |
| 502 | `upstream_unavailable` | 上游调用失败 |
| 502 | `binding_invalidated` | 数据面 401 且刷新无法恢复；仅 `/plan`、`/memory/chat`、`/memory/count` |
| 502 | `upstream_invalid_response` | 上游响应不合约，整包拒绝 |
| 502 | `custom_source_write_failed` | Custom 源 key 明确未写入 |
| 502 | `custom_source_write_partial` | Custom 源 key 已写或写入结果不确定 |
| 502 | `logout_local_clear_failed` | 退出时本地凭据清理失败 |
| 500 | `metadata_write_failed` | 仅 `POST /memory/metadata`：空文件、损坏 header、非对象 `chat_metadata` 等解析前置失败，或临时文件创建、写入、rename、清理失败；原文件保留 |
| 503 | `relay_unavailable` | 固定回环中继未绑定（端口占用/监听失败）；非 chat `/apply-model` prepare 与 `/relay-sync` 返回 |
| 500 | `internal_error` | 未归类内部错误 |

> 上游/网关错误由插件折叠为 502，不展开网关错误码；插件不产生 504（`/memory/count` 的上游 504 按 200 `unavailable` + `count_timeout` 回答，见 plugin-3.5）。账户摘要仅透传 `(403, quota_relation_invalid)` 与 `(503, quota_unavailable)` 两对状态/错误码，message 用插件固定文案；其余 403/503 折叠为 502 `upstream_unavailable`，不转发上游正文。

固定回环中继端点（`127.0.0.1:17861`，不挂在 `/api/plugins`，不登记在 plugin-0 路由表）使用同一 `{error:{code,message}}` 固定错误体，以下错误码仅中继端点返回：

| HTTP/位置 | code | 说明 |
|---|---|---|
| 400 | `relay_invalid_request` | 请求体 JSON/字段/模型/stream 等请求形态不合约；不转发上游正文 |
| 400 | `relay_upstream_rejected` | 上游 400 映射；不转发上游正文 |
| 401 | `relay_unauthorized` | 缺少/错误/已撤销 relay bearer，或绑定、归属、settings 前置复核不通过 |
| 401 | `relay_upstream_unauthorized` | 上游 401 且 key 刷新无法恢复 |
| 403 | `relay_forbidden` | Host/Origin/Sec-Fetch 边界拒绝 |
| 403 | `relay_upstream_forbidden` | 上游 403 映射 |
| 404 | `relay_not_found` | 未知路径/方法、未验证或未挂载 face、凭据与 face 不匹配 |
| 404 | `relay_model_unavailable` | 上游 404 映射 |
| 413 | `relay_payload_too_large` | 请求体超过中继上限 |
| 413 | `relay_upstream_too_large` | 上游 413 映射 |
| 422 | `relay_upstream_invalid` | 上游 422 映射 |
| 429 | `relay_rate_limited` | 上游 429 映射；保留合法 `Retry-After` |
| 502 | `relay_upstream_invalid_response` | 上游响应形态不合约、非法 UTF-8、非流式超限、非流式 `Content-Type` 非严格 `application/json` / 流式非严格 `text/event-stream` 等；含 `GET /<face>/v1/models` 的网关响应形态/UTF-8 错误 |
| 502 | `relay_upstream_unavailable` | 上游网络/5xx/其他失败；不自动重试 |
| 503 | `relay_busy` | 中继并发槽耗尽 |
| 504 | `relay_upstream_timeout` | 上游超时 |
| SSE 已提交帧 | `relay_stream_failed` | 流式响应已提交后的固定错误帧（不改变已发送的 HTTP 状态）；另见 408 `relay_request_timeout` 行 |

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
| POST `/apply-model` | ST 用户＋严格同源＋已授权 | chat 写 Custom 源 key；非 chat 只做 prepare |
| POST `/relay-sync` | ST 用户＋严格同源＋已授权 | 提交非 chat 中继凭据同步（唯一对外 HTTP 写路由） |
| POST `/release-custom-key` | ST 用户＋严格同源 | 撤销 relay 映射并清理插件自有 Custom 条目 |
| POST `/plan` | ST 用户＋严格同源＋已授权 | 防截断分节规划转发 |
| POST `/memory/count` | ST 用户＋严格同源＋已授权 | 官方请求预检计数与低频结构校准（只数、不发；接受完整请求视图含 `tools` / `response_format`；逐键与逐条消息不调用；已实现，隔离测试通过，未实机验收） |
| POST `/memory/chat` | ST 用户＋严格同源＋已授权 | 记忆后台模型请求转发（`task`: `state` / `summary` / `profile`；已实现，隔离测试通过，未实机验收） |
| POST `/memory/metadata` | ST 用户＋严格同源（不要求网关已授权） | 记忆 metadata 唯一持久化入口（写当前用户聊天 JSONL 头；`apercus_memory` / `apercus_state` 整命名空间替换；已实现，隔离测试通过，未实机验收） |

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
| `protocols` | object | `chat` / `anthropic` / `responses` 当前均 `false`（保持现状，不反映中继能力） |
| `relay` | object | `{base_url, faces, listening}`：固定中继基址、非 chat 可用面（已落地/已验证且满足网关挂载门控的适配器 ∩ 中继已绑定）与固定端口实际监听态 `listening:boolean`；`faces` 不含 `chat`，不返回 key、relay credential、绑定凭据或指纹；中继未监听或不可用时 `faces` 为 `[]`；存在归属时 `custom_url` 须为空串、网关 base 或归属目标（URL 指向另一编译期 relay 目标时 `faces` 为 `[]` 且保留映射），归属为空且存在绑定（例如启动清理保留另一面 URL）时任一编译期 relay 目标仍视为插件自有配置并允许广告可用面。不新增 `/relay-info`；UI 解析 `/status` 时若存在 `relay` 字段，要求 `faces` 为数组且 `listening` 必须为布尔值，缺失或非布尔按 `status_relay_invalid` 拒绝 |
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

错误：401 / 403 / 502。信封损坏或读盘失败时无法确认 Custom 归属，返回 502 `logout_local_clear_failed`；有信封时 settings 不可读或 relay URL 清理失败/结果未确认同样返回 502 并保留信封与 `relay_ownership` 供重试。暂时性读盘失败可重试 `/logout`；信封损坏无法由插件清理或覆盖，需手工清理 `apercus_gateway` secret，并到门户“退出所有酒馆插件”兜底撤销远端凭据。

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

请求：`{model:string, switchSource:boolean, attempt_id?:string}`，`model` 为非空、≤512 的字符串，`switchSource` 为布尔值，可选 `attempt_id` 为 `[A-Za-z0-9_-]{1,128}` 的客户端不透明接入标识。字段严格白名单，体上限 16 KiB。`switchSource` 只是 UI 确认标记，服务端只校验类型、不读取其值、不改变行为。请求体不接受 URL、face 或凭据；`attempt_id` 用于本次接入的同目标清理栅栏并持久化到信封 `attempt_id`（chat 写 key 与非 chat prepare 均登记），不作为凭据或身份。

`face` 只由服务端按当前绑定 `login_credential` 查询 `/api/plugin/me/models`（或严格校验的短期缓存）核对 `model` 可见及 `protocol_faces` 后，从模型可见面 ∩ 编译期 `VERIFIED_FACES` ∩ 中继可用面求值（`responses` 还需网关挂载门控）。模型不可见、无可用 face 或目录查询失败一律拒绝。

- **chat 面**：成功 200 `{status:"applied", model}`。写入前必须证明 settings 可读且 `custom_url` 精确等于 `https://api.apercus.ai/v1`；否则 422 `invalid_request`（带 `settings_changed:true` 与可安全展示的磁盘快照；或 409 模式冲突），不写 Custom key、不写信封。通过前置后登记本次 `attempt_id`（请求携带时用客户端值，否则服务端生成）并持久化到信封 `attempt_id`（即使 `custom_keys` 已含当前 key 也重写信封）供 `/release-custom-key` 栅栏。若存在 active/pending `relay_ownership`，先从 relay 模式切回 chat：撤销该用户内存映射并按归属清理插件 relay 条目与 `relay_ownership`（清不干净按 `custom_source_write_partial` fail-closed，不写网关 key）；随后写 `api_key_custom`，并把 key 记入信封 `custom_keys`（≤8）；不写 ST 的 source 设置；写后校验 active == 信封当前网关 key，并重读 settings 复核 `custom_url` 仍为网关 base；若写入期间被其他页面改成第三方/不可读，立刻按归属删除刚写入的插件 key（不改 URL），删除确认后返回 422 `invalid_request` 且带 `settings_changed:true` 与磁盘快照，删除失败或未确认返回 502 `custom_source_write_partial` 且带 `settings_changed:true`。读取 settings.json 时优先取 `oai_settings.custom_url`，`oai_settings` 缺失或为 null/基本类型时回退顶层 `custom_url`；`oai_settings` 为数组时按对象处理；可解析且顶层为对象或数组时，该源缺失或非字符串按空串处理；顶层为 null/基本类型、文件缺失或 JSON 损坏视为不可读并 fail-closed。完全未落盘失败（从 relay 切回 chat 的归属清理失败/冲突，或 `writeCustomSourceKey` 返回 known 且 customWritten/envelopeWritten 均为 false）时回滚本次内存 `attempt_id` 到此前令牌；partial 或结果未知保留新令牌供清理。
- **非 chat 面**：只做 prepare，成功 200 `{status:"prepared", model, face, base_url, attempt_id, settings_snapshot:{custom_url, custom_model}}`（不写 `api_key_custom`）。`settings_snapshot` 是服务端在写 pending 后最后一次观测到的磁盘 Custom 设置（非 chat 允许的 URL 仅为空串、网关 base 或固定 relay 目标，均为安全常量），UI 必须把它与本页发起 prepare 前的设置快照比对，不一致时不得持久化本页旧设置，须优先以 `pending_only:true` + `attempt_id` 仅清理 pending（保留既有 active relay 凭据/映射/URL；仅当响应明确为 `reason:"pending_has_credential"` 时才退回完整清理，`not_pending` 视同无需清理，`pending_clear_failed` 保留当前设置并报错、不得扩大成完整清理），并对齐到 release 响应快照（若有）；若 release 响应没有新鲜可用的磁盘快照，保留当前内存设置并刷新 `/status`，不得写回 prepare 阶段的旧 `settings_snapshot`。UI 在落盘后、`/relay-sync` 前与 `/relay-sync` 成功后都必须同时核对 `custom_url` 与 `custom_model` 未被改走；模型漂移时按 `attempt_id` 释放本次接入并以 release 响应快照对齐磁盘，不得用旧快照覆盖；取消/恢复流程中若用户只改了 `custom_model`，保留用户模型并只对齐服务器确认后的 URL，不恢复旧快照模型；release 报告 `url_cleared:true` 时漂移判定除 URL 外也核对 `current_custom_model` 与旧快照模型，模型变化同样按漂移保留用户模型。UI 对 `/apply-model`、`/relay-sync`（含状态刷新触发的无 attempt 同步）与 release 响应中的磁盘快照统一按字段做请求发起时新鲜度校验：只对齐请求期间未被用户改过的字段，改过的字段保留用户新值并刷新 `/status`；登录失效清理是否强清 Custom URL 以对齐后的当前内存 URL 判定，若快照因用户改成第三方而被丢弃则保留用户 URL；强清前还须确认当前 URL 仍明确属于插件目标且 URL/model 与清理开始前的基线一致，等待期间被其他标签页或用户改成更新的插件配置（换面/重连/改模型）时保留新配置，不得强清；清理失败分支同样只在当前 URL 属于插件目标时强清，不覆盖第三方 URL。非 chat prepare 成功响应在落盘前还必须核对当前设置仍等于请求发起时的值且服务器 `settings_snapshot` 与发起前快照一致；任一不一致按设置已变更清理 pending 并保留当前设置。非 chat prepare 写 pending 后服务端再次重读 settings 核对 URL/model 与 relay 前置：漂移时若存在 relay 归属且 URL 已指向第三方或 settings 不可读，先撤销映射并按归属清理 active/pending 插件凭据、relay URL 与归属（不碰第三方 URL），否则仅按本次 `attempt_id` 取消刚写入的 pending（带墓碑）。成功返回 422 `settings_changed` 与写后安全快照；pending 清理失败返回 502 `custom_source_write_partial` 且错误体带 `settings_changed:true` 与安全快照；active relay 凭据清理失败时错误体额外带 `active_cleanup_failed:true`，UI 必须重试全量清理，不得保留凭据与第三方 URL 配对；仅 pending 清理失败时 UI 只能重试 `pending_only`，不得升级为删除 active 映射/凭据的全量清理。写 pending 前的 settings 重读漂移同样执行上述 active 漂移清理与错误字段。成功响应的 `settings_snapshot` 取写后观测值。恢复 relay 模式时同样核对 prepare 返回的 `settings_snapshot` 与预期磁盘状态（release 后 URL 为空串；chat 失败恢复时 URL 为当前网关 base；模型为发起恢复前、即上一笔 release/接入请求之前预期的磁盘模型，调用方必须在 release/接入请求前采样基线，不得在 release 返回后再读取当前模型作为基线），不一致时只取消本次 prepare 的 pending（`pending_only:true` + `attempt_id`）并按 release 响应快照对齐磁盘；若 `pending_only` 清理失败（`pending_clear_failed` 等）则按清理未确认提示并保留当前设置，不得误报为其他页面修改设置；release 响应没有新鲜快照时保留当前内存并刷新 `/status`，不写回 prepare 快照，不继续落盘/同步；恢复路径的 prepare/sync 收到 `binding_changed`/`settings_changed` 或 release 被 `superseded`/跳过时，不得清空或回滚旧 URL 落盘，改为按新鲜度对齐服务端快照或刷新 `/status` 并标记磁盘漂移，调用方不得再执行清空落盘；恢复期间预设切换到不拥有 `custom_url` 的预设且 URL/model 未变时不得中止恢复，恢复继续完成并同步原生展示；只有落盘成功且模式与凭据（网关 key/relay 凭据）均恢复时 UI 才提示已恢复，部分恢复或失败如实提示未完全恢复；release 成功但未按旧快照恢复（预设接管同一 relay URL 或当前 URL 已变化）时也必须把本页内存对齐 release 磁盘快照（快照不可用或已过时则刷新 `/status`），不得保留已被服务端清空的 relay URL；取消/恢复失败且预设未变更时如实提示原 Custom 设置未能恢复，不得误报为预设已变更；release 成功响应带 `url_cleared` 但缺少安全磁盘快照（settings 不可读或 URL 含凭据风险被省略）时按未知漂移 fail-closed，不得按旧快照恢复或清空，保留当前内存并刷新 `/status`。登录失效清理在清理成功但响应没有安全磁盘快照（例如 `url_cleared` 为 true/false 但 URL 含凭据被服务端省略，或 settings 不可读）时不得强清落盘，保留当前内存设置并刷新 `/status`；清理失败但请求期间设置已被修改时同样保留当前设置并刷新 `/status`；清理实际执行但落盘未确认时提示未确认落盘；登录失效提示语按实际清空/保留/未确认结果如实显示。`attempt_id` 是不透明接入令牌（`[A-Za-z0-9_-]{1,128}`，不持久化 raw 凭据）：请求携带时服务端在写 pending 前登记、持久化到信封 `attempt_id` 并原样回显，使超时/响应丢失后的清理也能栅栏到本次接入；未携带时由服务端生成。同一 root 后续 prepare 会覆盖旧值（换账号/换 key 重绑清空，同账号同 key 重连保留），用于 `/release-custom-key` 的同目标清理与重启后核对；同一 root 的 `/apply-model` 按请求进入顺序编号，较早进入但更晚到达 root 锁的迟到请求（无论是否携带 `attempt_id`）若发现当前接入令牌由序号更高的较新请求登记，返回 409 `not_connected`（带 `binding_changed:true`）且不写 pending/key；携带与当前接入不同的 `attempt_id` 时同时把被拒令牌持久化到 `released_attempts` 墓碑（持久化失败返回 502 `custom_source_write_partial`，不写 pending/key，内存墓碑仍生效）；无 `attempt_id` 的无条件 `/release-custom-key` 在锁内设置请求序号屏障，任何在该释放前进入但尚未拿锁的 `/apply-model` 同样返回 409 `not_connected`（带 `binding_changed:true`）且不写 pending/key（携带 `attempt_id` 时同时持久化墓碑，持久化失败返回 502 `custom_source_write_partial`）；已被成功 release 的 `attempt_id` 会记录有界墓碑（进程内并持久化到信封 `released_attempts`，重启后仍生效），后续 `/apply-model` 再携带同一 `attempt_id` 返回 409 `not_connected`（带 `binding_changed:true`）且不写 pending/key。要求中继已绑定固定端口（否则 503 `relay_unavailable`）、settings 可读、settings `custom_url` 为空串/网关 base/现有归属目标（归属为空时允许任一编译期 relay 目标）、`custom_prompt_post_processing` 为 `NONE`、`custom_include_body`/`custom_exclude_body`/`custom_include_headers` 均为空、前置态为空 Custom 配置或插件自有配置（第三方 URL / 非插件 `api_key_custom` 条目拒绝且不修改）、不存在未清理的旧 `pending`；仅 prepare 留下且尚无 `new_fingerprint`、当前 settings URL 已不指向该 pending 目标、且不在本进程刚 prepare 的 60 秒窗口内的 stale pending 可在本次重试时先清除再重新 prepare；已持久化 pending（URL 已指向目标）或已写凭据的 pending 仍拒绝。写 pending 前重读 settings 复核 URL/model 与 relay 前置（注入/后处理等）与最初读取一致；不一致返回 422 `invalid_request` 且带 `settings_changed:true` 与安全快照，不写 pending。写入 `relay_ownership.pending`（`target_base_url` / `face` 只来自服务端求值）并确认落盘；不校验当前 `custom_url` 等于目标，不写 secret。任一项不满足返回 422 `invalid_request` 且不写 pending。prepare 非 partial 失败（`write_failed`）时回滚本次内存 `attempt_id` 到此前令牌；partial 或结果未知保留新令牌供清理。

写入结果：

- 非冲突且可证明完全未写 → 502 `custom_source_write_failed`。
- 已写或结果不确定 → 502 `custom_source_write_partial`。
- 写入期间内部 epoch、绑定记录或登录凭据变化：可证明完全未写 → 409 `not_connected`；否则按 `custom_source_write_partial`。
- 完全未落盘失败（chat 面：从 relay 切回 chat 的归属清理失败/冲突，或 `writeCustomSourceKey` 返回 known 且 customWritten/envelopeWritten 均为 false；非 chat prepare 非 partial 失败）时回滚本次内存 `attempt_id` 到此前令牌：若适配器回滚未把该失败 `attempt_id` 写入持久化信封，此后携带该失败令牌的 `/release-custom-key` 按非当前接入返回 `superseded` 并记墓碑；若适配器回滚已把该 `attempt_id` 透传写入持久化信封，则按持久化当前接入继续清理；partial 或结果未知保留新令牌供清理。

上述 `custom_url` 检查只防误配与持久化设置漂移，不构成运行时安全边界：能改 ST 运行时 `custom_url` 的同源代码可在不落盘的情况下让 ST 把 `api_key_custom` 发往第三方；settings 不可读或模式不明时一律 fail-closed，不写网关 key。部署前置见 `AGENTS.md` 规则 7。

错误：401 / 403 / 409 / 422 / 429 / 502 / 503。409 `not_connected` 错误体额外带 `binding_changed:true`（logout/重绑/epoch 变化/登录失效/attempt_id 已取消），客户端不得据此用旧快照回滚或在当前绑定上重新接入旧配置。带 `settings_changed`/`binding_changed` 的错误在磁盘 settings 可读且 URL 可安全展示时附 `current_custom_url`/`current_custom_model`（规则同 general-3），UI 据此对齐内存并跳过旧快照回滚。

### plugin-3.2 POST `/relay-sync`

请求：可选空体或 `{attempt_id?:string}`，`attempt_id` 为 `[A-Za-z0-9_-]{1,128}` 的字符串，字段严格白名单，体上限 1 KiB（已解析请求体须有可核对的原始大小：`Content-Length` 或 `rawBody`，且序列化后不超限；无 `Content-Length`/`rawBody` 的已解析 chunked 请求体按 422 `invalid_request` fail-closed），非法请求体返回 422 `invalid_request` 且不撤销映射；不接受 URL、face、凭据。必须执行 ST 登录态、`assertAllowedHost` 与 `assertSameOrigin`。是 relay credential 唯一签发/对外 HTTP 写路由；启动阶段不签发凭据，不新增路由。

携带 `attempt_id` 时，在用户锁内先核对当前进程已知接入（若有）与持久化信封 `attempt_id` 都等于该令牌，且该令牌既不在本进程内存已释放墓碑中（即使墓碑持久化写入失败）也不在持久化信封 `released_attempts` 墓碑中；不匹配或已释放返回 409 `not_connected`（带 `binding_changed:true`）且不轮换、不撤销、不清理（此校验先于运行时归属核对，settings 不可读时也不会触发清理）。校验通过后才在锁内做归属核对与后续检查：核对已授权绑定、中继已绑定固定端口（否则 503 `relay_unavailable`）、服务端求值的 face/target ∈ `VERIFIED_FACES` 且 `responses` 满足网关挂载门控、settings 可读、`custom_prompt_post_processing` 为 `NONE`、无自定义注入、settings `custom_model` 仍可见且声明该 pending face（prepare 后模型/目录/设置变化则拒绝）、`custom_url` 精确等于 pending target 或 active base、`api_key_custom` 为空或全部插件自有。模型目录查询返回 401 时与查询面 401 同口径在锁内清理或登记延迟失效后再返回 409，不得只回 409 而 `/status` 仍显示 authorized。若同时存在 active 与 pending 且 pending 目标不同于 active、`custom_url` 仍等于 active base（另一标签 prepare 新面但尚未落盘 URL 的过渡态），按 active 目标做非破坏性幂等确认：映射/信封/active secret 一致则 200 `{status:"synced",face:activeFace,base_url:activeBase}` 且不轮换、保留 pending；不一致则 422 且保留 active 凭据/pending（除非 catch 检测到设置漂移并实际清理；若请求期间 `custom_url` 已从 active 漂到 pending target，则不保留旧 active 运行时映射，撤销以中止在途请求且不清理凭据/pending），不按漂移清理。未携带 `attempt_id` 且持久化信封 `attempt_id` 非空（任何经 `/apply-model` 的 pending 都有）时，状态刷新触发的无 attempt 同步不得消费/轮换 pending：同面同目标且无 `new_fingerprint` 的 prepare-only pending 按 active 目标做同样的非破坏性幂等确认（200 或 422 均保留 pending）；`custom_url` 已指向 pending target（或其他 pending 目标）时返回 409 `not_connected`（带 `binding_changed:true` 与可读快照）并保留持久化 active 凭据/归属与 pending（旧 active 运行时映射已由前置运行时复核按「URL 已指向 pending target 时仅撤销旧 active 映射」撤销），由携带 `attempt_id` 的接入流程提交；仅 `attempt_id` 为空的历史/遗留 pending 或无 pending 时，未携带 `attempt_id` 仍按旧轮换语义写入新的服务端随机 `attempt_id`。携带 `attempt_id` 且 `custom_url` 已指向 pending target 时按 pending 正常轮换。模型目录查询与前置态读取完成后、写凭据前再次读取 settings，复核前置条件、`custom_url` 与 `custom_model` 未变且 epoch/logout 未变，否则拒绝且不写凭据。非幂等轮换在写新凭据前先撤销旧内存映射并中止该用户在中继上的在途请求；生成新 relay credential（≥128-bit 随机，每用户绑定每进程轮换）；先将 `pending.new_fingerprint` 落盘，再写 `api_key_custom` 并读回确认 active 等于新凭据，随后删除所有其他插件自有条目（chat 网关 key 与旧 relay）并重新枚举确认只剩当前 active relay credential，更新 `relay_ownership.active` 并清除 pending；携带的 `attempt_id` 匹配时保留该令牌，未携带时写入新的服务端随机 `attempt_id` 以作废旧接入；secret 写入、旧条目清理与信封 active 归属均确认后才激活内存映射。

成功 200：`{status:"synced", face, base_url}`，不回显 relay credential。当前进程活跃凭据与信封 active、settings、active `api_key_custom` 且无其他插件条目完全一致时幂等返回，不重复写 secret。任一步失败（含模型校验/目录查询失败）撤销旧映射、不激活新映射、不回显凭据（例外：active+pending 过渡态或同面同目标无 attempt 幂等确认的非破坏性拒绝，未触发设置漂移清理且 URL 未漂到 pending target 时保留 active 运行时映射与凭据；URL 指向 pending target 的无 attempt 延迟分支保留持久化 active 凭据/归属/pending，旧 active 运行时映射由运行时复核按既有规则撤销）；持久化 settings 在请求期间偏离目标（URL/model/前置变化或不可读）时，先按归属清除可能外送的现有/已提交 relay credential 与 `relay_ownership`（不改 settings URL），清不掉返回 502 `custom_source_write_partial` 并在错误体带 `settings_changed:true`，清除成功后原错误体同样带 `settings_changed:true` 供 UI 放弃旧快照回滚；写库返回 `nonplugin_entry` 或 `nonplugin_or_residual_entry` 时按归属清理插件自有条目、`relay_ownership` 与精确匹配的 relay URL（残留分支先重读最新信封，清理刚提交的 `pending.new_fingerprint`；读盘失败或清理失败返回 502 `custom_source_write_partial`），清掉后按 422 `invalid_request` 失败；其余写凭据前失败保留 pending/新指纹供启动清理与重试，写凭据成功后若 settings 前置/URL/model 变化、epoch/logout 变化或激活失败，先按归属清除刚提交的 relay credential 与 `relay_ownership`（不改 settings URL），清不掉返回 502 `custom_source_write_partial` 并保留归属供重试/启动清理；写 relay credential 时首次信封写入前（含读库/校验）异常按明确未写入返回 502 `custom_source_write_failed`，仅首次写入开始后的异常按 502 `custom_source_write_partial`；其余返回固定错误（写入失败 502 `custom_source_write_failed` / `custom_source_write_partial`，归属冲突或 logout/epoch 变化 409 `not_connected` 且错误体带 `binding_changed:true`，模式/前置/模型变化 422 `invalid_request`，激活失败 503 `relay_unavailable`）。带 `settings_changed`/`binding_changed` 的错误在磁盘 settings 可读且 URL 可安全展示（空串或不含 userinfo/query/fragment）时附 `current_custom_url`/`current_custom_model` 供 UI 对齐内存，否则两字段一并省略。并发按用户锁串行；旧 token 在激活新映射时立即 401，旧映射下的在途中继请求立即中止；永久撤销（logout、release、轮换/清理失败、离开目标、启动清理等）同步作废本进程对该凭据的恢复资格，不得凭旧凭据自动恢复映射；仅 `writeBinding` 写库前后的临时撤销保留本进程 mint，允许同账号同 key 重连且 settings 与 ST active relay credential 一致时按指纹恢复；恢复失败时按统一运行时复核处理（settings 不可读或已指向第三方时按归属清理插件 relay 条目、归属与精确 relay URL）；上一进程遗留凭据由启动清理移除，重新接入时须经 `/relay-sync` 签发新凭据；任意插件路由（含 `/status`、`/connect` 复用既有会话分支）的运行时复核发现 settings 不可读或 URL 已指向第三方时撤销旧 active 映射并按归属清理插件 relay 条目、归属与精确 relay URL，URL 已指向另一编译期 relay 目标（尚未归属当前映射）时视为本地目标切换、保留映射不清理，URL 已指向 pending target 时仅撤销旧 active 映射；空 URL / 网关 base 交由 `/apply-model` 的 stale pending / chat 切换逻辑处理。启动清理发现 settings 可读但 URL 不等于任何记录目标（active/pending）时，只清理插件自有凭据与 `relay_ownership`，不写/不碰当前 URL（可能已被另一标签页切到其他编译期 relay 面或第三方）。同面同目标轮换在最终信封写/读回失败后留下旧 `active` 与 `pending.new_fingerprint`、且 `api_key_custom` 已是 pending 新凭据时，运行时复核只撤销旧 active 运行时映射并保留 `relay_ownership`/pending 供重试或启动清理，不按旧 active 漂移清理插件条目与归属；UI 在接入流程（含排队与失败恢复）进行中抑制状态刷新触发的无 `attempt_id` `/relay-sync`，并在发起接入前等待在途状态同步落定，避免状态同步抢先轮换作废本次接入令牌。

错误：401 / 403 / 409 / 422 / 429 / 502 / 503。

### plugin-3.3 POST `/release-custom-key`

请求：可选空体或 `{attempt_id?:string, auth_generation?:string, pending_only?:boolean}`；`attempt_id` 为 `[A-Za-z0-9_-]{1,128}` 的字符串，`auth_generation` 为 ≤64 且不含控制字符的字符串（可为空以兼容老信封），`pending_only` 为布尔值（仅 true 生效），字段严格白名单，体上限 1 KiB（已解析请求体须有可核对的原始大小：`Content-Length` 或 `rawBody`，且序列化后不超限；无 `Content-Length`/`rawBody` 的已解析 chunked 请求体按 422 `invalid_request` fail-closed）；空体等价 `{}`。非法请求体返回 422 `invalid_request`。

成功 200：`{cleared:true}`、`{cleared:true, pending_only:true}`、`{cleared:false}`、`{cleared:false, reason:"read_failed"}`、`{cleared:false, reason:"superseded"}`、`{cleared:false, reason:"pending_has_credential"}`、`{cleared:false, reason:"not_pending"}` 或 `{cleared:false, reason:"pending_clear_failed"}`。`pending_only:true` 仅清除 prepare-only pending（`new_fingerprint` 为 null）：不撤销 active 映射、不清 active 凭据/URL、保留 active 归属，并把持久化 `attempt_id` 换成新的服务端随机令牌以作废该次接入（携带 `attempt_id` 时，墓碑仅在 pending 清理成功的同一次信封写入中原子追加，并同时作废内存中的当前接入令牌，迟到的同 attempt 全量清理按 `superseded` 跳过；无 pending 返回 `{cleared:false, reason:"not_pending"}`，pending 已有 `new_fingerprint` 返回 `{cleared:false, reason:"pending_has_credential"}`，存储/读取/冲突等失败返回 `{cleared:false, reason:"pending_clear_failed"}`；无 pending、已有 `new_fingerprint` 或清理前校验/写入失败时不写墓碑、不轮换持久化 `attempt_id`、不作废内存令牌；原子写入已完成但回读核对失败仍返回 `pending_clear_failed` 表示结果不确定，此时变更可能已落盘，调用方不得扩大为完整清理），并可按下文规则附带 `current_custom_url`/`current_custom_model`（无 `url_cleared`）。当清理成功且适配器报告 URL 清理结果时，`{cleared:true}` 还可带 `url_cleared:boolean`，并在磁盘 settings 可读且 URL 可安全展示（空串或不含 userinfo/query/fragment）时带 `current_custom_url` 与 `current_custom_model`（字符串，不含凭据）；URL 含凭据风险、不可解析或字段非字符串时两字段一并省略。`url_cleared:false` 表示磁盘 URL 不是插件 relay 目标（已被其他标签页/用户改成第三方或网关 base），UI 不得用旧快照覆盖；若返回快照仍等于本页旧快照（例如旧快照本就是 chat 网关 base），则属于正常结果，仍可按快照恢复。`url_cleared:true` 时若返回的 `current_custom_url` 非空，说明清理完成后其他标签页又写入了新值（清理后漂移），UI 同样必须对齐快照且不得用旧快照覆盖。

携带 `attempt_id` 时，若当前 root 有已知接入（最近一次 `/apply-model` 登记/签发，或已被换绑/退出/无条件清理作废的哨兵）且不等于该令牌，先重读持久化信封：读取失败则记录该 `attempt_id` 的内存墓碑并返回 200 `{cleared:false, reason:"read_failed"}` 且不撤销/不清理；持久化信封 `attempt_id` 等于请求且 `released_attempts` 未包含该令牌时按当前接入继续清理（不提前返回 `superseded`）；持久化 `attempt_id` 不同或已包含该令牌时返回 200 `{cleared:false, reason:"superseded"}` 且不撤销内存映射、不清理任何条目，但会记录该 `attempt_id` 墓碑（防止其迟到的 `/apply-model` 在清理之后重新写入）；匹配时继续清理；被回滚的完全未落盘失败令牌通常视为非当前接入，携带其释放返回 `superseded` 并记墓碑；若适配器回滚已把该失败 `attempt_id` 透传写入持久化信封，则按前述持久化当前接入分支继续清理；若全量 release 发现持久化信封 `attempt_id` 已轮换且 `released_attempts` 已包含请求令牌（例如 `pending_only` 原子写入已落盘但回读失败），同样按 `superseded` 跳过，不得凭陈旧内存删除仍有效的 active 凭据。例外：登录失效标记（`login_invalidated`）存在期间，`/release-custom-key` 是契约允许的重试清理入口——即使当前接入已被置为 superseded 哨兵或持久化 `attempt_id` 不匹配，携带 `attempt_id` 的清理仍允许执行以清理登录失效清理失败残留的信封/凭据；全量 release 成功清理插件自有 Custom 条目后会把标记的 `custom_cleared` 置真（`local_cleared` 仍按信封是否清空），后续 `/status` 不再要求强清第三方 URL；新登录写库成功会先清除该标记，之后旧 attempt 仍按 `superseded` 拒绝。`pending_only:true` 携带 `attempt_id` 仅在成功清理 pending 的同一次信封写入中原子记录该令牌墓碑并作废内存中的当前接入令牌（迟到的同 attempt 全量清理返回 `superseded`）；无 pending、pending 已有 `new_fingerprint` 或清理前校验/写入失败时（对应 `reason` 见上）不记录墓碑、不轮换持久化 `attempt_id`、不改变内存中的当前接入令牌/映射（即使请求命中持久化当前接入分支，`pending_only` 清理失败也不改写内存令牌）；若原子写入已完成但回读核对失败，仍返回 `pending_clear_failed` 表示结果不确定，此时墓碑/令牌/pending 变更可能已落盘，调用方不得扩大为完整清理；未携带 `attempt_id` 时仅清 pending，不改变内存中的 active 接入令牌（持久化 `attempt_id` 仍换成新的服务端随机令牌）。进程重启后内存没有已知接入记录时，若存在持久化绑定，请求必须携带与当前绑定 `auth_generation` 一致的 `auth_generation`，且信封 `attempt_id` 必须非空并与请求 `attempt_id` 一致，缺失或不匹配同样返回 `superseded`（防止换号或较新接入激活后旧标签页的延迟清理误删当前凭据；其中请求 `attempt_id` 等于持久化当前接入但 `auth_generation` 缺失或不匹配时拒绝且不写墓碑，避免把有效当前接入误标为已释放；请求 `attempt_id` 不同于持久化当前接入或持久化 `attempt_id` 为空时仍记录该 `attempt_id` 墓碑）；无持久化绑定时，若没有内存已知接入，未携带 `attempt_id` 的无条件清理仍按幂等清理处理；若存在内存已知接入而无法把墓碑落盘（`recordReleasedAttempt` 返回 `persisted:false`），或请求携带 `attempt_id`，均按墓碑落盘失败 fail-closed 返回 `{cleared:false}`，不清理也不宣称已取消。未携带 `attempt_id` 且未设置 `pending_only:true` 时保持无条件清理语义（先撤销内存映射再入锁清理）并作废旧接入令牌：入口即作废内存当前接入令牌并记墓碑，锁内再次作废并补读持久化信封 `attempt_id` 记墓碑（补读失败返回 `{cleared:false, reason:"read_failed"}` 且不继续清理）；即使随后清理失败也保持作废，迟到的同 `attempt_id` `/relay-sync` 与 `/apply-model` 均被拒，需重新发起 `/apply-model` 建立新接入。成功清理携带的 `attempt_id`、被判定 `superseded` 的非当前/未知 `attempt_id`、以及无条件清理作废的当前/持久化 `attempt_id` 都会记录有界墓碑，并在清理前先持久化到信封 `released_attempts`（≤32），清理失败或进程重启后后续 `/apply-model`、`/relay-sync` 携带同一 `attempt_id` 仍返回 409 `not_connected`（带 `binding_changed:true`），防止超时后才到达的 prepare/写 key 重新落盘。墓碑落盘失败（`recordReleasedAttempt` 返回非 ok、`persisted:false` 或抛错）时不继续清理并返回 `{cleared:false}`，避免谎报已取消/已清理；无条件与当前 attempt 取消在墓碑落盘前先撤销该用户内存映射（当前 attempt 的 `pending_only` 除外），墓碑落盘失败或清理失败后映射保持撤销，`/relay-sync` 同时拒绝内存已记墓碑的 attempt；无 `attempt_id` 的无条件清理在 root 锁内设置 apply 请求序号屏障，拒绝此前已进入但尚未拿锁的迟到 `/apply-model`（409 `not_connected` 带 `binding_changed:true`，携带 `attempt_id` 时同时持久化墓碑）。`/connect/status` 写库前后若仍为同账号同 key 则保留当前接入令牌，换账号/换 key 或无法确认时作废旧令牌。

非 `pending_only` 且匹配或未携带时：撤销该用户的内存 relay 映射，并按归属清理插件自有 `api_key_custom` 条目（当前/历史网关 key 与 `relay_ownership` 指纹对应条目）；只有 settings 可读且 `custom_url` 精确等于插件 relay 目标时才原子清 URL（settings 不可读、写失败或结果未确认时仍继续撤销/删 secret，但保留 `relay_ownership` 并返回失败）；用户自有条目保留。清理确认后清除 `relay_ownership`（携带 `attempt_id` 的成功清理保留该令牌供幂等重试；未携带的无条件清理作废旧接入令牌），否则保留供重试；无绑定时仅在未携带 `attempt_id`、没有待落盘的内存已知接入，且能确认 Custom 命名空间无条目、URL 清理已确认时按幂等成功返回；携带 `attempt_id` 或仍需记录墓碑却无法落盘时返回 `{cleared:false}`。

错误：401 / 403 / 422 / 429。

### plugin-3.4 POST `/plan`

请求：`{model:string, prompt:string}`；`model` / `prompt` 均为非空字符串，`model` ≤512、`prompt` ≤32768，体上限 64 KiB。

成功 200：`{text}`。

插件（界面与服务端两侧）不为 `/plan` 设超时（运行时自带的默认上限不在本契约内；401 后的 key 刷新走查询面，不属于本条范围），也不自动重试。运行时或网络层产生的超时、连接失败与上游 5xx 一律 502 `upstream_unavailable`，由用户手动重试；其他非 200 状态同为 502 `upstream_unavailable`（与 v0.4 一致）；200 但正文超限、不可解析或缺少 `choices[0].message.content` → 502 `upstream_invalid_response`，同样不重试。数据面 401 时刷新一次 key 后重发一次（既有行为）；刷新无法进行，或刷新失败（下文各 409 分支除外）→ 502 `binding_invalidated`。重发不再刷新、不再重发，结果按首次发送的同一规则映射，其中仍 401 → 502 `binding_invalidated`。无绑定或登录已失效 → 409。刷新时撞到查询面 401 也返回 409：没有在途操作就当场清理登录；logout 在飞时不登记、不清理，直接按冲突回答；连接在途或发起中、复读失败时只登记延迟失效。凭据不匹配或复读失败等未确认分支按固定失效文案回 409 `not_connected`，客户端会据此清 Custom，但服务端未必已完成清理；最终以 `/status` 为准。刷新路径上内部 epoch 已变 → 409，不写信封。

错误：401 / 403 / 409 / 422 / 429 / 502。

### plugin-3.5 POST `/memory/count`

实现状态：已实现（隔离测试通过，未实机验收）。

请求：`{model, messages, tools?, tool_choice?, response_format?}` 的 JSON 对象，只接受这些字段。`model` 为非空字符串、≤512。`messages` 为至少 1 项的数组，不设固定条数上限；条数仍受 4 MiB 请求体与 2,000,000 字符总量约束。每项只接受 `role`、`content`，`assistant` 可另带 `tool_calls`，`tool` 可另带 `tool_call_id`：

- `role` ∈ `system` / `user` / `assistant` / `tool`。
- `content` 为字符串、≤1,000,000 字符；`system` / `user` / `tool` 非空；`assistant` 带非空 `tool_calls` 时可省略或为空串。
- `assistant` 的 `tool_calls` 为 1–16 项数组，每项恰好 `{id, type, function}`：`id` 为 1–128 字符的字符串，`type` 为 `"function"`，`function` 恰好 `{name, arguments}`，`name` 为 1–128 字符，`arguments` 为 ≤131,072 字符的字符串。`system` / `user` / `tool` 不得带 `tool_calls`。
- `tool` 必须带 `tool_call_id`（1–128 字符的字符串）；其余角色不得带它。

`tools` 可选：1–8 项数组，每项为 JSON 对象（OpenAI function tool 形状），序列化后每项 ≤32,768 字符。`tool_choice` 可选：`auto` / `none` / `required` 之一，或 `{type:"function", function:{name}}`（`name` 1–128 字符）；只能与 `tools` 一起出现。`response_format` 可选：JSON 对象，序列化后 ≤65,536 字符（本仓库目前只发 `{type:"json_schema", json_schema:{name:"summary_events", schema:SUMMARY_EVENT_SCHEMA}}`）。全部 `content` 字符数合计 ≤2,000,000；请求体上限 4 MiB。

用途：记忆模块的后台请求（摘要、召回搜索、状态分析、画像学习）发送前，先数「这次请求一共多少输入 token」；也是 memory-1 `countRequestTokens` 的网关来源通道。本路由不发送模型请求。

成功 200，两种结果：

- 数到了：`{status:"ok", model, total, accuracy, scope, countedBy?, tokenizer:{id, family, encoding, version}, bound?, converted?}`。`total` 为非负整数（上限 2147483647）；`accuracy` 只接受 `exact` / `approx` / `rough`；上游缺失或给出不认识的值时按 `unavailable + count_invalid_response` 处理，不降级为 `rough`；`scope` 只接受 `request`，上游其他或缺失值均按 `unavailable + count_invalid_response` 处理，不再投影成 `text`；`countedBy` 出现时为 ≤64 的非空字符串，缺失或非法时省略；`tokenizer` 四个字段各为 ≤128 的字符串，缺省为空串；`bound` 只会是 `"upper"`，`converted` 为布尔，都只在上游给出且合法时出现。这些是插件自己的投影：取自网关预检计数的返回并做白名单校验；字段的业务含义与合法取值以 Gateway 契约为准（`POST /v1/chat/completions/count`，v2.05 新增、v2.06 与 v2.07 修订）。上游还可能返回 `accuracy_basis`，插件不投影。
- 没数到：`{status:"unavailable", model, reason}`。`reason` 是插件的固定码，按上游状态码归类，不读上游错误体：`count_unsupported`（404 / 422：模型不存在、没有登记计数来源或没有可用通道）、`count_rate_limited`（429）、`count_timeout`（上游回 504，即网关的计数来源超时；插件自己不设超时）、`count_failed`（400 / 403 / 413：请求形状、权限或体量不支持；以及网络错误、运行时或网络层超时、连接失败、上游 5xx 或其他未归类状态；不重试）、`count_invalid_response`（上游 200 但不是 `chat.completions.count`、缺 `input_tokens`、`scope` 不是 `request`、字段不合法或响应超限）。旧 `count_forbidden` 不再产生，收到时按 `count_failed` 处理。客户端把任一 `unavailable` 当作「拿不到数」，不派发依赖官方精确计数的后台请求；在搜索中按 `empty` 收口。

上游：数据面 `https://api.apercus.ai` 上的 `POST /v1/chat/completions/count`，编译期常量。路由顺序与鉴权同 `/plan`（入口在解析绑定前 best-effort 执行 relay 映射协调），用绑定里的 key；请求体按校验后重建的 `{model, messages}`，带 `tools` / `tool_choice` / `response_format` 时一并转发（没有的字段不补）；这些字段共同构成网关计数的最终请求视图（`temperature` / `max_tokens` 不影响输入 token 数，所以数的输入和发的输入一致）。与 `/plan` 一样，插件（界面与服务端两侧）不设超时，也不自动重试，一次调用只发一次（数据面 401 后刷新一次 key 再重发一次除外）。网关对该端点自身的限流以 Gateway 契约为准（登记时为每用户每分钟 30 次，`token_count.rpm` 可调，与本路由 plugin-4 的上限相同）；网关版本早于该端点时，未知路由也按 404 回答，会落进 `count_unsupported`。数据面 401 的刷新流程与 `/plan` 相同（含刷新时的全部写副作用与 409 分支）；刷新无法进行、刷新失败或重发仍 401 → 502 `binding_invalidated`。重发不再刷新、不再重发。刷新路径上内部 epoch 已变 → 409，不写信封。

请求体、上游响应体、key 一律不落盘、不回显、不落日志。

错误：401 / 403 / 409 / 422 / 429 / 502。

### plugin-3.6 POST `/memory/chat`

实现状态：已实现（隔离测试通过，未实机验收）。

请求：`{model, messages, task?, response_format?}` 的 JSON 对象，只接受这些字段。`model` 为非空字符串、≤512。`messages` 为 1–64 项的数组，每项恰好 `{role, content}`：`role` ∈ `system` / `user` / `assistant`，`content` 为非空字符串、≤1,000,000 字符，全部 `content` 合计 ≤2,000,000 字符。`task` ∈ `state` / `summary` / `profile`，省略时按 `state`；`response_format` 只允许在 `task:"summary"` 时出现，为 JSON 对象、序列化后 ≤65,536 字符。体上限 4 MiB。

用途：记忆模块的后台模型请求。`state` 为长期状态分析，`summary` 为摘要（含按压缩区间重摘），`profile` 为画像「应用并学习」。记忆模块实际只发送 `system` 与 `user` 两条消息。

服务端向上游发 `{model, messages, temperature:0.2, max_tokens, ...(response_format ? {response_format} : {})}`：`temperature` 与服务端 `max_tokens` 固定，请求方不能改；`task` 为 `state` / `summary` 时 `max_tokens` 为 2048（等于记忆模块的默认输出预留），`profile` 时为 16384（画像输出预留，覆盖 ≤12000 字的新画像文本）。预算判断 `输入 token 数 + 对应输出预留 ≤ 请求预算` 据此成立。

成功 200：`{text}`，只取第一候选的消息正文。

上游：数据面 `POST /v1/chat/completions`，路由顺序与 `/plan` 相同（入口在解析绑定前 best-effort 执行 relay 映射协调），与 `/plan` 同一个固定目标、同一把 key，失败处理也相同（plugin-3.4）：插件（界面与服务端两侧）不设超时（运行时自带的默认上限不在本契约内），也不自动重试，一次调用只发一次（数据面 401 后刷新一次 key 再重发一次除外）。运行时或网络层的超时、连接失败、上游 5xx 与其他非 200 状态一律 502 `upstream_unavailable`；200 但正文超限、不可解析或缺少 `choices[0].message.content` → 502 `upstream_invalid_response`。刷新无法进行、刷新失败或重发仍 401 → 502 `binding_invalidated`；重发不再刷新、不再重发。刷新时的写副作用与 409 分支与 `/plan` 相同。

请求体、上游响应体、key 一律不落盘、不回显、不落日志。

错误：401 / 403 / 409 / 422 / 429 / 502。

### plugin-3.7 POST `/memory/metadata`

实现状态：已实现（隔离测试通过，未实机验收）。

用途：`chat_metadata.apercus_memory` 与 `chat_metadata.apercus_state` 的唯一持久化入口。所有记忆 metadata 写者（摘要 Entry、隐藏与回滚、人物名册、摘要配置、分析设置、状态写回等）都经本路由写回当前用户的聊天文件；不访问网关，不要求网关已授权。本路由只约束 `apercus_memory` / `apercus_state` 的写回；隐藏消息（`hideChatMessageRange`）与标签剥离所需的 ST 保存消息仍可经 ST 保存，不经本路由。画像仍写 `extension_settings.apercus_state_profile`，不经过本路由。服务端只写当前 `req.user.directories` 下的聊天文件，不接受请求中的 user id 或路径。

鉴权：ST 用户（`req.user.directories`）＋严格同源（general-2）。不要求登录凭据或网关绑定；无网关上游错误，不产生 502 / `not_connected`。沿用 401 `unauthorized`、403 `forbidden` / `host_not_allowed` / `origin_forbidden`、429 `rate_limited`。

信任边界：严格同源的 ST 已认证调用方（`req.user.directories`）在 ST 用户边界内受信。服务端不能验证 `expectedIntegrity` 是否确实来自 ST 内存（内存 provenance），不宣称拥有该验证能力；服务端只校验请求字段与磁盘 header 条件，写者规则由该受信调用方遵守。

请求：JSON 对象，严格字段 `{target, expectedIntegrity, initialize, patch}`，四键均必填、不允许多余键；体上限 4 MiB。JSON 解析失败或任意层级对象中出现 `__proto__` 键即 422 `invalid_request`；`ext.constructor` / `ext.prototype` 等普通数据键允许（`patch` 整命名空间替换、不递归 merge，不做递归键过滤）。

| 字段 | 类型 | 规则 |
|---|---|---|
| `target` | object | `{kind:"single", avatarUrl, chatId}` 或 `{kind:"group", chatId}`，严格对应键、不接受额外键；`kind` 只能是 `single` / `group` |
| `expectedIntegrity` | string | 空串不满足任何引导条件，按 409 `metadata_conflict` 处理；非空时与磁盘 `chat_metadata.integrity` 按原样严格比较，不 trim、不规范化；必须与 `patch` 所基于的命名空间快照同时捕获（见写者约束） |
| `initialize` | boolean | 为 `true` 时，仅当磁盘 `integrity` 缺失 / 空、`expectedIntegrity` 为非空字符串，且目标 header 中 `chat_metadata.apercus_memory` 与 `chat_metadata.apercus_state` 均缺失或为空对象（`{}`）时允许显式引导（服务端仍生成并写回新 slug；任一命名空间非空或不是缺失 / 空对象 → 409 `metadata_conflict`）；其余情况不引导，见 integrity 规则 |
| `patch` | object | 键只能是 `apercus_memory` / `apercus_state` 中至少一个（可同时给两个）；值必须是 JSON 对象（非 null、数组或基本类型）；每个键整命名空间替换，不递归 merge；未出现的命名空间保持原值 |

目标定位与标识符：

- `avatarUrl` / `chatId` 必须是非空字符串并通过严格 canonical 校验：拒绝 `.` / `..` 点段、`/` 与 `\` 路径分隔符、C0/C1 控制字符、Windows 保留字符（`< > : " | ? *`）、Windows 保留设备名（`CON` / `PRN` / `AUX` / `NUL` / `COM1`–`COM9` / `LPT1`–`LPT9`，大小写不敏感，带扩展名亦同）、尾部点或空格。`avatarUrl` 必须以 `.png` 结尾，定位时去掉末尾这一个 `.png`；剩余目录名必须非空且通过同样校验，否则 422 `invalid_request`。
- 服务端只用校验后的标识符与 `req.user.directories` 构造路径，不使用请求路径：`single` 为 `directories.chats/<avatarUrl 去末尾 .png>/<chatId>.jsonl`；`group` 为 `directories.groupChats/<chatId>.jsonl`。
- 拒绝符号链接 / reparse point（含路径分量）；真实路径必须恰等于对应用户目录下的预期文件，不仅做前缀判断。目录或真实路径不合规、越界 → 403 `forbidden`；目标聊天文件不存在 → 404 `chat_not_found`。

读取与写头：

- 读取目标文件原始字节，只解析 JSONL 首行 header；存在 UTF-8 BOM 时仅在解析前剥离，写回保留原 BOM；保留原首行换行风格（LF / CRLF；仅 header 无换行时保持无换行）与后续消息字节，不解析、不改写消息行。
- header 必须是 JSON 对象，`chat_metadata` 必须是 JSON 对象；空文件（0 字节）、首行 JSON 损坏、header 非对象或 `chat_metadata` 缺失 / 非对象时 fail-closed，不写入，返回 500 `metadata_write_failed`。
- 只替换 header 中 `patch` 指定的 `chat_metadata` 命名空间，`chat_metadata` 其他键与 header 其他字段保持原值。每次成功写入生成新的 UUID v4 写入 `chat_metadata.integrity`，成功 200 返回 `{ok:true, integrity}`（新 slug）。写者用返回的新 `integrity` 作为下一次 `expectedIntegrity`，并同步当前 ST 会话的 `chat_metadata.integrity`，否则 ST 后续保存仍携带旧 slug 会触发 ST 自身的完整性检查。

integrity 规则：

- 磁盘 `chat_metadata.integrity` 非空时：`expectedIntegrity` 必须是非空字符串且与磁盘严格相等；不一致或为空 → 409 `metadata_conflict`，不写入。磁盘 `integrity` 非空但不是字符串按 header 不合约 fail-closed。
- 磁盘 `chat_metadata.integrity` 缺失 / 空（`null` / 空串）时：同时满足 `initialize:true`、`expectedIntegrity` 为非空字符串，且目标 header 中 `chat_metadata.apercus_memory` 与 `chat_metadata.apercus_state` 均缺失或为空对象（`{}`）时，才允许显式引导；任一命名空间非空，或存在但不是空对象（含 `null`、数组、基本类型与非空对象）→ 409 `metadata_conflict`，禁止覆盖既有无 slug 命名空间。服务端仍生成并写回新的 UUID v4，不把 `expectedIntegrity` 原值写入磁盘，响应返回新 slug。`expectedIntegrity` 为空串或 `initialize:false` 时 → 409 `metadata_conflict`。服务端不能验证 `expectedIntegrity` 是否来自 ST 内存；该条件依赖 ST 用户边界内受信的严格同源已认证调用方遵守写者规则，不宣称验证内存 provenance。引导成功后磁盘已有新 slug，后续并发写若仍携带旧内存 slug 会因磁盘非空且不相等而 409。`initialize:true` 不绕过任一非空磁盘值的严格比较或既有命名空间保护。
- `expectedIntegrity` 必须与 `patch` 所基于的 `apercus_memory` / `apercus_state` 命名空间快照同时捕获（同一份同步快照）；不得用最新 `integrity` 配旧 `patch`。若写者刷新 token 或重读任一命名空间，必须基于新快照重算 `patch`；无法重算时不得发送，按 409 `metadata_conflict` 丢弃本次写并重载，不自动重试。
- 失败（409 / 422 / 403 / 404 / 429 / 500）不得回显路径、patch、旧 slug、新 slug 或其他聊天内容；新 slug 只在成功响应的 `integrity` 返回。日志同样不记录这些内容。

并发与写入：

- 服务端按 `req.user.directories.root` 串行处理本路由请求。
- 读取、解析与重建依据的完整文件字节，以及 `dev`、`ino`、`size`、`mtime` 与内容指纹（整文件字节哈希），必须来自同一次读取或同一 fd 快照；不得在读取 / 解析后重新捕获一份“写前指纹”来覆盖基线。若同一 fd 读取前后快照不一致或读取后发现目标变化，直接 409 `metadata_conflict`，不写入、不重试。
- 临时文件创建在同一目录，随机文件名，使用排他创建（`O_CREAT|O_EXCL`）；写入完整新内容后，以同一基线复核目标文件的 `dev`、`ino`、`size`、`mtime` 与内容指纹未变，再原子 rename 覆盖目标。复核不一致 → 409 `metadata_conflict`，不覆盖原文件。任何失败保留原文件并清理临时文件，不写半成品；临时文件创建、写入、rename 或清理等 I/O 失败 → 500 `metadata_write_failed`。

写者约束：

- 所有记忆 metadata 写者都走本路由。
- 写者按当前聊天记录本路由返回的 slug（受信调用方的客户端规则，服务端不验证 provenance）：本聊天尚无本路由返回 slug 时，请求恒发 `initialize:true`（磁盘 `integrity` 非空时服务端仍按非空严格比较，不会绕过）；已有本路由返回 slug 后发 `initialize:false`。
- 隐藏与 Entry 写回顺序：先经本路由持久化 `status:'ok'`、`sources[].hiddenByMemory:false` 的 Entry；失败则不隐藏。持久化成功后才调用 ST `hideChatMessageRange`，隐藏成功后再经本路由写 `hiddenByMemory:true`；最后一步失败保留可被可见性扫描修复的 `hiddenByMemory:false`，不得留下无 Entry 的隐藏楼。自动压缩、存量回填与手动重摘同序。
- 发起请求时同时捕获 `target` 与当前聊天加载 epoch（切聊天 / 加载递增的当前聊天会话世代）；`expectedIntegrity` 与 `patch` 必须同时从同一份命名空间快照捕获（同一同步读 `chat_metadata.integrity` 与 `apercus_memory` / `apercus_state`），不得用最新 `integrity` 配旧 `patch`。若刷新 token 或重读命名空间，必须基于新快照重算 `patch`；无法重算时不得发送，按 409 `metadata_conflict` 丢弃本次写并重载、不自动重试。
- 仅当响应为 200 且当前 `target` 与聊天加载 epoch 仍等于发起时捕获值，才允许在同一个原子提交中更新 ST 内存中本次 `patch` 对应的 `apercus_memory` / `apercus_state` 命名空间（一个或两个）与 `chat_metadata.integrity`（用响应返回的新值），不得只更新其中一部分；`target` / epoch 不匹配时丢弃响应，不改内存。任何非 200、请求失败、响应校验失败或提交前条件不满足都不得修改 ST 内存。
- 收到 409 `metadata_conflict` 时，仅当当前聊天目标与加载 epoch 仍匹配发起时捕获值，才重新载入该当前聊天；不匹配则忽略。均不自动重试；其他错误不得当成成功。唯一例外是召回搜索结果的结算写回，按 memory-2 的有限重试（最多 3 次、仅网络失败 / 5xx）与 pending 规则执行；其余写者不自动重试。
- 画像写 `extension_settings.apercus_state_profile`，不经过本路由。

残留边界：ST 1.19.1 的 `saveMetadata` / `saveChat` 不绑定目标角色 / 群聊、整份内存状态覆盖（按当前选中的单聊 / 群聊与内存中的整份 chat / `chat_metadata` 保存，`saveMetadata()` 无目标参数，没有按目标校验），不能用于插件记忆 metadata 写回；并发、切聊天或跨标签页时会写错聊天或覆盖文件。`integrity` 只是乐观冲突标记，不能防 ST 的 `force:true`、空 slug、关闭 `backups.chat.checkIntegrity`、ST 自身检查与写入之间的竞态、跨标签页，或 ST 用内存中整份 `chat_metadata` 保存覆盖。插件只保证自身请求按 root 串行、冲突拒绝与失败保留原文件，不宣称绝对 CAS。

错误：401 / 403 / 404 / 409 / 422 / 429 / 500。422 `invalid_request`（字段、类型、体积、目标标识、`avatarUrl` 非 `.png` 结尾、`__proto__` 键、`patch` 形状）；403 `forbidden`（用户目录非法、目录或真实路径越界 / symlink / reparse；另 `host_not_allowed` / `origin_forbidden`）；404 `chat_not_found`；409 `metadata_conflict`（完整性不一致、未按要求引导，含磁盘无 slug 时既有 `apercus_memory` / `apercus_state` 非空或不是缺失 / 空对象、同一次读取 / fd 快照后目标指纹变化、写前写后复核不一致）；500 `metadata_write_failed`（空文件 / 损坏 header / 非对象 `chat_metadata`，或写盘、临时文件、rename、清理失败）；429 `rate_limited`（独立桶 60 次/分/root，见 plugin-4）。

## plugin-4. 限流

按 `req.user.directories.root` 固定 60 秒窗口；查询面同时按登录凭据分桶，任一桶达上限即 429。

| 路由 | 上限 |
|---|---|
| `/keys`、`/models`、`/balance`、`/account-summary`、`/model-health` | 五条合计 60 次/分（共用一个限流器） |
| `/plan` | 6 次/分 |
| `/memory/count` | 30 次/分（独立限流器） |
| `/memory/chat` | 30 次/分（独立限流器） |
| `/memory/metadata` | 60 次/分（独立限流器） |
| `/apply-model` | 10 次/分 |
| `/relay-sync` | 30 次/分 |
| `/release-custom-key` | 30 次/分 |
| 其余 | 无专用限流 |

## memory-0. 说明

memory-1 到 memory-4 摘自 #4 引入的三篇设计稿（`docs/memory-retrieval.md`、`docs/long-term-state.md`、`docs/memory-assistant.md`）。这里列接口摘要与边界，完整 schema、权限与确认要求以设计稿为准。memory-1 的四个估算函数、本地 / 官方 / usage 计数链路与面板已实现（隔离测试通过，未实机验收）；memory-2/3 助手工具未实现，不得暴露为 HTTP 路由；V1/V3/V5 字段清单以当前设计稿为准。memory-4 的 `chat_metadata` 写回统一经 plugin-3.7 `POST /memory/metadata`（已实现，隔离测试通过，未实机验收）。

## memory-1. Token 估算与实时上下文接口（已实现：隔离测试通过，未实机验收）

| 接口 | 输入 | 输出 |
|---|---|---|
| `countMessageTokens` | `messages, {model, source}` | `{status:'ok', model, source, counts:Map<messageid,number>, total, accuracy, tokenizer, countedBy?, scope:'message_text', bound?}` 或 `{status:'unavailable', model, reason}` |
| `countRequestTokens` | `request, {model, source}` | `{status:'ok', model, source, total, accuracy, tokenizer, countedBy?, scope:'request', bound?}` 或 `{status:'unavailable', model, reason}` |
| `estimateVisibleStoryTokens` | `messages, {model, source}` | `{status:'ok', model, source, total, accuracy, tokenizer, countedBy?, scope:'visible_story', bound?}` 或 `{status:'unavailable', model, reason}` |
| `estimateNextRequestTokens` | `{fixedTokens, fixedTokensMeta, messages, draft, recallReserve, model, source, fixedTokensAccuracy?}` | `{status:'ok', model, source, total, breakdown:{fixedTokens,historyTokens,recallReserve,draftTokens}, accuracy:'approx' / 'rough', componentAccuracy, componentSources, tokenizer, countedBy?, scope:'next_request_estimate'}` 或 `{status:'unavailable', model, reason}` |

四个函数是记忆模块与上下文面板唯一计数接口（阈值判断、选批、注入截断、后台请求准入与面板预览都只经它们），不另写第二套分词或估算；完整返回值与语义见 `memory-retrieval.md` §5.6。`messages` 至少含 `messageid`、`text`、`is_system`、`extra[Symbol.for('ignore')]`。

`source` ∈ `auto` / `local` / `gateway` / `bytes` / `actual`：

- `local`：插件在 Web Worker 中使用随插件静态交付的可靠 tokenizer 资产。首版只交付 `o200k_base` 一套 encoding，资产四键固定为 `{id:'o200k_base', family:'tiktoken', encoding:'o200k_base', version:'1'}`；只有官方模型映射确认使用该 encoding 时，对应文本范围才可标 `exact`。encoding 级精确不等于完整 Chat Completions 请求精确；没有已确认模型映射、chat template、special tokens 或请求封装时只标 `rough`。闭源模型不会因用了社区 tokenizer 或同一 encoding 而被标为完整请求 `exact`。
- `gateway`：经 `POST /memory/count`（plugin-3.5）取得官方预检计数。当前只接受 `scope:'request'`；`message_text` / `visible_story` 返回 `scope_unavailable`，`auto` 使用本地来源，不回退字节公式。
- `actual`：只接受已经证明属于当前 Apercus 主请求的 Gateway 真实 usage 锚点，`scope:'request'`、`source:'actual'`、`accuracy:'exact'`。它不是发送前预测，也不能用于逐楼或可见故事范围；范围不符返回 `scope_unavailable`。
- `bytes`：保留的显式诊断回退，按文本 UTF-8 字节数 ÷ 3.35 向上取整，`tokenizer` 固定为 `{id:'bytes-3.35', family:'bytes', encoding:'utf-8', version:'1'}`，只标 `rough`，不设置 `countedBy`；`auto` 不再使用它。
- `auto`：本地优先；有可靠本地计数就返回本地结果并如实标准确度。官方预检与真实 usage 由调用方按场景显式选择，不在逐键、逐条消息或每次输入时自动请求 Gateway。

`source` 表示计数通道，四个函数成功结果统一返回；`countedBy` 只在 Gateway 结果提供时透传其实际计数机制，不是 `source` 的别名。本地结果的机制由 `tokenizer` 表示，不伪造 `countedBy:'gateway'`。`estimateNextRequestTokens` 的 `fixedTokensMeta` 为必填 `{source, tokenizer, chatId, modelId, requestSeq, structureKey}`；省略即返回 `mixed_count_source`。函数内部与当前 `lastRequestSnapshot` 复核，调用方不能只用数字声称来源。唯一允许的跨源组合是 `actual` 锚点 × `local` 历史，且模型在官方 encoding 映射内、`apercus.tokenizer` 四键与本地资产一致、聊天/模型/请求序号均匹配；此时结果 `source:'actual'`，`componentSources` 分别记录 fixed/history。其他异源、异 tokenizer 或快照不匹配返回 `mixed_count_source`。Gateway 未返回 tokenizer 或模型未映射时，可显示 `rough` 预览，但不得放行自动压缩。

`request` 是最终请求视图 `{model, messages, tools?, tool_choice?, response_format?}`。`countRequestTokens` 的 `gateway` 来源把该视图交给 `/memory/count`，只有 `scope:'request'` 才可用；`local` 结果即使文本分词精确，缺少请求封装时也只能是 `rough`。`actual` 只从内存中的 usage 锚点取值，不接收浏览器伪造的 usage 对象作为计数依据。`status:'unavailable'` 是正常失败结果，不抛异常、不返回 0；调用方不得继续做依赖该计数的预算准入。

本地组件计数复用 `ui/token/count-cache.mjs` 的 2000 条 FIFO/hash 缓存，不另建组件缓存。消息键为 `encoding + textHash + scope`，固定组件用配置结构 hash；只保存计数与准确度元数据，不保存正文。不建通用 dirty 依赖图，结构变化递增 epoch/revision 后防抖重建，未变组件靠 hash 命中；切聊天、换模型、换 tokenizer 或目录变化时整表清空。

主请求 usage 观察器只读，不修改请求或响应。安装时捕获原始 `fetch` 引用，插件自己的召回搜索与其他后台请求必须使用该原引用，不经过观察器。观察器只在用户可见主生成（`GENERATION_STARTED` 的第一个实参 `type` ∈ `normal` / `continue` / `regenerate` / `swipe`，且第三个实参 `dryRun === false`；排除 `quiet`、`impersonate` 与 dry-run）后武装，并记录该 `type`。任何非白名单或 dry-run 的 `GENERATION_STARTED` 立即清除已武装许可。武装后第一个 `CHAT_COMPLETION_SETTINGS_READY` 的 `generate_data.type` 必须仍在同一白名单内且等于武装时记录的 `type`，并满足 `chat_completion_source:'custom'`、`custom_url:'https://api.apercus.ai/v1'`，且当前 chat/model/epoch 匹配，才分配唯一 `requestSeq`；否则立即清除许可。该许可只对紧随其后的一个 `POST /api/backends/chat-completions/generate` 生效，并匹配 method、URL 与 `JSON.stringify(generate_data)` 的只读请求体指纹；指纹只保存哈希值与长度，不保存正文。配对后立即 disarm；任何字段、指纹、聊天或世代不匹配都清除许可，不重试猜测。只克隆已配对请求的响应，只接受 Gateway 保留命名空间 `apercus` 中 `model` 等于该 `generate_data.model` 且通过完整校验的真实 usage，不读取裸 `usage`。`requestSeq` 是观察器内部序号，由一次性 fetch 配对绑定到内存 capture，并用于 `lastRequestSnapshot` / `fixedTokensMeta` 的身份匹配，不是 Gateway `apercus` 字段；Gateway 不携带也不要求回传该序号。SSE 只在成功到达 `[DONE]` 或 EOF 后接受最终 `apercus`；出现多个 `apercus` 帧、重复键或无法唯一解析的歧义帧时整次放弃。第三方 Custom 源、其他扩展请求、插件的召回搜索与 dry-run 一律不克隆、不解析。原响应立即交给 ST，解析失败全部吞掉，不保存请求/响应正文。新增真实 usage 后按「锚点 + 锚点后本地增量」更新，后续校准比例只接受 0.3–3.0，异常比例放弃校准。

结构变化（预设、世界书、状态块、人物名册、召回、聊天加载等）先更新本地预览；约 600ms 防抖后才可发起低频官方校准。同一时刻最多一个在途校准，最小间隔 3–5 秒，按请求序号与结构 hash 丢弃过期响应；429 退避，其他失败保留本地值并标「未校准」。只有已组装的完整请求视图才能做官方请求计数。ST 1.19.1 的 dry-run 可取得预设/世界书组装后的 messages，但不含当前输入框新消息、工具注册与全部来源改写，因此 dry-run 结果只能标为预览校准；最终以真实发送时的 `CHAT_COMPLETION_SETTINGS_READY` 请求视图和主响应 usage 为准。打字不触发计数，也不触发官方校准。

实现状态（2026-12-26）：四个函数、本地 tokenizer、缓存、usage 观察器与面板已实现（隔离测试通过，未实机验收）；`/memory/count`（plugin-3.5）与 `/memory/chat`（plugin-3.6）同批实现。状态分析、摘要、搜索、画像的后台请求准入仍强制使用 Gateway 完整请求计数，搜索始终要求 `exact`。

## memory-2. 记忆检索工具（设计稿，未实现；V1/V5 字段已收口）

| 工具 | 类型 | 参数 | 返回 |
|---|---|---|---|
| `read_summaries` | 读 | 全部可选、模型自选：`entities?`、`q?`（关键词数组，1–8 个）、`q_mode?`（`any` / `all`，默认 `any`）、`messageid_from?`、`messageid_to?`、`order?` | `{items:[{id,s,entities}],total}`；超限信封见 `memory-retrieval.md` §4.3；不分页 |

`read_summaries` 只基于有效 Entry：`status:'ok'`、所有来源 `hiddenByMemory:true`、当前隐藏且 `messageid/hash/role` 匹配。工具不做语义排序。按实体筛选时先把名字经人物名册展开为该角色的全部叫法，再匹配内联 `entities`；名册见 memory-4。

搜索模式的启用门槛：必须先取得插件设置的 `requestTokenBudget`，并取得 `memory-retrieval.md` §5.5 要求的精确请求计数。该上限是用户可调的插件请求预算，不是模型真实窗口，也不要求 Gateway 新增模型窗口字段。`requestTokenBudget` 或精确计数来源不可用时保持不可用，不派单、不用固定常数或 `contextTokenBudget` 替代；召回按 `empty + consumed:true` 收口，助手稳定显示不可用。其余门槛（Gateway 按用途放行检索/工具权益、仅走 chat completions、目标面须支持 `tool_choice:'required'`）见 `memory-retrieval.md` §4.2。

`Entry` 是一条事件摘要：`id`、`batchId`、`sources[{messageid,hash,role,hiddenByMemory}]`、`rev`、`s`、`entities[{name,type,aliases?}]`（`type` 为 `character|object|other`）、`status:ok|stale|orphan`。实体与摘要内联存储，不单独维护实体表；`read_summaries` 只返回 `{id,s,entities}`，完整 Entry 由 `memory_get` 返回。最终搜索输出为 `{"ids":["1-1","1-2"]}`，数量不设上限，只能包含本次工具结果中出现过的摘要 id。注入时按模型顺序取前 3 个事件注入原文，其余事件只注入摘要 `s`；实际注入量受召回预算约束（`memory-retrieval.md` §4.5）。

搜索请求经 ST Chat Completions 生成端点发送（请求与响应形状见 `memory-retrieval.md` §4.2）；仅当当前 ST Chat Completions 设置 `custom_url` 精确等于 `https://api.apercus.ai/v1` 时发出，非 chat 中继目标、第三方 Custom URL 或设置不可读时不发出计数或生成请求（不调用 `POST /memory/count` 或生成端点，不读取或发送 `api_key_custom`），仅经 `POST /memory/metadata` 按请求失败归 `empty + consumed:true`；每轮发送前再次确认同一传输前提，再用 `countRequestTokens` 对最终请求（含 `tools` 与已回传的工具调用结果）计数，经 `POST /memory/count` 取得，`scope:'request'` 且 `accuracy:'exact'` 才发送。插件不设搜索超时，不自动重试；请求失败、计数不可用或循环超限按 `empty + consumed:true` 收口。召回结果结算写回 `apercus_memory.recall` 经 `POST /memory/metadata`：最多 3 次尝试（首次立即，重试等待依次 0 ms、200 ms）；仅网络失败（status 0）与 5xx 在剩余次数内重试，409 按 `metadata_conflict` 重载且不重试，其余 4xx 与本地状态 / 校验失败立即停止。重试耗尽（含遇 4xx 停止）后 recall 保持 `searching`、`consumed:false`，仅在内存保留与当前 `chatId/requestId/epoch` 匹配的 pending 结算；下一次 recall tag 先对该 pending 单次重试，成功后再判定是否派发新搜索，失败则保留到后续 tag；不匹配或当前 recall 已不是同一次 `searching` 时清除 pending，不覆盖新 recall。`tools` 只含 `read_summaries`（入参 `READ_SUMMARIES_INPUT_SCHEMA`），非法入参回传 `{"error":"invalid_arguments"}`；最多 3 轮、累计最多 5 次工具调用。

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

## memory-4. 长期状态与画像（部分实现：长期状态与画像读写已实现，助手工具未实现；V3 字段已收口）

| 数据 | 说明 |
|---|---|
| `chat_metadata.apercus_memory` | `schema`、`config`、`entries`、`characters`（人物名册 `{id,name,aliases,alwaysInject}`）、`recall`、`epoch`、`nextBatchId`、`excluded`、`lastCompression`、`failures` 等；完整结构见 `memory-retrieval.md` §2 |
| `chat_metadata.apercus_state` | `schema`、`epoch`、`blocks`（按名册角色 `id`）、`recentDiffs`、`previous`、`history`、`config`、`progress`（`{messageid, hash}`） |
| `StateBlock` | `rev/why/whyFrom/rel/commit/arc/ext`（别称在人物名册，不在状态块） |
| `StateConfig` | `rev/enabled/maxCommit/analysisInterval` |
| `extension_settings.apercus_state_profile` | `schema` + `summaryProfile` / `analysisProfile`（各 `text/locked/updatedAt`）；前者只注入摘要生成，后者只注入状态分析 |

画像学习：摘要画像 / 分析画像编辑器的「应用并学习」只处理该份画像（旧 `text`、用户手动保存的新 `text` 与字段级 diff），经 `POST /memory/chat`（plugin-3.6，`task:'profile'`）发送；输出为去除首尾空白的纯文本、≤12000 字。发送前 `requestTokenBudget` 有效，且 `countRequestTokens` 给出 `scope:'request'`、`exact`（或来源明确给出保守上界的 `approx`）的完整请求计数，加输出预留 16384 ≤ `requestTokenBudget`；否则不发送，保留手动保存的版本并提示。学习结果展示 diff，用户确认后写入并只复核这一份的 `updatedAt`；失败保留手动版本、不自动重试。完整规则见 `long-term-state.md` §6.2。

写协议：接受旧快照的助手写入带 `expected_rev` 或 `expected_updatedAt`；`state_analyze` 基于当前状态执行，不带快照。`memory_resummarize` 不带快照，执行前重新核对压缩区间全部来源的坐标与 hash。确认走对话里的 IDE 逻辑：用户明确同意后助手才调用写工具，插件不另设确认面板，也不设 `dry_run` / `snapshot_token`。完整 schema 见 `long-term-state.md`。

实现状态（2026-12-26）：长期状态、画像、面板配置与 metadata 写回已实现（隔离测试通过，未实机验收）；助手工具未实现。所有 `chat_metadata.apercus_memory` / `apercus_state` 写者——包括 `apercus_memory.characters`（人物名册）、`apercus_memory.config`（摘要配置：聊天没有配置时表单预填文档默认值与 `memory-retrieval.md` §3 的默认摘要提示词，首次保存 `rev` 为 1）、`apercus_state.config`（分析设置）、摘要 Entry 与隐藏 / 回滚、状态写回（`blocks`、`progress`、`history`）等——统一经 `POST /memory/metadata`（plugin-3.7）持久化，写 `apercus_memory` / `apercus_state` 时不再经 SillyTavern 的 `saveMetadata` 或绕过该路由写聊天文件；隐藏与标签剥离仍可经 ST 保存消息。请求按整命名空间替换；`expectedIntegrity` 与 `patch` 必须来自同一份命名空间快照；写者发起时捕获 `target` 与聊天加载 epoch，仅 200 且两者仍匹配时原子更新 ST 内存对应命名空间与 `integrity`，否则丢弃响应且失败不改内存；409 `metadata_conflict` 仅重载仍匹配的当前聊天并丢弃本次写，不自动重试。配置类写入仍带其依据的 `rev`，对不上就不写，并重新载入现存设置。画像 `extension_settings.apercus_state_profile` 仍写 `extension_settings`，不经过该路由。画像存取与学习、摘要请求与 Entry 写回、召回搜索执行已随实现批接入；助手工具依赖网关 Agent/MCP 契约，未落地前保持不可用。

## plugin-5. 变更纪律

- 新增或修改插件路由、字段、错误码，或限流、同源、写副作用等行为语义：契约变更走独立 docs PR，先改本文并在 `api-changelog.md` 登记，合入后再改实现与测试。
- 记忆接口未实现前不得暴露为 HTTP 路由；网关侧字段、错误码与权限以 Gateway 仓库为准，本仓库不新增、不重新定义。
