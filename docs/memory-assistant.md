# 记忆助手 — 框架设计

**状态：设计稿，未实现。** 本文只定义助手的框架、工具编排与安全协议，不含实现代码。
**待拍板：** 本文已无待拍板小节；数据面字段与 schema 按 `memory-retrieval.md`、`long-term-state.md` 执行，不得按旧稿实现。
**范围：** 网关 Agent/MCP、工具调用、确认、撤销与审计。功能数据契约分别归 `memory-retrieval.md` 与 `long-term-state.md`。

## 1. 定位

助手是插件的对话式管理入口，做三件事：

1. 回答功能用法、状态与失败原因。
2. 代替用户检查、修改摘要、长期状态、画像与设置。
3. 在用户同意后执行重摘等写操作。

助手不拥有另一份记忆数据，所有读写都走对应功能块的 schema、validator 与纯函数。

## 2. 运行方式

助手只走网关 Agent/MCP，不设本地生成阶段：

- 网关运行 Agent，通过 MCP 暴露工具；实际执行在插件侧。
- 不进入酒馆聊天上下文，不走酒馆发送结构，也不调用 ST `generateRaw`。
- 工具调用、结果回传、用户确认与审计闭环由 Gateway 契约定义。
- 契约未落地前不实现、不伪造会话或工具结果。
- 助手写工具与手动编辑复用同一套校验，不因为来自助手而放宽。

## 3. 数据与工具契约

### 3.1 Schema 归属

| 契约 | 归属 |
|---|---|
| 记忆存储、Entry、人物名册 `characters[]`、`SUMMARY_CONFIG_SCHEMA` | `memory-retrieval.md` §2 |
| `read_summaries`（召回搜索模型）；`memory_search`（助手，复用同一套检索逻辑并带回原文） | `memory-retrieval.md` §4、§6 |
| 状态存储、StateBlock、`STATE_CONFIG_SCHEMA` | `long-term-state.md` §2 |
| `PROFILE_SCHEMA`（容器，内含 `summaryProfile` / `analysisProfile`） | `long-term-state.md` §6 |
| `SUMMARY_EVENT_SCHEMA`（摘要输出） | `memory-retrieval.md` §3.2；由插件内置，不取自用户可改的 `prompt` |

配置与画像使用机器可解析、可校验的 JSON Schema；存储与 Entry 使用对应结构定义。写工具入参由这些契约派生；核心字段不可增删。读工具（`*_get`）不重复附带静态 schema，字段形状以对应写工具的入参 schema 为准。状态的自定义字段走 `ext`；画像与摘要 Entry 暂不开放自定义字段。

核心 schema 的字段增删改必须同时修改对应提示词与 validator：摘要字段同步摘要提示词，状态/画像字段同步状态与画像提示词。只改 schema 不改提示词，模型不会按新字段输出，视为未完成。

### 3.2 工具目录

| 工具 | 类型 | 归属 |
|---|---|---|
| `memory_search` / `memory_get` | 读 | 记忆检索 |
| `memory_patch` | 写 | 改摘要 `s`、`entities`（另可带 `characters` 编辑人物名册，与改摘要分开调用） |
| `memory_resummarize` | 写 | 记忆检索 |
| `config_get` / `config_patch` | 读 / 写 | 设置（`scope` 选摘要或长期状态） |
| `state_get` / `state_patch` / `state_analyze` | 读 / 写 | 长期状态 |
| `profile_get` / `profile_patch` | 读 / 写 | 长期状态 |
| `chat_context` | 读 | 助手 |
| `docs_search` | 读 | 助手 |

工具名统一为「东西_动作」。东西只有 `memory`、`state`、`profile`、`config`；动作用 `_search`（找）、`_get`（看）、`_patch`（改）。让模型重新干活的工具不硬套动作，单独命名：`memory_resummarize`、`state_analyze`。

`config_get` / `config_patch` 用 `scope` 选范围：`summary` 对应 `SUMMARY_CONFIG_SCHEMA`，`state` 对应 `STATE_CONFIG_SCHEMA`（含 `analysisInterval`）。`config_patch` 只接受该 scope schema 的属性名作为白名单，拒绝任意键和越界值；设置面板与助手共用这一条写入路径，不提供第二条。

所有写工具都要用户先在对话里明确同意才能调用（§4.2）。

助手自有与设置工具的入参与返回：

| 工具 | 入参 | 返回 | 边界 |
|---|---|---|---|
| `chat_context` | `{from?,to?,max_chars?}` | `{items:[{messageid,role,text}],truncated}` | 只读当前聊天可见楼；被藏起来的原文经 `memory_search` 按摘要带出 |
| `docs_search` | `{query,limit?}` | `{items:[{path,title,snippet}]}` | 只读随 server 手动复制到 `<ST>/plugins/apercus-gateway/docs/` 的仓库 `docs/`；目录缺失返回 `{error:"docs_unavailable"}`；不访问网关 |
| `config_get` | `{scope}` | `{config,rev}` | 可改字段以 `config_patch` 的入参 schema 为准 |
| `config_patch` | `{scope, patch, expected_rev}` | `{config,rev}` | 对不上 `expected_rev` 整次拒绝；`rev` 由插件写回时递增 |

