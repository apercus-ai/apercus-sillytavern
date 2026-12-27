# 记忆数据面 — 决策表与字段差异清单

> 数据面 lane（V1–V8）的拍板记录。契约正文以 `memory-retrieval.md`、`long-term-state.md`、`memory-assistant.md` 与 `api/api.md` 为准，本文只做索引：每个编号选了什么、否决了什么、相对旧稿改了哪些字段、会动到哪里。
> 基线 = PR #11（`7171892`）的设计稿，现稿 = 本 PR。助手工具与写协议原属主控范围，因与 V7 同批拍板，一并记在 §2。

## 1. 决策表（V1–V8）

| 编号 | 需要决定 | 最终选择 | 否决的备选与理由 |
|---|---|---|---|
| V1 | `Entry` 字段与 `entities` schema；`apercus_memory` / `Recall` 形态 | `Entry = id / batchId / sources[{messageid,hash,role,hiddenByMemory}] / rev / s / entities[{name,type,aliases?}] / status`；实体 `type` 为 `character\|object\|other`；`apercus_memory` 顶层键、`Recall`、`excluded`、`failures`、`lastCompression` 不变。只有驱动校验或行为的字段才算核心（`status`、`rev`、`hash`、枚举、数值边界），其余都是内容字段 | 保留 `kind / importance / when / t / e / ext`、来源 `npc`、实体 `note`：全部删除。`p` / `l` 与实体索引都能从 `entities` 得到，不单独存 |
| V2 | 摘要请求 / 响应、`SUMMARY_EVENT_SCHEMA`、结构化输出不支持时的降级 | 根是数组，事件为 `messageids / s / entities`，上限见 `memory-retrieval.md` §3.2。支持结构化输出时经 `response_format` 下发；否则 prompt 内嵌同一 schema + 本地校验 + 唯一一次自动重试 | 上游只收对象根时做对象包装：不做，按不支持处理 |
| V3 | `apercus_state` 字段与每个角色实际注入的内容 | 见 §3 的状态部分。要点：`rel` 必填 `{kind, facts}`；`commit` 为 `{id, text, status}`；`why` 一句话承载当前阶段与变化原因；`arc` 只留 `moments`；`ext` 可选、无默认键。身份不由 ST 角色卡决定：长期状态按剧情角色维护，共享人物名册 `characters[] = {id, name, aliases, alwaysInject}`存在 `apercus_memory`；`StateBlock` 以名册 `id` 为键、不再自带 `aliases`，也不设静态人物设定字段。分析每次运行只发 1 个请求，按 `analysisInterval`（默认 20）节奏触发，与压缩解耦，用 `progress = {messageid, hash}` 记进度。在场由名册名字在未隐藏楼层或用户输入中出现判定；勾选「始终注入」的角色每轮挂载 | `rel.kind` 用固定枚举：太死板，改成自由的态度表述。`since`：楼层会隐藏，无从定义。`rule` 与 `arc.stage`：前者不必要，后者与 `why` 重复。`ext` 预置默认键：不要。`maxInjectChars` 与静默截断：不要，只靠 schema 限长。每楼 800 字截断：不要，读完整楼层。每角色一次请求并重发全部楼层：否决，改为一次调用读新增楼层。另发一次名册登记请求：否决，两种 LLM 在各自既有输出里报名册改动。只让摘要 LLM 写名册：否决，两路都可写。压缩后串行跑状态分析：否决，按固定节奏解耦。快照加手动重试：否决，用进度标记。LLM 看 id 并做 id+name 交叉核对：否决，LLM 只按正式名指认。状态块上的静态「他是谁」字段：2026-12-24 考虑后否决 |
| V4 | `PROFILE_SCHEMA` 与画像实际注入的内容 | 一个 settings key `apercus_state_profile` 下放两份：`summaryProfile` 与 `analysisProfile`，各为 `{text, locked, updatedAt}`。前者只进摘要生成，后者只进状态分析，互不回退，都不进剧情与助手请求 | 单份分节画像：摘要和分析的关注点不同，拆开。结构化 `entries`：画像是可编辑的 Markdown，不是条目库。命名为 memory：名不副实。另开第二个 settings key：会越过 `AGENTS.md` 硬边界 9 |
| V5 | 搜索工具的参数、返回、过滤、分页、`too_large` | 只留 `read_summaries`，入参 `entities? / q?（多词数组）/ q_mode?（any｜all）/ messageid_from? / messageid_to?（召回模型看不到楼层号，这两个主要供助手使用）/ order?`，返回 `{id, s, entities}`，不分页；`too_large` 的 `counts` 只给实体计数。搜索模型最终输出 `{"ids":["1-1"]}`，数量不设上限、由模型自定，且必须是本次工具结果里出现过的 id | `read_entities`：实体索引已随摘要请求带回。搜索模型读隐藏原文：太贵，召回只读摘要。返回完整投影：只留选 id 需要的字段。按 `messageids` 输出：楼层会变，摘要 id 才稳定。`ids` 固定上限 3 个：与可调的召回注入预算重复且对不上，去掉（2026-12-21），数量由模型自定 |
| V6 | LLM 如何用搜索工具更高效地过滤 / 搜索 | 首轮固定调用 `read_summaries`；最多 3 轮、累计最多 5 次工具调用；有明确目标时直接按目标筛选，目标不明确或很宽时可取全量；`too_large` 时必须筛选；按实体筛选自动匹配统一叫法与别称；已返回摘要时条数多不构成重搜理由，模型直接读结果挑；放不下就加过滤再调一次；候选只认本次工具结果里出现过的 id；`empty` / 解析失败按不可用收口，不伪造结果 | 先读实体索引再过滤：多一轮，去掉 |
| V7 | 助手编辑 schema：`memory_patch` / `state_patch` / `profile_patch` 的可编辑字段 | `memory_patch` 只改 `s`、`entities`（带 `expected_rev`）；`state_patch` 可改全部内容字段（`why`、`whyFrom`、`rel`、`commit`、`arc.moments`、`ext`），`rev` 与 `commit.id` 的分配归插件；名册（新建 / 加别称 / 合并）经 `memory_patch` 的 `characters` 用法编辑，与改摘要分开调用、不带 `expected_rev`（名册没有修订号）；改正式名与勾「始终注入」只在面板里做；`profile_patch` 按 `scope` 改对应画像的 `text`。其余写工具带 `expected_rev` 或 `expected_updatedAt`。读工具不再附带静态 schema | 只让助手改会注入剧情的字段：助手是高权限编辑入口，全部内容字段都可改。单独的 `state_validate`：`state_patch` 本来就先校验，写错直接报字段级错误 |
| V8 | 扩展字段机制 | 只有 `StateBlock.ext`：最多 12 个键，键名 `^[A-Za-z_][A-Za-z0-9_]{0,31}$`，值为不超过 120 字的字符串，自动分析不读不写。`Entry` 与画像不开放自定义字段 | `ext` 的值用 `{value, since, note}` 对象：过重，收成字符串。给 `ext` 预置默认键：不要，由用户或助手自己加 |

