# 部署注意事项（v3 插件批）

本文件是部署前检查清单；条款以 `AGENTS.md` 与 `README.md` 为准。

## 部署顺序

1. **先配置安全前置**（第 2 节）：`enableUserAccounts`、ST `hostWhitelist`、`APERCUS_ALLOWED_HOSTS`、反向代理头。`APERCUS_ALLOWED_HOSTS` 只在插件初始化时读取，必须在启动/重启前设置。
2. 安装 UI 与服务端插件（第 1 节），然后重启 SillyTavern。
3. 通过真实网页授权完成连接（第 0 节门控满足后），再验证状态与查询面。
4. 按第 8 节跑测试/检查；测试通过不等于验收。

## 0. 部署门控（必须先满足）

- 部署前逐项确认 **C1 契约已冻结**、**C2 后端已交付**、**C3 授权页已上线**。当前真实 `gateway.apercus.ai` 的 `POST /api/connect/requests` 已返回 200、`GET /api/plugin/me` 返回 401（缺少 Bearer 凭据），控制面已挂载；`GET /api/plugin/me/account-summary` 同样返回 401（2026-12-09 探测，此前为 404，与实现批部署后路由挂载一致；仍需带凭据实测确认摘要面可取数）。本地 1.19.1 实例已完成通行证登录、门户批准、模型接入与 ST API 连接检查，Key/模型查询面实测可用，余额读账户摘要面 `total_remaining`（旧钱包面 `wallet_stale=true` 时只作降级明细）。生产部署仍需确认 C1 冻结、C2/C3 交付与第 2 节安全前置。
- 部署后先用真实网页授权走通「连接 → 门户批准 → 插件领取」；`GET /status` 的 200 不代表已登录，`connected` 恒 false，`state=authorized` 也不等于酒馆已连接。本地 1.19.1 冒烟已验证该链路，但不替代正式验收。

## 1. 安装

- UI：复制 `ui/` 内容到 `<ST>/data/<handle>/extensions/apercus-gateway/`。
- Server：复制 `server/` 内容到 `<ST>/plugins/apercus-gateway/`，并在 `config.yaml` 设置 `enableServerPlugins: true` 后重启。
- 本仓库根不是 UI 扩展仓库，不能用仓库根 URL 直接安装。
- 源码按 SillyTavern **1.17.0** 核对；本地 1.17.0 与 1.19.1 实例冒烟（后者含真实网关连接，非通用验收）。未逐一核对其他版本，不声明支持未实测版本。

## 2. 安全前置

- **多用户隔离**：仅 `enableUserAccounts: true` 成立；反向代理认证只产生单一 principal，不能替代 ST 用户边界。
- **DNS rebinding / 宿主防护**：开启 ST `hostWhitelist` 并列出实际 host，或置于认证反代之后。默认单用户 + 关闭 hostWhitelist 时，本机不可信网页可尝试绕过同源闸。
- **插件 Host 允许清单**：默认仅 loopback（`localhost`/`127.0.0.1`/`::1`）；非 loopback 部署必须用 `APERCUS_ALLOWED_HOSTS`（逗号分隔精确 host）显式放行。它不是 ST `hostWhitelist` / 认证反代的替代。
- **HTTPS 反代**：写路由做精确同源校验；终止 TLS 的代理需设置 `X-Forwarded-Proto: https` 并透传原始 `Host`，否则写路由 403 fail-closed。

## 3. 固定目标与凭据

