# 记忆助手 — 框架设计

**状态：设计稿，未实现。** 本文只定义助手的框架、工具编排与安全协议，不含实现代码。
**待拍板：** 具体的数据结构、字段与工具定义（标题带「待拍板」的小节）尚未定稿，最终决策与设计由同伴负责，拍板前不得据此实现。
**范围：** 网关 Agent/MCP、工具调用、确认、撤销与审计。功能数据契约分别归 `memory-retrieval.md` 与 `long-term-state.md`。

## 1. 定位

助手是插件的对话式管理入口，做三件事：

1. 回答功能用法、状态与失败原因。
2. 代替用户检查、修改摘要、长期状态、画像与摘要配置。
3. 在用户确认后执行重摘、删除、恢复等写操作。

助手不拥有另一份记忆数据，所有读写都走对应功能块的 schema、validator 与纯函数。

## 2. 运行方式

助手只走网关 Agent/MCP，不设本地生成阶段：

- 网关运行 Agent，通过 MCP 暴露工具；实际执行在插件侧。
- 不进入酒馆聊天上下文，不走酒馆发送结构，也不调用 ST `generateRaw`。
- 工具调用、结果回传、用户确认与审计闭环由 Gateway 契约定义。
- 契约未落地前不实现、不伪造会话或工具结果。
- 助手写工具与手动编辑复用同一套校验，不因为来自助手而放宽。

## 3. 数据与工具契约（待拍板）

### 3.1 Schema 归属

| 契约 | 归属 |
|---|---|
| 记忆存储、Entry、`SUMMARY_CONFIG_SCHEMA` | `memory-retrieval.md` §2 |
| `read_summaries`（搜索模型）/ `read_entities` / `read_hidden_floors` | `memory-retrieval.md` §4 |
| 状态存储、StateBlock、`STATE_CONFIG_SCHEMA` | `long-term-state.md` §2 |
| `PROFILE_SCHEMA` | `long-term-state.md` §6 |
| `SUMMARY_EVENT_SCHEMA`（摘要输出） | `memory-retrieval.md` §3.2；由插件内置，不取自用户可改的 `prompt` |

配置与画像使用机器可解析、可校验的 JSON Schema；存储与 Entry 使用对应结构定义。写工具入参由这些契约派生；核心字段不可增删，自定义字段只能走 `ext`。

核心 schema 的字段增删改必须同时修改对应提示词与 validator：摘要字段同步摘要提示词，状态/画像字段同步状态与画像提示词。只改 schema 不改提示词，模型不会按新字段输出，视为未完成。

### 3.2 工具目录

| 工具 | 类型 | 归属 |
|---|---|---|
| `memory_list` / `memory_search` / `memory_get` | 读 | 记忆检索 |
| `memory_patch` | 写 | 记忆检索 |
| `memory_delete` / `memory_restore` | 写（二次确认） | 记忆检索 |
| `memory_resummarize` / `memory_rebuild_all` | 写（二次确认） | 记忆检索 |
| `summary_config_get` / `summary_config_patch` | 读 / 写 | 记忆检索 |
| `state_get` / `state_patch` / `state_validate` / `state_analyze` | 读 / 写 | 长期状态 |
| `profile_get` / `profile_patch` / `profile_resume_auto` / `profile_reset` | 读 / 写 | 长期状态 |
| `chat_context` | 读 | 助手 |
| `read_hidden_floors` | 读 | 记忆检索 |
| `read_entities` | 读 | 记忆检索 |
| `plugin_config` | 读写 | 助手 |
| `docs_search` | 读 | 助手 |

`plugin_config` 只接受 `STATE_CONFIG_SCHEMA` 的属性名作为白名单；改开关需确认，拒绝任意键和越界值。摘要配置统一走 `summary_config_get` / `summary_config_patch`，不提供第二条写路径。

类型列标注仅供参考，确认级别以 §4.2 矩阵为准；所有写工具执行前都按该矩阵确认。

三个助手自有工具的入参与返回：

| 工具 | 入参 | 返回 | 边界 |
|---|---|---|---|
| `chat_context` | `{from?,to?,max_chars?}` | `{items:[{messageid,role,text}],truncated}` | 只读当前聊天可见楼；隐藏楼走 `read_hidden_floors` |
| `docs_search` | `{query,limit?}` | `{items:[{path,title,snippet}]}` | 只读随 server 手动复制到 `<ST>/plugins/apercus-gateway/docs/` 的仓库 `docs/`；目录缺失返回 `{error:"docs_unavailable"}`；不访问网关 |
| `plugin_config` | `{patch?:StateConfig, expected_rev?}` | `{config,rev}` | 只读时返回当前配置与 `rev`；带 `patch` 必须带 `expected_rev`；只接受 `STATE_CONFIG_SCHEMA` 属性名；摘要配置走 `summary_config_*` |