**追加拍板（召回注入，2026-12-22）**：搜索模型报多少个 `ids` 不设上限，由它自己判断；插件按模型给出的顺序取前 3 个事件注入原文，第 4 个起只注入该事件的摘要 `s`，不取原文；摘要也放不下才丢弃。预算（`maxInjectMessages` / `maxInjectTokens`）照常生效，所以长楼时第 3 个事件的原文也可能放不下，同样降级为摘要。理由：一次召回多数时候只需要一个事件，3 个原文事件够用；多余的用摘要带进来，比不带强，也不会把请求撑大。2026-12-23 同步调高默认注入预算：`maxInjectMessages` 8 → 16，`maxInjectTokens` 16000 → 24000，上限（32 / 32000）不变。理由：3 个原文事件约 6–9 楼，加多余事件的摘要与邻楼，8 楼不够；压缩后请求约 4 万，加 2.4 万仍离 Gateway 80,000 惩罚线有余量。默认总预算 63,000 下实际可注入约 2.2 万，想用满 24000 需同时调高 `contextTokenBudget`。

**追加拍板（召回搜索，2026-12-23）**：

- 搜索方式由模型自定，三层并存：按实体（统一叫法或任一别称）、多词关键词、全要。有明确目标时直接按目标筛，目标不明确或很宽时取全量，`too_large` 时必须加过滤再调。最多 3 轮、累计最多 5 次工具调用；工具已返回摘要时条数多不构成重搜理由。
- 查询上下文：首轮消息 = 触发那句 + 它前面 2 条可见剧情楼（共 3 条，隐藏楼不带；派单时快照；放不下从最早一条少带，触发句始终保留）。取代原「只给触发句」「最近可见对话始终不给搜索模型」。理由：触发句常含代词，只给一句时查询本身不完整，筛选器解决不了。参照 LittleWhiteBox 检索开启时的做法（查询取最近 3 条消息）。
- `q` 改为关键词数组（1–8 个，每个 1–8 字；2026-12-24 收紧，原 1–32）并增 `q_mode`（`any` 默认 / `all`）；同义词由模型自己列入，用于在没有向量时补「认字不认意思」这一层。`memory_search` 同步。
- 不在 Entry 上另存关键词层。核对 LittleWhiteBox `v3.4.2` 后：其 `keywords` 是整份总结上的 3–8 个展示用标签，不参与检索；它的检索管线只在开启向量选项时运行（用最近 3 条消息构造查询，做摘要正文与原文片段的词级匹配加向量），不开向量时不检索，把全部事件与弧光整份注入。「摘要时按固定词表多摘一层关键词」没有先例，也没有准确度证据，暂不做。
- `messageid_from` / `messageid_to` 保留：召回模型看不到楼层号、用不上，助手 `memory_search` 要用。
- 否决：`entity_types` 作为筛选项（`other` 是杂物筐，`character` 几乎每条都有）；让正文模型把查询写进标签（要改 §4.1「标签无 payload」，提示词工程风险大）。

**追加拍板（名字、别称与关键词的长度，2026-12-24）**：搜索关键词每个 1–8 字（原 32）；摘要实体的 `aliases` 去掉「最多 4 个」，是不是别称、有几个由摘要模型判断，每个不超过 8 字（原 32）；`name` 保持 32 字不变，搜索 `entities` 入参随 `name` 保持 32 字。`name` 与每个别名只能是一个称呼：提示词写明正式名字只写一个、别称一项一个、限定语直接写进名字；本地校验把含顿号、逗号、斜杠、分号、括号的本名或别名判为不合格，错误码沿用 `entity_name_invalid` / `entity_alias_invalid`，不在下发的 schema 里加 `pattern`。别称的范围写明为别称、昵称、头衔、译名、化名、伪装身份，且须在当前原文里只指这一个角色，「老板」「大哥」这类泛称不算。参照 LittleWhiteBox v3.4.2：关键词提示词要求每个 2–5 字，角色别名是独立对照表、事件参与者「只用正式人名」；但它对这些只有提示词、没有代码检查，也没有阻止多个名字写在一串的规则。理由：一条事件的 `s` 才 200 字，短字段不该十几字；几个叫法写在一串会让按别称精确筛选筛不到。状态块不再带 `aliases`，别称统一归名册：见下一段。

