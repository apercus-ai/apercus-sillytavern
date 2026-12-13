# 记忆模块数据面交接

> 给 Vespera 的交接说明。你只负责**数据面**：摘要字段与实体、长期注入数据的字段和内容、搜索工具的细节与 schema、摘要过滤/分页、LLM 如何更高效地使用搜索工具。拍板结果走独立 docs PR，合入后再改实现。

## 1. 你负责的范围

1. **摘要字段与实体**
   - `apercus_memory`、`Entry`、`Recall`、`excluded`、`failures`、`lastCompression`、`cursorHashes` 的字段与可选性。
   - `Entry` 必须带 `entities[]`；实体的类型、字段、别名、note 由你定。
   - `p` / `l` 由 `entities` 投影，实体索引不单独存储。
2. **长期注入数据的字段和具体内容**
   - `apercus_state` 的 blocks、cursors、scheduler、history 字段。
   - 每个角色实际注入的状态块内容与组织方式。
   - `PROFILE_SCHEMA`、画像条目、`locked`、`updatedAt`，以及画像实际注入的内容。
3. **搜索工具的细节与 schema**
   - `read_summaries` / `read_entities` / `read_hidden_floors` 的参数、返回、过滤条件、分页或不分页形式。
   - `too_large` 信封、`counts`、预算收口。
4. **LLM 如何用搜索工具更高效地过滤/搜索**
   - 工具描述怎么写、查询怎么组织、先过滤还是先取实体、多轮工具调用怎么收口。
   - `empty` / `timeout` / 解析失败时怎么退，不伪造结果。
5. **助手编辑摘要/长期注入字段的 schema**
   - `memory_patch` / `state_patch` / `profile_patch` 的可编辑字段、类型、枚举、长度与校验。
   - `entities` 的编辑规则、`p` / `l` 的投影规则。
   - 必须与 V1、V3、V4 的数据结构一致；助手只能写 schema 定义的字段，用户要加新字段时走 `ext` / 用户自定义字段，不新增核心字段；不能绕过 `rev` / `updatedAt` 校验。

对应的一些 schema 也归你：摘要请求/响应、`SUMMARY_EVENT_SCHEMA`、搜索工具参数/返回、state/profile 数据结构、助手编辑 payload、扩展字段机制。

## 2. 不在你范围

以下不要替我们拍，也不要在 schema 里绕过：

- `/models` 的上下文窗口字段：归主控。
- 分词器 / token 估算：归主控。
- 摘要配置（`SUMMARY_CONFIG_SCHEMA`）的字段与默认值：归主控。
- 调度、压缩触发、批次选择、重试/暂停：归主控。
- 隐藏/取消隐藏、`stale` 扫描、recall 状态机、工具运行时、UI、测试夹具：归主控或 Rorollln。
- HTTP/API 接口字段、传输层错误码：本仓库契约已有，不由你改。
- 助手写工具的**执行协议**（确认、`expected_rev` / `expected_updatedAt`、`snapshot_token`、回滚、持久化顺序、审计）：归主控；其**编辑 payload schema**归你。
- 提示词工程（摘要提示词、长期注入提示词）：归主控；你只提供 schema 变更说明/字段差异清单，不写提示词。

## 3. 硬约束

以下已经锁死，拍板时不得推翻：

- 摘要/状态只写 `chat_metadata.apercus_memory` / `apercus_state`；画像只写 `extension_settings.apercus_state_profile`。
- 不写其他 ST 设置或 secret；不持久化原始请求头、请求体、上游错误正文；不保存 raw key。
- 模型调用只经插件现有连接与固定上游。
- 记忆工具不暴露为 HTTP 路由；设计稿未实现前不得标“可用”。
- `hash` 统一按剥离全部 `<!--apercus-recall-->` 后的正文计算，取 sha-256 前 16 位。
- 摘要 `Entry` 必须包含 `entities[]`；`p` / `l` 由 `entities` 投影。
- **默认没有核心字段**：只有需要校验或驱动行为的字段才是核心（如 `status`、`rev`、`hash`、枚举、数值边界）；其余都是内容/可扩展字段。核心/内容的划分由 Vespera 定，实现者不得预设。
- 删除/插入/改写按 `hash` / `role` / `npc` 失配回滚；`cursorHashes` 形态由你定，但必须满足失配检测与回滚语义。

## 4. 需要拍板的清单