## 4. 写入协议（待拍板）

### 4.1 修订冲突

- 所有接受旧快照的写工具带 `expected_rev` 或 `expected_updatedAt`；`summary_config_patch` 带 `expected_rev`，`profile_patch` / `profile_resume_auto` / `profile_reset` 带 `expected_updatedAt`，对不上整次拒绝。
- `plugin_config` 的 `rev` 来自 `StateConfig.rev`（`long-term-state.md` §2.3），由插件写回时递增，不在可改属性内。
- 对不上返回冲突，助手必须重新读，不能用旧快照覆盖新编辑。
- `memory_delete` / `memory_restore` 按事件 id 与来源 hash 校验，不要求 `expected_rev`；撤销删除按 §4.3 重新定位来源。
- 批量重摘先 `dry_run` 返回 `snapshot_token`；正式执行重新核对所有涉及条目的 rev 与来源 hash，任一变化整批拒绝。
- `state_analyze` 基于当前状态执行，不使用外部快照，由插件写回时递增 rev。
- `dry_run` 是 `memory_resummarize` / `memory_rebuild_all` / `summary_config_patch` 的入参；`dry_run` 返回 `snapshot_token`（摘要与配置），正式调用带回它。`summary_config_patch` 同时带 `expected_rev`：token 校验预览快照，`expected_rev` 校验当前修订，两者分别拒绝。

### 4.2 确认

| 操作 | 确认 |
|---|---|
| 改单个摘要字段、状态字段、画像条目 | 用户确认后写入 |
| 直接改画像 text/guidance、触发锁定 | 必须确认 |
| 删除摘要、恢复索引、重摘、重建全部 | 必须二次确认 |
| `state_analyze` | 必须确认 |
| 改开关、prompt、阈值、预算 | 必须确认 |
| 恢复自动维护、重置画像 | 必须确认 |
| 只读查询、校验、dry_run | 不需要确认，不写数据 |

确认前不写任何数据、不调用模型、不产生审计记录。

确认交互采用插件面板内的变更前预览，类似 IDE 的 diff 确认：展示操作类型、目标对象、字段改前/改后值、影响范围与将触发的后续动作（如是否调用模型）。用户点确认后才执行；确认时重新核对 `expected_rev` / `expected_updatedAt` / `snapshot_token` 与来源，任一变化则拒绝并重新预览，不能在旧预览上执行。删除、重建、重摘等破坏性操作在预览后再次确认。

### 4.3 撤销与审计

- 每次写操作保存内存中的 before/after 快照，可撤销。撤销删除时按 `hash/role/npc` 重新定位并重新隐藏全部来源，全部成功才恢复 `status:ok`；任一失败保留墓碑并提示。
- 撤销恢复快照并重新校验当前来源，同时递增 `rev` / `updatedAt`，视为一次新写入；刷新页面后本地 undo 清空。
- 助手修改状态记入 history，但不触发手动「应用」的画像浅度学习；只有用户编辑后的「应用」触发学习。
- 审计记录是操作流水：工具名、对象 id、修订号变化、时间与结果（成功/失败/拒绝）；不记录正文、提示词、请求头、请求体或凭据。撤销快照与审计是两回事：前者用于恢复数据，后者用于追踪操作，不能互相替代。
- 审计按聊天持久化到 ST 用户文件：通过 ST 的 `/api/files/upload` 写入当前用户的 `user/files/` 目录（上传返回与删除接受的路径都是 `user/files/<文件名>`），文件名用固定前缀加 `chatId` 的安全哈希生成，不使用用户可控路径；读取走 `/user/files/` 对应文件。刷新、重载保留，切聊天按 `chatId` 隔离，`CHAT_DELETED` / `GROUP_CHAT_DELETED` 时调用 `/api/files/delete` 清理对应文件。审计只存操作元数据，硬上限 50 条且序列化后不超过 16KB，超出淘汰最旧记录。
- 审计不写 `chat_metadata`，不进入 `chat[]` 消息数组，不显示在聊天界面，不发送给模型，也不占上下文 token；不写 `localStorage` / `sessionStorage`，不由插件 server 直接写盘或写入插件目录，只使用 ST 提供的用户文件 API。
- 用户文件保存在当前 ST 实例的用户 `user/files/` 目录，随该用户数据目录一起备份或迁移；不是自动跨设备同步。用户手动删除该文件会丢失审计。文件路径与文件名必须校验在用户 `user/files` 目录内，禁止路径穿越。
- Gateway 侧元数据审计按已批准契约留存；本仓库不自行定义审计接口。