**追加拍板（人物名册与长期状态，2026-12-24）**：长期状态跟随剧情角色，而不是 SillyTavern 角色卡：按头像键的状态、单聊当前角色默认在场、`CHARACTER_RENAMED` 旧→新映射、群聊成员规则、用 ST 显示名判断在场全部撤销。共享人物名册存在 `apercus_memory.characters`，一行一个剧情角色：正式名、别称、插件内部 `id`（随机、不复用，只作状态块键；LLM 看不到 id，只按正式名指认）与用户勾选的「始终注入」。`StateBlock` 不再带 `aliases`，别称只在名册；状态块也不设静态「他是谁」设定字段。状态分析每次运行只发 1 个请求，输入是上次之后新增的楼层、当前名册、当前状态块（不含 `ext`）与分析画像；按 `analysisInterval`（默认 20，范围 1–30）每 N 楼（条消息）在生成结束后派发，不阻塞生成，与压缩何时发生无关；进度用 `progress = {messageid, hash}`，失败不推进。被插件压缩隐藏的楼层仍读，用户自己隐藏的不读。摘要与状态分析两路 LLM 都可在各自既有输出里报名册改动（同一 schema），插件逐条对最新名册应用，不设冲突队列。否决：另发一次名册登记请求；只让摘要 LLM 写名册；压缩后串行跑状态分析；快照＋手动重试；「待裁定」冲突队列；LLM 看 id 并做 id+name 交叉核对；状态块上的静态人物设定字段。本条推翻 V3 早先的两个选择（每次读取全部可见楼层、不维护进度标记）和更早的头像身份。

**追加拍板（补历史与进度失配，2026-12-24）**：状态分析没有进度记录时（刚启用，聊天已有历史）从最早的楼层补起，每次读用户设定的 N 楼（条消息），没分析的楼数比 N 多就连着跑，直到剩不到 N 条，追平后回到固定节奏。进度记的那楼对不上时（被编辑、swipe、删除，或前面删过楼使位置偏移）从该位置本身读起，不再回读全部楼层。否决：只读放得下的最近一段、更早的不补（老聊天早期人物没状态）；进度失配时回读全部楼层（长聊天会超预算，且带着现有状态重读旧楼层，模型可能把状态改回去）。手动触发（`state_analyze`）读没分析过的楼层，同样一次 N 条、连着跑到读完，不一次请求注入大量楼层。

**追加拍板（没东西可记的一段与名册由谁建，2026-12-24）**：某一窗没有任何角色有东西可记是正常结果：不建 block、不递增 rev，名册改动照常应用，`progress` 照推。撤销原「首窗无核心变化按 `invalid_output` 处理」：在增量读取下它不推进进度，会永远重读同一段。「必须给全」改为按角色算：对还没有 block 的角色，第一次写必须给出完整分析字段（`why` 不得为空）。分析侧只给它要记状态的人物报 `new`；没东西可记的人物分析侧不报名册，摘要侧要不要报由摘要模型自己判断，因此名册允许只有条目、没有状态块。

**追加拍板（楼层数法，2026-12-24）**：摘要、召回、状态分析统一按同一种数法，照 LittleWhiteBox v3.4.2（`ef6e898`）总结模块的做法：一楼是 `chat` 数组里的一条消息，开场白算第 1 楼；按数量取楼或判断够不够数一律按位置差算，中间每条都算，不分角色、是否为空、是否隐藏（含被本插件压缩隐藏的）；用户自己隐藏的楼占楼号但状态分析不读其内容。`analysisInterval` 的单位由「条用户消息」改为「楼（条消息）」，默认仍是 20。与它的差别：它一次请求最多读 100 楼，我们一个请求只读 N 楼；它有 `delayFloors`（最近几楼先不总结），我们不引入；压缩仍按 token 触发，不按楼数。它内部其它模块各用各的过滤，没有共用的数楼函数。

**追加拍板（摘要不因名册改动，2026-12-24）**：摘要请求照旧带自己的实体索引（人物、物品、其他都带），跨批次沿用统一叫法；不带人物名册，`object` / `other` 仍参与归一。撤销本日早先写的「摘要已有叫法只来自名册、`object` / `other` 不跨批次归一」。名册只供长期状态与召回搜索使用；长期状态、约定这些不要求与摘要完全同步，摘要 LLM 仍可在输出里顺手报名册改动（可选）。

**追加拍板（名册相关字段与格式，2026-12-24）**：字段名定稿：名册 `apercus_memory.characters[] = {id, name, aliases, alwaysInject}`，进度 `apercus_state.progress = {messageid, hash}`，间隔 `analysisInterval`（单位是楼，默认 20，范围 1–30，照 LittleWhiteBox 的 1–30）。状态分析连续失败 3 次才在面板显示错误。名册改动只留三种操作：`new`（新建）、`alias`（加别称）、`merge`（合并）；去掉 `rename`，改正式名与勾「始终注入」只在面板里手动做。摘要 LLM 报的名册改动是可选的，挂在它所写的那一条事件上，与状态分析输出同一 schema。助手经 `memory_patch` 改名册也用这三种。两个纯内部的名字不是存下来的数据也不是工具参数，按现有代码前缀定：在场结果 `presentCharacters`、注入 key `apercus_state_<id>`。

**追加拍板（进度错位，2026-12-24）**：进度那一楼对不上时，插件不回找、不自动修正，照常从该位置读起，并提示用户；删楼等造成的错位由用户自行处理。用户原话「如果命令删的错位了，弹个提示就行了，用户会自己解决的」；此前「先按内容找回进度楼」的建议不采纳。实现：`planStateAnalysisWindow` 返回 `mismatch`，`run()` 只在真的从对不上的位置重读时返回 `progressMismatch: true`（供接界面时弹提示），面板状态行 `stateAnalysisView` 同步给出提示文案。

**追加拍板（合并时的状态块，2026-12-24）**：用户定「合并用合理方式做」。状态分析报 `merge` 的同一次输出里必须写出幸存角色的分析字段，把被并入角色值得保留的状态写进去（可写成「作为某身份时…」），只报合并不写的按不合格处理、走一次自动重试；写回后删除被并入角色的旧 block，用户手加的 `ext` 键搬给幸存角色（已有键不覆盖）。摘要侧报的 `merge` 只改名册：被并入角色的旧 block 留给下一次状态分析自然并入后删除，幸存角色没有 block 时直接改挂。否决：插件自己拼接两份状态；另设「待并入」队列；合并时直接丢弃旧 block。