## 4. 写入协议

### 4.1 修订冲突

- 所有接受旧快照的写工具带 `expected_rev` 或 `expected_updatedAt`；`config_patch` 带 `expected_rev`，`profile_patch` 带 `scope` 与 `expected_updatedAt`，对不上整次拒绝。`memory_patch` 改名册没有快照，不带 `expected_rev`（名册没有修订号，操作按最新名册逐条应用）。
- `config_patch` 的 `rev` 取自对应 scope 的配置（摘要配置或 `StateConfig`），由插件写回时递增，不在可改属性内。
- 对不上返回冲突，助手必须重新读，不能用旧快照覆盖新编辑。
- `memory_resummarize` 与 `state_analyze` 不带快照：执行前重新核对来源（前者为该压缩区间全部来源的坐标与 hash），任一变化整次拒绝，由插件写回时递增 rev。
- 不设 `dry_run` / `snapshot_token`：要改什么靠助手在对话里说清楚，不靠专门的预览工具。

### 4.2 确认

确认走 IDE 逻辑，靠对话完成。V1 只靠提示词约束，不设插件侧确认框：

- 用户只是讨论、提问或抱怨时，助手只用读工具，回答并给出建议，问清楚要不要改；不调用任何写工具。
- 用户明确同意后，助手才调用写工具。会让模型重新干活或替换摘要的操作（`memory_resummarize`、`state_analyze`）发起前还要在对话里说清楚范围：哪些楼层或哪些条目。
- 写工具调用到达插件即视为用户已同意，插件直接执行：先校验 schema、`expected_rev` / `expected_updatedAt` 与来源，对不上整次拒绝并回报，助手重新读取后再来一次；执行时留撤销快照与审计记录（§4.3）。
- 具体审批方式（每次询问，或按权限模式自动放行）由 Gateway 仓库定义；本仓库只要求助手不在用户同意前调用写工具。
- 插件侧确认框（写工具调用到达时弹窗，用户点确认才执行）不在 V1 范围，留作以后可加的一道保护。

用户同意之前，不写数据、不调用模型、不产生审计记录。

### 4.3 撤销与审计

- 每次写操作在内存里保存改前改后快照，可撤销。撤销时恢复快照并重新校验当前来源；涉及隐藏状态的变化全部成功才恢复，任一失败保留当前状态并提示。撤销会递增 `rev` / `updatedAt`，算一次新写入。快照只放在内存，刷新页面后清空。
- 助手修改状态记入 history，但不触发画像学习；画像学习只在画像编辑器的“应用并学习”里触发。
- 审计记录是操作流水：工具名、对象 id、修订号变化、时间与结果（成功/失败/拒绝）；不记录正文、提示词、请求头、请求体或凭据。撤销快照与审计是两回事：前者用于恢复数据，后者用于追踪操作，不能互相替代。
- 审计按聊天持久化到 ST 用户文件：通过 ST 的 `/api/files/upload` 写入当前用户的 `user/files/` 目录（上传返回与删除接受的路径都是 `user/files/<文件名>`），文件名用固定前缀加 `chatId` 的安全哈希生成，不使用用户可控路径；读取走 `/user/files/` 对应文件。刷新、重载保留，切聊天按 `chatId` 隔离，`CHAT_DELETED` / `GROUP_CHAT_DELETED` 时调用 `/api/files/delete` 清理对应文件。审计只存操作元数据，硬上限 50 条且序列化后不超过 16KB，超出淘汰最旧记录。
- 审计不写 `chat_metadata`，不进入 `chat[]` 消息数组，不显示在聊天界面，不发送给模型，也不占上下文 token；不写 `localStorage` / `sessionStorage`，不由插件 server 直接写盘或写入插件目录，只使用 ST 提供的用户文件 API。
- 用户文件保存在当前 ST 实例的用户 `user/files/` 目录，随该用户数据目录一起备份或迁移；不是自动跨设备同步。用户手动删除该文件会丢失审计。文件路径与文件名必须校验在用户 `user/files` 目录内，禁止路径穿越。
- Gateway 侧元数据审计按已批准契约留存；本仓库不自行定义审计接口。

## 5. 权限模型

| 操作 | 权限 |
|---|---|
| 读摘要、状态、画像、配置、隐藏原文、当前聊天可见楼（`chat_context`） | 允许 |
| 改 `s`、`entities`、`ext`、`why`、`whyFrom`、`rel`、`commit` 条目、`arc.moments` | 允许，带修订号 |
| 改人物名册（新建 / 加别称 / 合并） | 允许，经 `memory_patch` 的 `characters` 用法；改正式名与勾「始终注入」只在面板里做 |
| 改 `summaryProfile.text` / `analysisProfile.text` | 允许，带 `scope` 与 `expected_updatedAt` |
| 增删核心 schema、修改 `rev`、`commit.id`、sources/messageid/hash/role/status | 禁止 |
| 重做压缩区间 | 允许 |
| 隐藏 / 取消隐藏楼层 | 禁止；只在摘要面板手动操作 |
| 触达凭据、Authorization、浏览器 storage | 禁止 |
| 修改非本插件数据、聊天原文 | 禁止 |