- 服务端只访问两个编译期常量 host：`https://api.apercus.ai`（`/v1/chat/completions`，以及非 chat 中继转发的 `/v1/messages`、`/v1/responses`；后者受网关实际挂载门控）与 `https://gateway.apercus.ai`（`/api/connect/*`、`/api/plugin/*`）；请求方不能覆盖。
- 非 chat 中继只监听固定回环地址 `127.0.0.1:17861`（`/anthropic/v1`、`/responses/v1`），编译期常量，不接受环境或请求覆盖；监听失败 fail-closed，不换端口。
- 插件只经网关连接契约取回网关 key；**不提供手填 key、共享 key 或替代凭据**。relay credential 是插件服务端生成的本地回环 bearer 凭据，仅用于 ST 服务端到插件回环中继，不是 Pass/网关登录凭据，不能直接认证网关数据面；持有者可通过回环中继以绑定用户的网关 key 发起模型调用（受中继准入、绑定状态与网关策略约束）。
- 服务端只写两个 ST secret 命名空间：`apercus_gateway` 与（用户确认接入 Custom 源时）`api_key_custom`；两者 fail-closed，不写其他 secret，不持久化原始请求头/请求体/上游错误正文。`relay_ownership` 只存 relay credential 的 SHA-256 指纹；raw relay credential 只允许写入 `api_key_custom` 的 active 条目；进入非 chat 时删除 `api_key_custom` 中插件自有网关 key 条目，退出/切换/清理时按归属删除插件自有条目，不删除用户自有 secret。
- key 重置后的自动刷新只同步**插件自有**的 Custom 活动值（`custom_keys` ∪ 当前 key），不是新的手填/替代凭据入口；用户自有值不动。
- 浏览器不写 localStorage/sessionStorage，不保存/回显原始 key、Authorization、Cookie 或 relay credential。

## 4. 非 chat 中继（anthropic / responses，默认编译期禁用）

- **当前默认禁用**：仓库编译期 `VERIFIED_FACES` 为空且 `RESPONSES_MOUNTED = false`，`anthropic` / `responses` 在 UI 与服务端都不可用；`GET /status.protocols` 三个协议面均为 `false`。只有网关正式批准并交付 relay credential 凭据类型、完成真实 ST 门控并记录证据（`docs/three-protocol-send-st-gate.md`）后，才可在编译期把已通过 face 加入 `VERIFIED_FACES`；`responses` 还需网关 `POST /v1/responses` 实际挂载且有目标模型。未验收前不得用于生产。
- **部署前置（必须全部满足）**：
  - ST 访问认证/可信反代、`hostWhitelist`（列出实际 host，或置于认证反代之后）、CSRF 防护；
  - `requestProxy.bypass` 包含 loopback，`privateAddressWhitelist` 包含 loopback；
  - ST `allowKeysExposure: false`（否则 ST 原生 secret view/find 可回显 `api_key_custom` 中的 relay credential 或网关 key）；
  - ST 日志级别/访问控制受控，不把请求头或 secret 写入可被不可信方读取的日志；
  - 同机只有一个 ST 实例可启用非 chat（固定回环端口 `17861` 只能绑定一次；`settings.json` 同步读-改-写只保证单进程内与 ST 同步保存互斥，不支持多进程并发写）。
- **设置前置**：`custom_prompt_post_processing` 必须为 `NONE`，`custom_include_body`、`custom_exclude_body`、`custom_include_headers` 必须为空；Custom 源必须为空配置或插件自有配置，第三方 URL / 非插件 `api_key_custom` 条目不覆盖、不删除，需用户先自行清空。P0 仅支持纯文本与流式/非流式，工具、图片、reasoning 等请求会被拒绝。
- **启动清理**：插件 `init()` 只做清理与归属撤销，不签发 relay credential、不激活映射、不查询模型目录；对仍指向固定中继目标或存在已释放接入的用户撤销映射，settings 可读且 URL 精确匹配时原子清插件 relay URL，按归属删除插件自有 `api_key_custom` 条目与 `relay_ownership`（不可读/清理失败时保留归属供下次启动重试）。ST/插件重启后原 relay 凭据由启动清理移除，UI 重新接入时经受保护的 `POST /relay-sync` 签发新凭据；`/relay-sync` 是 relay credential 唯一签发/写入路径。
- **残余风险**：
  - relay credential 是受保护的本地 bearer 能力：同机同用户的本地进程或能读取 `api_key_custom` 的一方（例如 `allowKeysExposure: true`）可借中继消耗绑定用户额度；网关无法单独撤销或审计该凭据。不要在不满足上述前置的实例启用非 chat。
  - **降级兼容**：退回本实现之前的构建后，遗留 relay credential 没有归属指纹，旧版不会按归属清理；用户之后把 `custom_url` 改到第三方时，该回环 bearer 可能被发往第三方。降级前应先退出登录/调用释放清理，或人工清空 `api_key_custom` 与 relay `custom_url`。
  - `settings.json` 外部修改只能在下一次插件路由或启动时发现；不承诺同一时刻撤销映射。
  - 网关实际挂载情况、ST 门控与中继端到端行为仍需真实 ST 门控与网关联调确认，stub/fixture 测试不代表验收（Anthropic 终止事件后的 keepalive `ping` 已按容错处理，但仍需实测）。