**追加拍板（状态分析请求失败改为手动重试，2026-12-26）**：用户定「不能在插件里让用户手动重试吗」。状态分析每个窗口发一次请求：只有模型输出不合格（不是合法 JSON 或校验不过）时自动重发一次；请求本身失败（网络错误、超时、网关非成功响应）不自动重发，也不由下一次自动触发重试——失败停下，自动触发暂停，面板立即显示失败原因，由用户点状态面板的「立即分析」按钮（或助手 `state_analyze`）手动重试，成功一次后恢复自动节奏。撤销原「失败不推进，下一次从同一位置重读、不需要手动重试」与「连续失败 3 次才在面板显示错误」（失败第一次就显示原因；连续失败次数照常累计并写进提示）。

**追加拍板（补齐 `memory_patch` 的 `characters` 用法，2026-12-26）**：用户定「这次补进吧」。`memory_patch` 两种用法分开调用：改摘要 `{id, patch:{s?, entities?}, expected_rev}`；改名册 `{characters:[…]}`（`new` / `alias` / `merge`，与 LLM 报的名册改动同一 schema），名册没有修订号、不带 `expected_rev`，返回应用后的名册（不带内部 `id`）；合并只改名册，被并入角色的状态块按摘要侧报合并的规则留给下一次状态分析。合并时并入的正式名保留为别称，这类别称按正式名上限 1–32 字，LLM 新报的别称仍 1–8 字。入参与返回见 `memory-retrieval.md` §6。

**追加拍板（记忆契约补全，2026-12-26）**：

- 召回搜索与 `/plan` 同一规则：插件（界面与服务端两侧）不设自己的超时，运行时/网络层超时、非成功响应与其他请求失败按 `empty` 收口，不重试；`Recall.status` 删除 `timeout`，`settleSearchTimeout` 与 60 秒固定值删除。
- memory-1 四个估算函数（`countMessageTokens` / `countRequestTokens` / `estimateVisibleStoryTokens` / `estimateNextRequestTokens`）定稿为实现中唯一计数接口（`ui/token/estimator.mjs`），阈值、选批、注入、请求准入、面板都只走它；状态分析不再绕过它直连计数路由。`source` 为 `auto`/`gateway`/`bytes`；`gateway` 经 `POST /memory/count`，`bytes` 为 UTF-8 字节数 ÷ 3.35 向上取整、`rough`、`tokenizer:{id:'bytes-3.35',family:'bytes',encoding:'utf-8',version:'1'}`、`countedBy:'bytes'`；`auto` 先网关后字节估算。当前 Gateway 只提供 `scope:'request'`，所以 `message_text`/`visible_story` 的网关来源返回 `scope_unavailable`，`auto` 退回字节估算。`estimateNextRequestTokens` 接受可选 `fixedTokensAccuracy`（默认 `rough`），`draft` 为空预留 512。**此项的来源选择被同日「实时上下文计数」追加拍板取代，四函数唯一接口与预算边界保留。**
- 后台请求（摘要、召回搜索、状态分析、画像学习）统一使用插件连接当前选用的模型（ST `custom_model`，与 `/plan` 同源）；不新增模型选择配置。
- `/memory/count` 请求体扩为 `{model, messages, tools?, tool_choice?, response_format?}`（含工具角色与 `tool_calls`/`tool_call_id`；内容 ≤1,000,000/条、合计 ≤2,000,000，体上限 4 MiB；`tools` 1–8 项每项 ≤32,768 字符；`tool_choice` 只与 `tools` 同用；`response_format` ≤65,536 字符）；`/memory/chat` 扩为 `{model, messages, task?, response_format?}`（`task` 省略按 `state`；`state`/`summary` 固定 `temperature:0.2`、`max_tokens:2048`，`profile` 固定 `temperature:0.2`、`max_tokens:16384`；`response_format` 仅 `summary` 允许）。
- 摘要请求：`/memory/chat` `task:'summary'`，`system` 为摘要提示词（内嵌 schema 时追加），`user` 为 `{existing_entities, profile_baseline?, messages}` JSON；结构化输出经 `response_format:{type:'json_schema', json_schema:{name:'summary_events', schema:SUMMARY_EVENT_SCHEMA}}`；未探测/支持的连接先带结构化输出，失败或非法输出时本批唯一重试改内嵌 schema，内嵌成功记连接级「结构化输出不可用」；准入用 `countRequestTokens`（`exact` 或带 `bound:'upper'` 的 `approx`）+ 输出预留 2048；请求次数按 §5.10。
- 召回搜索：经 ST `/api/backends/chat-completions/generate`（`chat_completion_source:'custom'`、`custom_url:'https://api.apercus.ai/v1'`、`model`、`messages`、`tools`、`tool_choice`、`temperature:0.2`、`max_tokens:2048`、`stream:false`），直接读原始 JSON 的 `choices[0].message`；`tools` 只含 `read_summaries`（`parameters: READ_SUMMARIES_INPUT_SCHEMA`），首轮 `required` 后 `auto`；非法入参回 `{"error":"invalid_arguments"}`；最多 3 轮、5 次工具调用（`search-budget.mjs` 的 `RECALL_MAX_REQUESTS` 从 5 改回 3）；每轮发送前 `countRequestTokens` 计含工具的最终请求且需 `scope:'request'`、`exact`，输出预留 2048。
- 画像学习（「应用并学习」）：`/memory/chat` `task:'profile'`，`system` 为学习提示词，`user` 为 `{scope, before, after, diff}`；输出纯文本 ≤12000 字；准入用 `countRequestTokens` 完整请求计数（`exact` 或带 `bound:'upper'` 的 `approx`）+ 输出预留 16384 ≤ `requestTokenBudget`；展示 diff，确认后写入并只复核该份 `updatedAt`；失败保留手动版本、不自动重试。