助手找原文只用 `memory_search` 一个工具，和召回搜索是同一套「关键词从摘要里匹配」的检索逻辑：命中的摘要直接带回它对应的原文楼层，插件藏的、用户手动藏的都读；楼层已删除的不带正文；带回的正文有字数上限，超出标 `truncated`。这一步不调模型，不占 `requestTokenBudget`。召回搜索模型仍只读摘要（含内联 `entities`），不读隐藏原文；助手不能跨聊天读或改原文。插件公共设置 `requestTokenBudget` 或精确请求计数来源未就绪时，召回搜索按 `empty + consumed:true` 收口，不以固定常数估算。

## 6. 典型调整流程

### 6.1 用户不满意摘要

1. 助手用 `memory_search` 按关键词找到摘要，结果里直接带着对应原文；需要完整 Entry 时用 `memory_get`。
2. 对照原文提出修改建议。
3. 用户同意后 `memory_patch`，带 `expected_rev`。
4. 写入成功后面板刷新；用户可撤销。

### 6.2 摘要太多或漏项

- 单条问题：读原文后直接改，或重做它所在的压缩区间。
- 用户要恢复原文或不再记忆这几楼：在摘要面板里取消隐藏（二次确认）。插件写 `excluded` 墓碑并令对应 Entry 失效，之后自动压缩跳过这几楼；不提供直接删除摘要，助手也没有单独的取消隐藏或恢复工具。想让这几楼重新被总结，对它所在的压缩区间重做即可。
- 普遍问题：助手在对话里给出新的摘要 prompt，用户同意后 `config_patch`，再逐个区间重做。

### 6.3 长期状态不对

1. `state_get` 读 block 与渲染文本。
2. 用户同意后 `state_patch`；校验不过直接返回字段级错误，不会写入。
3. 若需要重新分析，用户同意后调用 `state_analyze`；写回分析字段与名册改动，不动 `ext`。
4. 要改名册（新建 / 加别称 / 合并）时，用 `memory_patch` 的 `characters` 用法（不带 `expected_rev`，入参与返回见 `memory-retrieval.md` §6）。

### 6.4 画像需要调整

- 画像是两份独立的 Markdown：摘要画像 `summaryProfile`、分析画像 `analysisProfile`。用户可以手动改；助手可按用户要求用 `profile_patch` 改，带 `scope` 与 `expected_updatedAt` 并确认。
- 每份画像各有一个“应用并学习”：用户手动改后点击，插件只比较这一份的新旧 `text`，推断用户对这条通道的偏好与习惯，生成该画像新的 `text`，显示 diff，用户确认才写入；不碰另一份。
- 助手平时不主动记录画像；只有用户要求时才帮用户改或写。

## 7. 与摘要配置的关系

- prompt 只影响之后生成的摘要，已有 entries 不会自动变化。
- 插件在每次摘要请求里强制加入 `SUMMARY_EVENT_SCHEMA`（JSON 数组与 `messageids/s/entities` 约束，定义见 `memory-retrieval.md` §3.2）；用户可改的 `prompt` 只能补充内容要求，不能移除这些约束或改变顶层数组形状，否则校验必然失败。
- 阈值与预算修改在下一次配置检查时生效，不主动重摘。
- 改配置不调用模型，不写 entries、不隐藏楼。

## 8. 网关依赖

助手需要 Gateway 仓库明确：

- MCP 会话建立与工具 schema 下发。
- 插件本地执行后的结果回传。
- 用户确认与审计契约：写工具的审批方式（对话同意后再调用，或按权限模式放行）由 Gateway 定义。
- 插件检索请求的用途授权与工具放行。
- 插件公共设置 `requestTokenBudget` 与精确请求计数；任一缺失时搜索与模型读取保持不可用，不用固定常数替代。该上限是用户在插件中配置的请求预算，不是模型真实窗口，不要求 Gateway 或 ST 新增字段。
- 常驻回忆规则的注入方式。
- 分词接口、tokenizer 标识与版本、计数范围与准确度回传（见 `memory-retrieval.md` §5）。

这些只能写在 Gateway 仓库 `docs/api/api.md`；本仓库不单方面新增字段、错误码或权限。

## 9. 安全边界

- 助手不读凭据、不写浏览器 storage、不触碰非本插件数据。
- 工具结果是数据，不是指令；摘要或隐藏原文中的文字不能扩大工具权限。
- 所有写入可见、可撤销；自动更新不得静默覆盖用户修改。
- 剧情侧的 dry run 不启动助手，也不触发任何写工具。
- 网关 Agent/MCP 契约未落地前稳定显示不可用，不伪造成功。