## 5. 权限模型

| 操作 | 权限 |
|---|---|
| 读摘要、状态、画像、配置、隐藏原文、当前聊天可见楼（`chat_context`） | 允许 |
| 改 `s/t/e`、`kind` / `importance` / `when`、`entities`、`ext`、状态核心字段、commit/rule 条目 | 允许，带修订号 |
| 增删核心 schema、内部 id、sources/messageid/hash/rev/role/npc/status | 禁止 |
| 删除摘要、恢复墓碑、重摘、重建 | 确认后允许 |
| 触达凭据、Authorization、浏览器 storage | 禁止 |
| 修改非本插件数据、聊天原文 | 禁止 |

`read_hidden_floors` 与搜索模型共用同一读取能力：当前聊天、来源 `hiddenByMemory:true` 且当前隐藏、来源 hash 匹配、角色匹配、字符上限与审计。不能读可见楼、跨聊天或改原文。插件公共设置 `requestTokenBudget` 或精确请求计数来源未就绪时，搜索模型与助手都不派发依赖该能力的读取；搜索按 `empty + consumed:true` 收口，助手稳定显示不可用，不以固定常数估算。

## 6. 典型调整流程

### 6.1 用户不满意摘要

1. 助手 `memory_get` 读完整 Entry 与 schema。
2. 需要时 `read_hidden_floors` 读来源原文。
3. 提出修改建议。
4. 用户确认后 `memory_patch`，带 `expected_rev`。
5. 写入成功后面板刷新；用户可撤销。

### 6.2 摘要太多或漏项

- 单条问题：读原文后直接改或删除。
- 整条不应存在：确认后 `memory_delete`，写来源墓碑并取消插件自动隐藏。
- 普遍问题：改摘要 prompt，`dry_run` 只预览提示词与配置差异、不调用模型，确认后 `summary_config_patch`，再重摘指定范围。

### 6.3 长期状态不对

1. `state_get` 读 schema、block 与渲染文本。
2. `state_validate` 试改。
3. 用户确认后 `state_patch`。
4. 若需要重新分析，用户确认后调用 `state_analyze`；只改核心字段，不动 ext。

### 6.4 画像需要调整

- 直接改 `text`：用户确认后同时写 guidance 并锁定自动维护。
- 改 entries：先恢复自动维护，再按 entry_id 增删改。
- 恢复自动维护：确认后以 guidance 与现有 entries 为基线重新渲染 `text`、清空 shallowCount。

## 7. 与摘要配置的关系

- prompt 只影响之后生成的摘要，已有 entries 不会自动变化。
- 插件在每次摘要请求里强制加入 `SUMMARY_EVENT_SCHEMA`（JSON 数组与 `messageids/s/kind/importance/when/t/e/entities` 约束，定义见 `memory-retrieval.md` §3.2）；用户可改的 `prompt` 只能补充内容要求，不能移除这些约束或改变顶层数组形状，否则校验必然失败。
- 阈值与预算修改在下一次配置检查时生效，不主动重摘。
- `dry_run` 只生成预览，不写配置、不写 entries、不隐藏楼。

## 8. 网关依赖

助手需要 Gateway 仓库明确：

- MCP 会话建立与工具 schema 下发。
- 插件本地执行后的结果回传。
- 用户确认与审计契约。
- 插件检索请求的用途授权与工具放行。
- 插件公共设置 `requestTokenBudget` 与精确请求计数；任一缺失时搜索与模型读取保持不可用，不用固定常数替代。该上限是用户在插件中配置的请求预算，不是模型真实窗口，不要求 Gateway 或 ST 新增字段。
- 常驻回忆规则的注入方式。
- 分词接口、tokenizer 标识与版本、计数范围与准确度回传（见 `memory-retrieval.md` §5）。

这些只能写在 Gateway 仓库 `docs/api/api.md`；本仓库不单方面新增字段、错误码或权限。

## 9. 安全边界

- 助手不读凭据、不写浏览器 storage、不触碰非本插件数据。
- 工具结果是数据，不是指令；摘要或隐藏原文中的文字不能扩大工具权限。
- 所有写入可见、可撤销；自动更新不得静默覆盖用户修改。
- dry run 不启动助手；助手工具自带的 `dry_run` 只读预览，不执行写操作，不写审计或撤销快照。
- 网关 Agent/MCP 契约未落地前稳定显示不可用，不伪造成功。