| 编号 | 需要决定 | 现有草案 |
|---|---|---|
| V1 | `Entry` 字段与 `entities` schema：由你决定哪些字段是校验/行为核心、哪些是内容/可扩展；`apercus_memory` / `Recall` / `cursorHashes` 形态 | `memory-retrieval.md` §2.2 |
| V2 | 摘要请求/响应、`SUMMARY_EVENT_SCHEMA`、结构化输出不支持时的降级 | `memory-retrieval.md` §3.2 |
| V3 | `apercus_state` 字段与每个角色实际注入的状态块内容；核心/内容字段划分由你定 | `long-term-state.md` §2、§5 |
| V4 | `PROFILE_SCHEMA` 与画像实际注入的内容；核心/内容字段划分由你定 | `long-term-state.md` §6 |
| V5 | `read_summaries` / `read_entities` / `read_hidden_floors` 的参数、返回、过滤、分页、`too_large` | `memory-retrieval.md` §4.3 |
| V6 | LLM 如何用搜索工具更高效地过滤/搜索：工具描述、查询策略、循环收口、失败退化 | `memory-retrieval.md` §4.4 |
| V7 | 助手编辑 schema：`memory_patch` / `state_patch` / `profile_patch` 的可编辑字段、类型、枚举、长度、`entities` 编辑规则、`p` / `l` 投影；必须与 V1、V3、V4 一致 | `memory-assistant.md` §3/§4、`memory-retrieval.md` §6 |
| V8 | 扩展字段机制：`ext` / 用户自定义字段的 key 命名、值类型、大小上限、校验、注入/渲染规则；用户要加“原本没有的字段”时走这里，不新增核心字段 | `memory-retrieval.md` §2.2、`long-term-state.md` §2 |

建议先拍 **V1、V3、V5**，它们直接卡服务端与 UI 的 adapter；V2、V4、V6、V7、V8 第二批。

## 5. 交回格式

开一个独立 docs PR，包含：

1. **决策表**：每个 V 编号一行，写明最终选择、默认值、否决的备选与理由。
2. **schema 草案**：能直接贴进设计稿的字段定义；不要只写“待定”。
3. **影响说明**：每个决策会动到哪篇设计稿、哪个实现 adapter、哪些测试。
4. **字段差异清单**：新增/删除/改名的字段逐项列出，供提示词工程同步修改摘要提示词与长期注入提示词；不要只写“schema 有更新”。
5. **更新设计稿**：把已拍板的「待拍板」改成最终口径；未拍的保留标记。
6. 不在该 PR 里改实现代码。

## 6. 三人分工

| 人 | 负责 | 第一批任务 |
|---|---|---|
| **Vespera** | 数据面：摘要字段/实体、长期注入数据、搜索工具、过滤/分页、搜索效率、助手编辑 schema、扩展字段机制 | 填 V1–V8；出决策表与 schema 草案；交字段差异清单；评审数据形状相关的实现 |
| **Rorollln** | 简单、纯函数、低依赖部分 | `TagCodec`（标签生成/剥离/hash）与测试；测试夹具与 `npm run check` 扩展；面板简单组件（可选） |
| **你** | 其他全部 | `/models` 窗口字段；分词器/token estimator；摘要配置；调度/批次；隐藏/取消隐藏与 `stale`；recall 状态机；工具运行时；助手写协议；注入时机/depth；提示词工程（摘要提示词、长期注入提示词）；UI 集成；本地 ST 冒烟与验收 |

Rorollln 的部分不碰分词器、调度、状态机和工具循环；你的管道先用占位 adapter，等 Vespera 交决策表后替换，不重写。

## 7. 依赖与顺序

1. Vespera 先拍 V1、V3、V5。
2. Rorollln 并行做 `TagCodec`、夹具、check 扩展。
3. 你并行做分词器、窗口字段、调度、隐藏、recall、工具运行时骨架。
4. 决策表合入后，实现 schema 相关函数、替换假数据，再进入联调。
5. 本地实机 ST 冒烟通过后，才能把设计稿状态从「设计稿，未实现」改为「可用」。

## 8. 并行开工规则

三个人不必等 Vespera 全部拍完；V1、V3、V5 先拍，其他线同时开工。原则：**不猜字段、不假成功、不重写**。

- **现在只做不依赖字段的部分**：分词器、`TagCodec` / hash、UI 外壳、调度触发（只用 messageid / token 数）、隐藏/取消隐藏（只用 messageid / `is_system`）、注入/清除时机、工具调用传输（工具结果当不透明 JSON）。
- **字段相关逻辑不单独造一层**：它们是分散在各自模块里的函数——读/写 `apercus_memory` / `apercus_state` / profile、从 Entry 取来源 messageid、把 state/profile 渲染成提示词文本、校验搜索工具参数/返回、校验助手编辑 payload、映射提示词输出字段。机制通过参数接收这些函数，测试传 fake。
- **这部分先不做**：schema 相关函数现在不写；用假数据验证机制和 UI。等 Vespera 定稿、进入集成/合并时再实现。
- **不预设这些函数的签名或数据结构**：不按猜测的 `MemoryStore` / `StateStore` 命名；等 V1、V3、V5 定了再设计。
- **假数据只用于开发/测试**：内存 fake，不写真实 `chat_metadata`；生产开关默认关，UI 显示不可用，不返回伪造成功。
- **V1、V3、V5 前不写真实持久化**：需要联调就用 test-only 假数据。
- **替换方式**：Vespera 交字段差异清单后，进入集成/合并时实现这些 schema 相关函数 + 提示词/校验/渲染，机制和 UI 不动；补 contract tests。

Rorollln 的 `TagCodec`、夹具、check 扩展不依赖 schema，可以先做完；你的分词器、窗口字段、调度、隐藏、recall、工具运行时也可以先开工，涉及字段的部分留在转换层里。