**追加拍板（实时上下文计数，2026-12-26）**：撤销「插件不内置 tokenizer、Gateway 是唯一计数来源」。插件拥有自己的计数能力：静态 vendor 单一可靠 encoding（首版 `o200k_base`），在 Web Worker 中本地计数，复用现有 2000 条组件缓存；不逐键、不逐条消息访问 Gateway，不调用 ST 计数器。`source` 扩为 `auto`/`local`/`gateway`/`bytes`/`actual`，`auto` 本地优先，`bytes` 仅显式诊断回退。本地 encoding 级精确不等于完整 Chat Completions 请求精确；闭源或未核对模型只作预览，不冒充 `exact`。结构变化先本地更新，约 600ms 防抖后才做低频官方预览校准（单在途、最小 3–5 秒、seq/hash 丢弃过期结果、429 退避）。后台摘要、搜索、状态、画像仍在发送前请求 Gateway 完整计数，搜索始终要 `exact`；召回注入上限按确认模型可用的本地 `exact` `message_text` 计数准入，不足不注入，与逐楼 / 可见故事本地计数口径一致，不改变上述后台请求的 Gateway 完整请求计数门槛。Gateway v2.08 在成功且 usage 可信的现有主响应中返回保留命名空间 `apercus`，v2.09 追加流式保留键防绕过与 OpenAI chat 违例压缩拒绝；插件用只读 `fetch` 观察器获取真实 usage；观察器必须先证明是 Apercus 主生成，只读 `apercus`，第三方/其他扩展/召回/dry-run 不克隆不解析。真实 usage 作为锚点，锚点后增量本地估算，校准比例只接受 0.3–3.0。ST 1.19.1 dry-run 可取得预设/世界书组装后的 messages，但缺输入框新消息、工具与全部来源改写，只能做预览校准；最终以真实发送的最终请求和 usage 为准。`requestSeq` 是观察器内部序号，由一次性 fetch 配对绑定到同次 capture，并用于 `lastRequestSnapshot` / `fixedTokensMeta` 的身份匹配，不是 Gateway `apercus` 字段，响应不携带也不要求回传。

**追加拍板（记忆 metadata 写回，2026-12-26）**：所有 `chat_metadata.apercus_memory` / `apercus_state` 写者统一经插件 `POST /memory/metadata`（`api.md` plugin-3.7，ST 用户＋严格同源，不要求网关已授权），写 `apercus_memory` / `apercus_state` 时不再经 ST `saveMetadata` / `saveChat` 或绕过该路由写聊天文件；本入口只约束这两个命名空间的写回，隐藏与标签剥离仍可经 ST 保存消息；原「经 `saveMetadata`，不经 HTTP」描述作废。请求严格字段 `{target:{kind:'single',avatarUrl,chatId}|{kind:'group',chatId},expectedIntegrity,initialize,patch}`，体上限 4 MiB、仅拒绝 `__proto__` 键（任意层级），允许 `ext.constructor` / `ext.prototype` 等普通数据键；`patch` 恰好仅含 `apercus_memory` / `apercus_state` 中至少一个，值为对象，整命名空间替换、不递归 merge。目标只由当前 `req.user.directories` 与严格 canonical 标识符构造：`avatarUrl` 必须以 `.png` 结尾，single 为其去掉末尾 `.png` 后的 `chats/<目录>/<chatId>.jsonl`，group 为 `groupChats/<chatId>.jsonl`，否则 422；不接受请求路径或 user id，拒绝点段、路径分隔符、控制字符、Windows 保留字符 / 设备名 / 尾部点空格、symlink / reparse，真实路径须恰在用户目录。只解析 JSONL 首行 header 原始 Buffer，保留 BOM、原换行风格与后续消息字节；解析与重建依据的完整字节及 `dev/ino/size/mtime/内容指纹` 必须来自同一次读取或同一 fd 快照，不得读取后重新捕获写前指纹；空文件 / 损坏 header / 非对象 `chat_metadata` 映射 500 `metadata_write_failed`，读取期间或写入复核发现目标指纹变化按 409 `metadata_conflict`。integrity：磁盘 `integrity` 非空时与 `expectedIntegrity` 严格相等；磁盘缺失 / 空时仅当 `initialize:true`、`expectedIntegrity` 为非空字符串，且目标 header 中 `apercus_memory` 与 `apercus_state` 均缺失或为空对象（`{}`）时允许显式引导，任一命名空间非空或不是缺失 / 空对象 → 409 `metadata_conflict`，禁止覆盖既有无 slug 命名空间；服务端仍生成并写回新 UUID v4，不把旧内存 slug 写入磁盘；每次成功写入都生成新 UUID 写入 `chat_metadata.integrity` 并返回 `{ok:true,integrity}`，引导成功后磁盘已有新 slug，后续携带旧内存 slug 的并发写 409；不一致 / 不满足引导条件 409 `metadata_conflict`。信任边界：严格同源已认证调用方在 ST 用户边界内受信，服务端不能验证 `expectedIntegrity` 是否来自 ST 内存（内存 provenance），只校验请求字段与磁盘 header，不宣称验证 provenance；写者规则（客户端规则，服务端不验证 provenance）为本聊天尚无本路由返回 slug 时恒发 `initialize:true`（磁盘非空时仍严格比较，不会绕过），已有本路由返回 slug 后发 `initialize:false`；不引入 nonce 或新路由。`expectedIntegrity` 必须与 `patch` 所基于的命名空间快照同时捕获，不得用最新 `integrity` 配旧 `patch`；刷新 token 或重读命名空间必须重算 `patch`，否则按 409 处理。写者发起时同时捕获 `target` 与当前聊天加载 epoch；仅响应 200 且当前 `target` / epoch 仍匹配时，原子更新 ST 内存中本次 `patch` 对应命名空间与 `chat_metadata.integrity`，否则丢弃响应；任何失败不得改内存；409 只重载仍匹配的当前聊天，不自动重试。错误与日志不回显路径、patch、旧 / 新 slug 或其他聊天内容，新 slug 只在成功响应返回。隐藏与 Entry 写回顺序（自动压缩、存量回填、手动重摘同序）：先经 `/memory/metadata` 持久化 `status:'ok'`、`sources[].hiddenByMemory:false` 的 Entry；第一步失败不隐藏。成功后才调用 ST `hideChatMessageRange`（隐藏与标签剥离仍可经 ST 保存消息），隐藏成功后再写 `hiddenByMemory:true`；最后一步失败保留可被可见性扫描修复的 false 状态，不得留下无 Entry 的隐藏楼。服务端按 `req.user.directories.root` 串行；临时文件同目录随机 `O_EXCL`，写完复核目标指纹再原子 rename；任何失败保留原文件并清理临时文件。错误集 422 `invalid_request` / 403 `forbidden` / 404 `chat_not_found` / 409 `metadata_conflict` / 500 `metadata_write_failed`，沿用 401 / 403 host / origin / 429，独立限流 60 次/分/root。画像仍写 `extension_settings.apercus_state_profile`，不入此路由。残留边界：ST 1.19.1 的 `saveMetadata` / `saveChat` 不绑定目标角色 / 群聊、整份内存状态覆盖，不能用于插件写 `apercus_memory` / `apercus_state`；integrity 不能防 `force`、空 slug、关闭检查、ST 自身检查 / 写入竞态或跨标签页，插件只保证自身请求串行、冲突拒绝与失败保留原文件，不宣称绝对 CAS。拒绝备选：继续让面板直接 `saveMetadata`（不绑定目标、并发/切聊天/跨标签页可能写错聊天或整份覆盖，且无目标冲突拒绝）；每次写前由前端读盘比较（仍有读写竞态，且浏览器无法做同目录 `O_EXCL` 原子替换）。

