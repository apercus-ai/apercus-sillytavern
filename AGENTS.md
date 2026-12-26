# AGENTS.md — Apercus SillyTavern 插件

本仓库是 Apercus Gateway 的 SillyTavern UI 扩展与服务端插件，当前为**本地实机接入版**（生产仍待验收）。所有贡献者与 AI agent 遵守以下规则；更具体的流程以本文件为准。

## 当前范围（硬边界）

1. **统一 Pass**：Pass 是未来唯一的身份权威。登录、账户绑定、凭据交付只能来自网关侧批准的授权/交付契约（当前＝网关连接契约 v1.35 草稿：官方网页授权＋插件登录凭据；契约文档已合入网关 main，C1 冻结状态以网关仓库为准；控制面已挂载——2026-12-06 探测 `POST /api/connect/requests` 200、`GET /api/plugin/me` 401；同日已在本地 1.19.1 实例完成通行证登录、门户批准、凭据领取与模型接入（冒烟非验收，不替代 C1/C2/C3 与生产前置）。**例外（relay credential carve-out）**：非 chat 协议面的 relay credential 是插件服务端生成的本地回环 bearer 凭据，不是 Pass/网关登录凭据，不来自也不替代网关授权/交付契约，不能直接认证网关数据面；持有者可经回环中继、以绑定用户的网关 key 发起模型调用（受中继准入、绑定状态与网关策略约束）。在网关正式批准并交付该凭据类型前，非 chat 面保持编译期禁用。
2. **无后端授权就不假装成功**：网关授权/交付契约未落地前，不得实现真实登录、不得返回伪造的成功响应，不得把 501 改写成“已登录”，不得把本地状态展示成已连接。「已授权」与「已连接」分层——已连接只在酒馆报告连接成功后显示；契约交付前不得标记已授权。
3. **不手填 key、不使用共享 key**：不提供手填 key 输入框，不回退共享 key，不把 Pass 身份令牌当作网关 key，不引入任何替代凭据方案。插件只经网关连接契约取回网关 key；key 列表只查询与选用，不创建 / 删除 / 重置。relay credential 不是手填/共享/替代网关 key 方案：仅由服务端经 `POST /relay-sync` 写入 ST `api_key_custom` 的 active 条目，启动阶段只做清理与归属撤销、不签发新凭据；插件流程不写入浏览器/前端状态/日志/响应；部署必须保持 ST `allowKeysExposure: false`（否则 ST 原生 view/find 可回显 secret）。
4. **无 raw key 持久化**：浏览器不写 localStorage/sessionStorage，不保存或回显原始 key、Authorization、Cookie 或上游凭据；服务端仅可把网关连接契约（v1.35 草稿）取得的 key 与插件登录凭据、以及插件服务端生成的 relay credential 写入 ST 服务端 secret 的两个命名空间——`apercus_gateway`（封闭字段信封：`{"version":1,"login_credential","key","username"}`，可选 `custom_keys` 归属列表 ≤8、`auth_generation`、`attempt_id`（当前接入令牌，仅用于 `/release-custom-key` 栅栏与重启后核对）、`released_attempts`（已释放接入令牌的有界墓碑 ≤32，用于重启后拒绝迟到的 `/apply-model` 与 `/relay-sync`）、`relay_ownership`；未知键按解析失败处理）与 `api_key_custom`（ST Custom 源读取的原始值；**仅在用户确认接入 Custom 源时**按 ST 原生保存路径写入——已按 ST 1.17.0 源码实证：`SECRET_KEYS.CUSTOM` / 前端 `writeSecret` 同路径、服务端 secrets.json、浏览器零持久化）——不写其他 secret，写入均 fail-closed（写失败不标记已授权），不持久化原始请求头/请求体/上游错误正文。`relay_ownership` 只存 relay credential 的 SHA-256 指纹（active/pending/history），raw relay credential 只允许存 `api_key_custom` 的 active 条目；`custom_keys` 仍只管理 chat 网关 key；进入非 chat 时删除 `api_key_custom` 中插件自有网关 key 条目（信封保留网关 key 供切回 chat），旧 relay 条目按归属清理；不持久化/不删除用户自有 secret。控制面已挂载后，写路径仍只在真实网页授权批准并领取成功后可达；本仓 stub/fixture 测试不代表验收。
5. **无 updater / download loader**：本阶段不实现自动更新或下载安装器。
6. **node tests**：测试使用 `node --test`，只依赖 Node 原生能力（Node >= 20），不引入 npm 运行时依赖。测试使用隔离 stub/fixture，不代表真实 Pass 或真实 SillyTavern 验收。
7. **未批准不得生产使用**：在网关连接契约通过批准、C2/C3 交付且 C1 冻结前，本插件不得用于生产环境。部署前置分开两条：① **多用户隔离**仅在 ST `enableUserAccounts: true` 下成立（反向代理认证只产生单一 principal，不能替代 ST 用户边界）；② **DNS rebinding / 宿主防护**须 `hostWhitelist` 开启并列出实际 host，或置于认证反代之后。多用户部署需同时满足 ①，并满足 ② 之一。默认单用户 ST（`enableUserAccounts: false`、`hostWhitelist` 关闭）下，本机不可信网页可经 DNS rebinding 绕过插件同源闸——「可信本机」不含本机浏览器中的不可信网页。插件自身另有 Host 允许清单兜底：默认仅 loopback 字面量，非 loopback 部署须经 `APERCUS_ALLOWED_HOSTS` 显式放行；该清单不是 ST `hostWhitelist`/认证反代的替代。
8. **不记录虚假支持版本**：只写实际核对过的版本。源码按 SillyTavern 1.17.0 核对；本地 1.17.0 实例完成安装加载与 UI 冒烟，2026-12-06 又在本地 1.19.1 实例完成真实网关连接、模型接入与查询面联调（**冒烟不是验收**）；不得宣称支持未实测版本。
9. **记忆模块持久化边界**：摘要/状态只写 `chat_metadata.apercus_memory` / `apercus_state`；画像只写 `extension_settings.apercus_state_profile`；不写其他 ST 设置或 secret；模型调用只经插件现有连接与固定上游。