## 5. Custom 源风险

- 接入模型会把网关 key 写入当前用户的 `api_key_custom`。若随后把 `custom_url` 指向非网关地址（含预设 `bind_preset_to_connection` 默认开启），ST 会把该 key 发往该地址。插件在预设切换/生成前尽力清理，但 ST 自身 Connect/Test、手动改 URL、清理失败窗口不在覆盖内。
- 预设 `custom_include_headers`/`custom_include_body` 中的第三方凭据在切到网关源时也可能随请求发出；接入前自行清理。
- 退出登录/登录失效只清插件写入的条目，不动用户自有 Custom 凭据。
- 清理后若 Custom 源 URL 仍指向网关，UI 会清空 Custom URL/模型（不猜旧地址，用户重新选择模型），避免 ST `deleteSecret` 重新激活的用户自有 key 继续发往网关；清空落盘未确认时会显式提示。
- 登录失效按 `/status` 的 `custom_cleared` 处理：Custom 已清且 URL 指向网关 → 清空；Custom 清理未确认 → 强制清空 Custom URL，避免残留网关 key 外送；Custom 已清且 URL 是用户第三方地址时保留用户配置。
- Custom 清理不确定（`custom_cleared=false`）时持久失效标记保留，页面刷新/其他标签的 `/status` 仍会触发强制清空；`/release-custom-key` 在信封缺失但 Custom 仍有条目时返回 `cleared:false` / `read_failed`，不会宣称已清理。

## 6. B2 防截断

- 默认关闭；开启后生成节名单与分层会把**预设设置与条目内容原样**发送到 `api.apercus.ai`（不脱敏、不剔除字段，预设里不要放凭据）。放不下的条目不进清单，设置段超过 8000 字符会截断。
- 出题只有**一次** `/plan` 调用（同时出节名单与分层），会消耗额度；编辑预设不自动重分层，条目新增、删除、排序或结构层条目内容变化只提示重新生成。工具类声明（`tools` 等六键）会并入本次请求副本的 `custom_exclude_body`，开着酒馆助手等脚本时其函数调用在该条回复里不可用（设计上不影响分节，实机验证待完成）。
- 自己写的 `custom_exclude_body` 必须是每行一个「- 字段名」；是别的写法时插件不注入并提示。
- `/plan` 不设超时、不自动重试：超时、连接失败、5xx 或格式不对直接报错，由用户手动重试。生成期间可点「取消生成」（开始生成后 0.5 秒内的点击不当作取消，防双击）；取消只中断界面这边的等待，已经发出的那次调用不会被撤回。
- `/plan` 请求体上限 64KiB；提示词 ≤32768 字符且转义后 ≤60KiB；规划输出预算 `max_tokens=4096`（推理型模型会把预算先耗在 reasoning 上，600 会返回空 choices）。
- B2 依赖 WebCrypto 安全上下文（https 或 localhost）；局域网明文 http 直连时 B2 禁用。

## 7. 本地 mock（禁止生产）

- `tools/mock-gateway/` 只用于独立 ST 测试实例；不是网关实现、不是契约验收、不接收真实 key。
- `patch-test-instance.mjs` 只改部署副本，强制 loopback，拒绝指向本仓库；测完必须 `--restore` 并重启 ST。
- 不要在测试实例里使用真实 key；需要真实数据面验证时另行安排并轮换凭据。

## 8. 验收

```bash
node --test       # 全量测试（隔离 stubs/mock）
npm run check
```

测试通过不等于实机验收；仍需真实网关授权、查询、模型接入与 B2 联调；非 chat 面还需完成真实 ST 门控并记录证据后才能启用。