**收口（2026-12-24）**：`long-term-state.md` §9 只是与 LittleWhiteBox 的对照表，各行早已定稿，标题上的「待拍板」是过期标记，已去掉。

## 2. 助手工具与写协议（同批拍板）

- **工具清单（共 13 个，其中 `chat_context`、`docs_search` 为助手自有）**：`memory_search`、`memory_get`、`memory_patch`、`memory_resummarize`；`config_get`、`config_patch`；`state_get`、`state_patch`、`state_analyze`；`profile_get`、`profile_patch`；`chat_context`、`docs_search`。
- **命名**：统一「东西_动作」。东西只有 `memory`、`state`、`profile`、`config`；动作用 `_search`、`_get`、`_patch`。让模型重新干活的单独命名（`memory_resummarize`、`state_analyze`）。
- **找原文**：只用 `memory_search`，与召回搜索是同一套「关键词从摘要里匹配」的检索逻辑，命中的摘要直接带回对应原文楼层（含手动隐藏的来源），不调模型、不占 `requestTokenBudget`。
- **重做摘要**：只按压缩区间（`batchId`）重做，请求形式与首次压缩相同；不提供单条、任意范围或全部重做。
- **重新分析**：请求形式与自动分析相同，写回分析字段与名册改动，不动 `ext`。
- **确认**：走对话里的 IDE 逻辑。用户明确同意后助手才调用写工具；V1 只靠提示词约束，不设插件侧确认框；不设 `dry_run` / `snapshot_token`。
- **撤销**：写操作在内存里留改前改后快照，可撤销；刷新页面后清空。
- **`excluded`**：不是独立功能。用户在面板取消隐藏后，插件记一笔让自动压缩别立刻重新摘要这几楼；手动重做该压缩区间不受它限制。
- **状态分析失败（2026-12-26 改）**：不阻塞生成，也不推进 `progress`；请求失败不自动重发，自动触发随之暂停，面板显示失败原因并由用户点「立即分析」手动重试（助手 `state_analyze` 同），成功一次后恢复自动节奏；只有模型输出不合格自动重发一次。原「下一次从同一楼重读并加上新楼层，不需要手动重试」作废。
- **助手工具不在本轮实现**：依赖网关 Agent/MCP 契约，落地前稳定显示不可用。

## 3. 字段差异清单（基线 → 现稿）

未列出即两稿一致。

### 3.1 新增

- `apercus_memory.characters`：共享人物名册，一行一个剧情角色 `{ id, name, aliases, alwaysInject }`；`id` 随机、不复用，只作状态块键，不给 LLM 看。
- `apercus_state.progress`：`{ messageid, hash }`，最近一次成功分析的楼层。
- `analysisInterval`：`StateConfig` 字段，单位是楼（条消息），默认 20，范围 1–30。
- `StateBlock.ext` 约束：最多 12 个属性，键名正则见 §1 V8。
- `STATE_ANALYZE_SCHEMA`：由状态块派生，去 `rev` 与 `ext`，`commit[].id` 可选。
- `PROFILE_SCHEMA` 容器与两份子画像（见 3.3）。
- `SUMMARY_EVENT_SCHEMA` 显式 JSON：根数组且至少 1 项；事件必含 `messageids / s / entities`；`messageids` 至少 1 个、不重复、非负整数；`s` 1–200 字；`entities` 每事件最多 8 个，`name` 1–32 字且只能是一个称呼，`aliases` 不设数量上限、不重复、每项一个称呼、每个 1–8 字。
- `READ_SUMMARIES_INPUT_SCHEMA` 与 `RECALL_SELECTION_SCHEMA`（`ids` 不设数量上限、不重复、匹配 `^[0-9]+-[0-9]+$`）。
- `memory_search` 的分页（`cursor`、`limit` 默认 20 上限 50）、`next`、`sources[].text`、`truncated`。
- `recallReserveTokens` 动态预留：`ready` 时取当前可完整注入的计划量，其余状态为 0。

### 3.2 删除