## 固定目标

服务端出站只访问两类编译期常量目标（两个 host），禁止请求方覆盖：

- 数据面 host `https://api.apercus.ai`：`/v1/chat/completions`（chat 直连与 B2 规划转发，Bearer 当前 key）、`/v1/responses`、`/v1/messages`（非 chat 中继，Bearer 当前 key；`responses` 需网关实际挂载）
- 网关 host `https://gateway.apercus.ai`：`/api/connect/*`（连接授权：发起 / 轮询）、`/api/plugin/*`（查询面九端点（含退出登录））

固定回环监听地址与端口（`127.0.0.1:17861`）及 relay 目标 URL（`http://127.0.0.1:17861/<face>/v1`，face ∈ `anthropic` / `responses`）同为编译期常量，禁止请求字段或环境覆盖；监听失败不换端口、直接 fail-closed。

身份：插件正常路由只取 SillyTavern 注入的当前用户目录（`req.user.directories`），不读请求体/查询参数/请求头里的 user id，也不回落到默认用户或共享凭据。本地回环中继以 relay credential 校验材料解析到当前用户绑定并固定快照、复核世代，不把路径形状当作鉴权；启动清理通过 ST users 模块 `getUserDirectoriesList()` 逐用户按精确归属处理（只做清理与归属撤销，不签发 relay credential、不激活映射），启动阶段没有 `req.user`。

## 目录与安装

- `ui/`：SillyTavern UI 扩展（`manifest.json`、`index.js`、`logic.mjs`、`memory/tag-codec.mjs`、`style.css`）。
- `server/`：SillyTavern 服务端插件（`index.js`、`core.js`、`package.json`），路由挂载在 `/api/plugins/apercus-gateway`。
- `test/`：`node:test` 测试。
- 安装由用户手动完成：UI 复制到 `<ST>/data/<handle>/extensions/apercus-gateway/`；server 复制到 `<ST>/plugins/apercus-gateway/`，仓库 `docs/` 复制到 `<ST>/plugins/apercus-gateway/docs/`（设计中的助手 `docs_search` 只读该目录，缺失须返回 `docs_unavailable`；工具未实现前不宣称可用，见 `docs/memory-assistant.md` §3.2），并由用户设置 `enableServerPlugins: true` 后重启。agent 不得修改用户的 SillyTavern 安装或配置。
- 本仓库根不是 UI 扩展仓库：`manifest.json` 在 `ui/` 下，不能直接用仓库根 URL 安装 UI 扩展。

## 协议声明

服务端与 UI 共同强制协议面门控：`chat` 为既有可用面；`anthropic` / `responses` 仅在网关正式批准并交付 relay credential 凭据类型、原生适配器落地、face 加入服务端编译期 `VERIFIED_FACES` 且中继可用后可选（`responses` 还需网关 `POST /v1/responses` 实际挂载门控），未验证/未挂载面在 UI 禁用且服务端 `/apply-model`、`/relay-sync` 与中继路由一律拒绝；当前编译器默认未登记任何已通过真实 ST 门控的非 chat face，故两者保持禁用。不得把目录展示、`/status` 200 或 `/status.protocols` 解释为可连接。

## API 契约

- `docs/api/api.md` 是插件内部 API 的唯一契约源；只写插件自身路由、字段、错误码、行为语义与未实现接口，不重新定义网关端点。
- 新增或修改路由、字段、错误码，或限流、同源、写副作用等行为语义：契约变更走独立 docs PR，先改 `docs/api/api.md` 并在 `docs/api/api-changelog.md` 登记，合入后再改实现与测试。
- 中继端点族（`POST /<face>/v1/chat/completions`、`GET /<face>/v1/models`）挂在固定回环端口，不挂在 `/api/plugins`，不写入插件内部 API 路由表；部署前置必须满足 ST 访问认证/可信反代、`hostWhitelist`、CSRF、`requestProxy.bypass` 含 loopback、`privateAddressWhitelist` 含 loopback、`allowKeysExposure: false`、ST 日志级别/访问控制；`settings.json` 服务端只做原子读-改-写，仅清精确匹配的插件 relay URL 并保留无关配置，写失败不得跳过撤销映射与删除插件 secret。
- 未实现接口必须标注实现状态（如“设计稿，未实现”）。设计稿接口不得写成 HTTP 路由；已挂载的保留路由必须在契约里标明未实现。未定稿的数据结构、字段与工具定义另标「待拍板」，拍板前不得据此实现。
- 本仓库文档只维护插件内部契约；网关侧端点、字段、错误码与权限可以引用、不得在本仓库重新定义，一律以 Gateway 仓库 `docs/api/api.md` 为准。

## 校验

```bash
node --test
npm run check
```

`npm run check` 覆盖服务端与测试文件的 CommonJS 语法、`ui/logic.mjs`、`ui/memory/tag-codec.mjs` 以及 `ui/index.js` 的 ESM 语法。提交前两者都应通过；测试通过不等于实机验收。

## 变更纪律

- 不提交、不推送、不部署，除非用户明确要求。
- 不修改现有 SillyTavern 安装、用户配置或其他扩展。
- 网关侧 API 契约以 Apercus Gateway 仓库的 `docs/api/api.md` 为准，不得单方面新增网关字段、错误码或权限；插件内部契约以本仓库 `docs/api/api.md` 为准。