- `Entry`：`kind`、`importance`、`when`、`t`、`e`、`p`、`l`、`ext`；来源的 `npc`；实体的 `note`。
- `StateBlock`：`rule` 及 `rule[]{id,text,since}`；`arc.stage`；`rel.since`、`rel.note`；`commit[].by / since / due`；`aliases`（别称统一归名册）。
- `StateConfig`：`maxRule`、`maxInjectChars`。
- 身份与在场：按头像键的 `blocks` / `previous` / `recentDiffs` / `history`；`CHARACTER_RENAMED` 旧→新映射；单聊当前角色默认在场；群聊成员在场规则；把 ST 显示名当在场来源。
- `apercus_state.pending` 及按角色手动重试的语义（改为 `progress` 进度标记）。
- 旧配置字段：`cursors`、`scheduler`、`everyNReplies`、`analysisWindow`、`presenceWindowTokens`。
- 画像的 `guidance`、`entries`、`shallowCount` 及单份顶层结构。
- 工具：`memory_list`、`memory_delete`、`memory_restore`、`memory_rebuild_all`、`read_entities`、`read_hidden_floors`、`state_validate`、`profile_resume_auto`、`profile_reset`、`plugin_config`。
- 写协议：`dry_run`、`snapshot_token`、确认级别矩阵、插件侧 diff 确认框。
- 状态分析「每条消息最多 800 字」截断。

### 3.3 改名 / 改形状 / 改默认值

| 位置 | 旧 | 新 |
|---|---|---|
| `Entry.entities[].type` | `person\|place\|item\|other` | `character\|object\|other` |
| 有效 Entry 的来源匹配 | `messageid / hash / role / npc` | `messageid / hash / role` |
| `StateBlock.rel` | 可为 `null`；`{kind(≤20), since, note?(≤40)}` | 必填 `{kind(1–80), facts(1–160)}` |
| `StateBlock.commit[]` | `{id, by, text, status, since, due?}` | `{id, text(≤60), status}` |
| `StateBlock.arc` | `{stage(必填,≤15), moments?}` | `{moments?(≤5×60)}` |
| `StateBlock.ext` 的值 | `{value(≤120), since?, note?}` | 字符串，≤120 |
| `StateBlock.whyFrom[]` | 从 1 起 | 从 0 起的 `messageid`，最多 2 个 |
| `apercus_state.recentDiffs[]` / `history[]` 的角色键 | `npc` | 名册角色 `id` |
| 状态工具的角色标识 | `avatar` | 名册角色名（正式名或别称） |
| `apercus_state_profile` | `{schema, text, guidance, entries(≤40), locked, shallowCount(0–3), updatedAt}` | `{schema, summaryProfile:{text,locked,updatedAt}, analysisProfile:{text,locked,updatedAt}}`，`text` ≤12000 |
| 画像注入 | 单份 `text` 进摘要、状态与助手请求 | `summaryProfile` 只进摘要生成，`analysisProfile` 只进状态分析 |
| `read_summaries` 入参 | `people / places / tags / kind / min_importance / role / q / messageid_from / messageid_to / order` | `entities / q（多词数组）/ q_mode / messageid_from / messageid_to / order` |
| `read_summaries` 返回项 | 含 `messageids / rev / sources / kind / importance / when / t / e / p / l / ext` | `{id, s, entities}` |
| `too_large.counts` | `{entities, tags, kinds}` | `{entities:[{name,type,count}]}` |
| 搜索最终输出 | `{"messageids":[…]}` | `{"ids":[…]}` |
| `memory_patch` 可编辑字段 | `s`、`kind / importance / when`、`t / e`、`entities`、`ext` | `s`、`entities` |
| `memory_resummarize` | 单事件 / 区间 / 批量 `dry_run` | 按 `batchId` 重做压缩区间，无快照 |
| `summary_config_get` / `summary_config_patch` | 两个工具 | `config_get` / `config_patch`，`scope: summary\|state` |
| `state_get` | 返回 schema、block 与渲染文本 | 入参 `name?`，返回正式名与别称、block 与渲染文本，不带 schema |
| `state_analyze` 写回范围 | 只改核心字段 | 写回分析字段与名册改动，不动 `ext` |
| `profile_get` / `profile_patch` | 单对象 / 条目级 | `scope: summary\|analysis` |

### 3.4 数字默认值与上限

| 项 | 旧 | 新 |
|---|---|---|
| `contextTokenBudget` | 70,000 | 63,000 |
| `requestTokenBudget` | 65,536 | 70,000 |
| `compressionTargetTokens` | 45,000 | 40,000 |
| `maxInjectTokens` | 3,000 | 24,000（2026-12-23 由 16,000 调高） |
| 压缩触发额度（预算 × 0.95） | 66,500 | 59,850 |
| 距 Gateway 80,000 惩罚线余量 | 约 13,500 | 约 20,150 |
| `maxInjectMessages` | 8 | 16（2026-12-23 调高） |
| `compressionTriggerRatio` / `maxCommit` | 0.95 / 12 | 不变 |
| `analysisInterval` | 无 | 20 楼（范围 1–30） |

## 4. 影响说明

**设计稿**：`memory-retrieval.md`、`long-term-state.md`、`memory-assistant.md`、`api/api.md` 与 `api/api-changelog.md`（v0.45）。

**随实现批同步的实现与测试**（分支 `feat/memory-data-plane`；契约批只含文档）：

- 新增 schema 模块与测试：`ui/memory/entry-schema.mjs`、`search-schema.mjs`、`state-schema.mjs`；`test/entry-schema.test.js`、`search-schema.test.js`、`state-schema.test.js`。
- 新增名册与状态分析模块与测试（2026-12-24）：`ui/memory/roster.mjs`（名册校验与 `new / alias / merge` 三种改动）、`ui/memory/state-analysis.mjs`（按楼取段、一次请求、输出校验、写回计算、补历史连跑、写回前核对）；`test/roster.test.js`、`test/state-analysis.test.js`。`ui/memory/state-input.mjs`（每楼 800 字截断）与 `test/state-input.test.js` 已删除。
- 长期状态接入界面（2026-12-24，只做不依赖网关的部分）：`ui/memory/state-store.mjs`（`chat_metadata` 里名册与 `apercus_state` 的读写，写回前过核对）、`ui/memory/state-floors.mjs`（从聊天数组生成楼层视图）、`ui/state-panel.js`（记忆面板里的状态行、人物名册、分析设置）；`ui/index.js` 只加挂载点与事件登记。测试 `test/state-store.test.js`、`test/state-floors.test.js`、`test/state-panel.test.js`（假界面在 `test/helpers/dom-stub.js`）。拿不到精确计数（`count_unavailable`）不再计入连续失败。
- 记忆后台请求的服务端路由与界面钩子（2026-12-24，契约 v0.43；2026-12-26 按上游 v0.5 的 `/plan` 规则改为不设超时、不自动重试、不产生 504，代码随实现批改）：`server/core.js` 新增 `POST /memory/count`（预检计数，只数不发）与 `POST /memory/chat`（后台模型请求转发），数据面 401 的 key 刷新流程从 `/plan` 处理器提成 `callDataPlane`，三条路由共用；`ui/memory/request-hooks.mjs` 用同一个请求体先数后发。测试 `test/server-memory.test.js`、`test/request-hooks.test.js`，`test/ui.index.integration.test.js` 加两条；本地 mock 网关加了 `/v1/chat/completions/count`，形状按网关已落地契约（v2.05–v2.07）回应。2026-12-26 按网关契约原文对齐这两条路由，并加穿到底的联调测试 `test/memory-count-flow.test.js`。
- 摘要配置面板（2026-12-26）：记忆面板里的「摘要设置」接通，写入当前聊天的 `chat_metadata.apercus_memory.config`；存取与校验在 `ui/memory/state-store.mjs`（`validateSummaryConfig` / `readSummaryConfig` / `writeSummaryConfig`），默认提示词与表单文案在 `ui/memory/panel-logic.mjs`，界面在 `ui/state-panel.js`。测试并入 `test/state-store.test.js`、`test/memory-panel-logic.test.js`、`test/state-panel.test.js`、`test/ui.index.integration.test.js`。
- 已改用新契约：`recall-resolve.mjs`（输出 `ids`）、`recall.mjs`（结果先过 `validateRecall`）、`presence.mjs`（按名册名字判在场）、`visibility.mjs`、`source-identity.mjs`、`state-guard.mjs`、`injection-lifecycle.mjs`（状态块按名册 id 挂载）、`reload.mjs`、`panel-logic.mjs`（名册视图与草稿校验、状态配置、分析状态提示）、`injection.mjs`、`ui/token/budget.mjs`。
- 对应测试夹具已换成新字段：`recall*`、`presence`、`visibility`、`source-identity`、`state-*`、`reload`、`runtime-integration`、`token-budget`、`compression-runner`、`memory-panel-logic`。

**待接入**（主控集成步骤，机制与面板不动，只把占位换成真字段；本段写的是实现批 `feat/memory-data-plane` 上的进展，契约批不含这些代码）：

- 摘要：请求里带 `SUMMARY_EVENT_SCHEMA`，输出过 `validateSummaryEvents`，写回的 Entry 过 `validateEntry`。
- 搜索：`read_summaries` 入参过 `validateReadSummariesInput`，`too_large` 信封按新 `counts`。
- 状态：界面侧已接好不依赖网关的部分——面板里查看、改名、加别称、勾「始终注入」并保存进当前聊天的 `chat_metadata.apercus_memory.characters`；分析开关与间隔保存进 `apercus_state.config`；生成结束后按间隔触发。实现批上 2026-12-24 接上了服务端两条路由与界面钩子：`POST /memory/count` 先数、`POST /memory/chat` 再发，两次用的是同一个请求体。运行器放行网关数出的完整请求计数（`scope:'request'` 且 `accuracy` 为 `exact` 或 `approx`，`memory-retrieval.md` §5.5；2026-12-26 拍板放行估算：数字原样使用、不乘系数，面板标「按估算计数」）。网关的预检计数端点已进网关契约（`POST /v1/chat/completions/count`，v2.05 新增、v2.06 / v2.07 修订）；2026-12-26 插件侧按契约原文对齐（`tokenizer` 四键、原因码归类、`object` 与 `bound` 校验），并有一条穿到底的联调测试 `test/memory-count-flow.test.js`（运行器 → 钩子 → 插件路由 → mock 网关 → 写回；隔离 stub，不是验收）。请求预算按设计稿读摘要配置里的 `requestTokenBudget`（`memory-retrieval.md` §2.3，存在当前聊天的 `chat_metadata.apercus_memory.config`），没有或数值不合法时不数也不发；摘要设置自 2026-12-26 起可在记忆面板里填写保存，所以实现批上插件侧这条链路已通，真机联调待用户在本地 SillyTavern 上做。仍待接入：状态分析用哪个模型（现在暂取 B3 模型选择写入的 `custom_model`，待用户定）、`state_analyze`。
- 画像：两份画像的存取，摘要请求只带 `summaryProfile`，「应用并学习」。

**提示词需要同步的点**（摘要提示词、状态分析提示词、搜索工具描述由主控修改）：

- 摘要输出字段只剩 `messageids / s / entities`，外加可选的 `roster`（名册改动，挂在事件上）；实体类型换成 `character / object / other`，不再输出 `note`。
- 状态分析输出 `why / whyFrom / rel{kind,facts} / commit[{text,status}] / arc{moments}` 与名册改动，不再有 `rule`、`stage`、`since`、`note`、`by`、`due`、`aliases`；`whyFrom` 用 0 起的 `messageid`。
- 搜索工具描述按 `read_summaries` 新入参改，最终只输出 `{"ids":[…]}`。
- 画像基线只带对应那一份。

**不做旧格式迁移**：记忆模块尚未发布，旧格式只存在于开发实例的测试聊天里；实体类型旧值不提供映射。

## 5. 尚未拍板的小项

- `memory_search` 带回原文的字数上限没有定数；`chat_context` 的 `max_chars` 默认值同样没写。
- 摘要批次最终准入是否同样放行 `approx`（§5.5 现仍要 `exact` 或带 `bound:'upper'`），做摘要合并时再问。
