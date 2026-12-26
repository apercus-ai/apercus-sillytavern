# 长期状态与画像 — 框架设计

**状态：V1 设计稿已收口；实现批已写入代码并通过 `node:test` 隔离测试，尚未在真实 SillyTavern/网关验收。** 本文保留长期状态与用户画像的框架、数据与协议；契约批准、C1 冻结与实机验收前不得用于生产。
**待拍板：** 本文已无待拍板小节；已收口的 V1 状态字段、配置与画像 schema 不得再按旧稿实现。
**范围：** 角色长期字段、在场判定、动态注入、分析调度、手动编辑与画像学习。摘要与召回见 `memory-retrieval.md`，助手见 `memory-assistant.md`。

## 1. 目标

为名册中的剧情角色维护关系、长期约定、人物弧光和一句话变化原因（带起因楼层）；只注入当前场景相关的角色状态。摘要画像与分析画像分别记录用户希望模型怎么写摘要、怎么分析长期状态：前者只进摘要生成，后者只进状态分析。

长期状态与摘要是两条独立维护系统：摘要不维护长期字段，长期状态也不读取摘要。状态分析按固定节奏每 N 条消息（楼）触发一次（N 可配置；楼层数法见 `memory-retrieval.md` §2.1），与压缩解耦、不阻塞生成；在场角色在用户发送消息时由纯脚本扫描并即时挂载，swipe / continue / regenerate 在生成开始前补扫。分析进度以已分析楼层的 `messageid` + 内容 hash 记录，失败不推进。

## 2. 状态数据模型（V1）

### 2.1 存储

```text
chat_metadata.apercus_memory.characters = [ { id, name, aliases, alwaysInject } ]   // 共享人物名册，见 §3.1

chat_metadata.apercus_state = {
  schema: 1,
  epoch: number,              // 异步结果护栏；切聊/加载与分析输入来源失配时 +1
  blocks: { "<id>": StateBlock },
  recentDiffs: [ { at, id, changes: [ { path, before, after } ] } ],
  previous: { "<id>": StateBlock } | null,
  history: [ { at, id, kind, from, to } ],
  config: StateConfig,
  progress: { messageid, hash } | null
}
```

- 名册是唯一的人物身份来源：`characters[]` 一行一个剧情角色，含正式名、别称、插件内部 `id` 与「始终注入」勾选；`id` 是随机字符串、永不复用，只作该角色状态块的键。LLM 看不到 `id`，名册对它们只显示正式名与别称，它们也只用正式名指认角色（正式名在名册内唯一）。
- `epoch` 在聊天切换/加载与分析输入来源失配时递增，在途分析结果按旧 epoch 丢弃。单聊/群聊重生成、toolcall 占位清理与用户删除不维护分析进度；只影响本次分析输入的来源核对。
- `recentDiffs` 最多 3 条，只存手动「应用」时的状态字段改前/改后值。
- `history` 最多 20 条，只记状态变化元数据：`kind` 是写入来源（`apply` / `assistant` / `analyze`），`from` / `to` 是写前 / 写后的 `rev`；纯「保存」不写这两类记录。
- `previous` 只保留打开本次编辑时的一版快照，用于“重置本次修改”与 diff。
- `progress` 记录最近一次成功分析的最后一楼：`messageid` 与该楼内容 hash。失败时不推进。再次运行（用户手动重试）从它后面读；它对不上时（该楼被编辑、swipe 或删除，或它前面删过楼使位置偏移）从该位置本身读起，多读几楼，不回读全部楼层；不需要快照。

### 2.2 核心字段

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["rev", "why", "whyFrom", "rel", "commit", "arc"],
  "properties": {
    "rev": {"type": "integer", "minimum": 1, "readOnly": true},
    "why": {"type": "string", "minLength": 1, "maxLength": 80},
    "whyFrom": {"type": "array", "maxItems": 2, "items": {"type": "integer", "minimum": 0}},
    "rel": {
      "type": "object",
      "additionalProperties": false,
      "required": ["kind", "facts"],
      "properties": {
        "kind": {"type": "string", "minLength": 1, "maxLength": 80},
        "facts": {"type": "string", "minLength": 1, "maxLength": 160}
      }
    },
    "commit": {
      "type": "array",
      "maxItems": 12,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "text", "status"],
        "properties": {
          "id": {"type": "string", "pattern": "^A[0-9]+$"},
          "text": {"type": "string", "maxLength": 60},
          "status": {"enum": ["open", "done", "broken"]}
        }
      }
    },
    "arc": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "moments": {
          "type": "array",
          "maxItems": 5,
          "items": {"type": "string", "maxLength": 60}
        }
      }
    },
    "ext": {
      "type": "object",
      "maxProperties": 12,
      "propertyNames": {"pattern": "^[A-Za-z_][A-Za-z0-9_]{0,31}$"},
      "additionalProperties": {"type": "string", "maxLength": 120}
    }
  }
}
```

| 字段 | 白话含义 | 剧情注入 | 助手可写 | 维护者 |
|---|---|---|---|---|
| `rev` | 这份角色状态的修订号 | 否 | 否 | 插件 |
| `why` | 当前阶段与最近变化原因 | 是 | 是 | 模型 / 用户 / 助手 |
| `whyFrom` | 引起这次变化的来源楼层，最多 2 个 | 否 | 是 | 模型 / 用户 / 助手 |
| `rel` | 当前关系态度，以及相关持续事实/稳定特征 | 是 | 是 | 模型 / 用户 / 助手 |
| `commit.text/status` | 长期约定内容与状态 | 是 | 是 | 模型 / 用户 / 助手 |
| `commit.id` | 约定条目的稳定标识 | 否 | 否 | 插件 |
| `arc.moments` | 人物长期关键转折 | 是 | 是 | 模型 / 用户 / 助手 |
| `ext` | 用户/助手自行添加的长期注入字段；默认不存在 | 是 | 是 | 用户 / 助手 |

- `why` 一句话同时记录当前阶段与最近变化原因，不记录第二份剧情摘要。
- `rel` 必填，不使用 `null`；陌生、初次相遇、敌对都是明确关系。`kind` 是当前关系态度的自由短句；`facts` 记录与当前关系有关的持续事实或稳定人物特征，必须具体、能影响后续互动，不写临时情绪、当前剧情或空泛总结。
- `commit` 只记长期约定、承诺或交易；短期事项留在摘要，不进入长期状态。条目只含 `id/text/status`，`status` 为 `open/done/broken`。
- `whyFrom` 是引起这次核心变化的来源楼层，最多 2 个，使用 0 起 `messageid`；只用于面板按楼层反查摘要事件，不参与注入过滤，分析请求也不读摘要。
- `arc.moments` 是把人物推到当前阶段的长期关键时刻，按时间先后排列，每条一句话，写“发生了什么 → 改变了什么”；当前阶段由 `why` 承载，不再单设 `stage`。
- 无核心变化时保留旧 block、旧 why 和旧 rev，不写回。
- `rev` 由插件写回时递增。分析输出使用独立的 `STATE_ANALYZE_SCHEMA`：以 §2.2 为基础去掉 `rev` 与 `ext`，并把 `commit` 条目的 `id` 改为可选；坐标仍为 0 起 `messageid`，校验后直接写回。名册改动不在 `STATE_ANALYZE_SCHEMA` 内，单独校验（§4）。`commit` 的 `id` 是插件管理的稳定标识：模型必须沿用 baseline 中仍存在条目的 id；新增条目省略 `id`，由插件写回前分配，模型不得自行编号。传入未知 id、重复 id 或删除后复用旧 id 都整次拒绝。
- 助手是高权限编辑入口：可按 schema 修改 `why`、`whyFrom`、`rel`、`commit` 条目、`arc.moments` 与 `ext`；`commit.id` 由插件分配，助手沿用现有 id 或新增条目时省略 id，不能修改 `rev`、`commit.id`、`sources/messageid/hash/role/status`。人物名册（正式名、别称、始终注入）不在状态块里，经 `memory_patch` 编辑。`ext` 默认不存在，不预置任何键值，只由用户或助手主动添加；键名使用英文标识符，值最多 120 字；自动分析不读取、不创建、不覆盖 `ext`。
- 不在状态块上另设静态「他是谁」设定字段（2026-12-24 已考虑并否决）；人物身份信息只来自名册的正式名与别称。

### 2.3 配置（`STATE_CONFIG_SCHEMA`）

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["rev", "enabled", "maxCommit"],
  "properties": {
    "rev": {"type": "integer", "minimum": 1, "readOnly": true},
    "enabled": {"type": "boolean", "default": true},
    "maxCommit": {"type": "integer", "minimum": 0, "maximum": 12, "default": 12},
    "analysisInterval": {"type": "integer", "minimum": 1, "maximum": 30, "default": 20}
  }
}
```

| 配置 | 默认值 | 白话含义 |
|---|---:|---|
| `enabled` | `true` | 是否启用长期状态分析与注入 |
| `maxCommit` | `12` | 每个角色最多保留多少条长期约定/承诺 |
| `analysisInterval` | `20` | 每多少楼（条消息）触发一次状态分析（1–30） |

`maxCommit` 不得超过核心 schema 的 12，是写入硬上限：分析输出 schema 的 `maxItems` 取配置值，分析写回超过时按最早整条丢弃，助手 `state_patch` 超过则整次拒绝；注入也按该值。状态模块不读取摘要配置，也不使用分析窗口或在场 token 窗口配置；分析节奏只由 `analysisInterval` 决定。

`rev` 初始为 1，由插件在每次写回配置时递增；设置面板与助手 `config_patch`（`scope:state`）共用这一条写入路径，写入必须带 `expected_rev`，`rev` 本身不可改。

## 3. 在场判定与动态注入

### 3.1 在场

在场角色由纯脚本按名册名字判定，不调用模型，不使用 token 窗口。扫描当前聊天中全部未隐藏楼层（楼层里的说话人行也算楼层的一部分）与用户本轮输入，角色的正式名或任别称出现即视为在场；角色头像与 ST 显示名不参与判定。未在场的角色不挂状态块；名册中勾选「始终注入」的角色每轮都挂（相当于世界书里的蓝色常量条目），未勾选的角色按自动在场判定（绿灯）。`extra[Symbol.for('ignore')]` 是 `Symbol.for('ignore')` 运行时标记，JSON 持久化会丢失，不得作为持久化可见性字段。

名字匹配先归一化再做精确匹配：NFKC、去掉零宽字符、去首尾空白、转小写（做法借自 LittleWhiteBox v3.4.2）；拉丁字母按词边界，CJK 按连续子串。命中后去重，不做模糊拼写或模型推断。别称存在名册里，由两种 LLM 在输出中补充，用户与助手也可编辑。

在场刷新时机：用户消息发送时（`MESSAGE_SENT`）先对当前未隐藏的全部楼层做一次完整在场判定，包含刚发送的用户消息，再同步挂载；`swipe` / `continue` / `regenerate` 在 `GENERATION_STARTED` 后、请求拼装前补扫；`CHAT_LOADED` / `CHAT_CHANGED` 先清空等待下一次扫描。扫描只做字符串匹配，不调用模型、不发网络请求。增量索引或按消息 hash 缓存只能作为加速，结果必须与全量扫描一致；隐藏/取消隐藏、编辑、swipe、删除、切聊天都必须使缓存失效，发送前按当前可见集合复核。

ST 1.17.0 事件约束：正常发送顺序为 `GENERATION_STARTED` → `MESSAGE_SENT` → 请求拼装 → `CHAT_COMPLETION_PROMPT_READY` → fetch。`MESSAGE_SENT` 在用户消息已写入 `chat[]`、请求尚未拼装时触发，正常发送必须在这里完成同步扫描与 `setExtensionPrompt`；`GENERATION_STARTED` 在新用户消息写入前触发，不能在该事件读取本轮新消息，只用于 swipe/continue/regenerate 的补扫重建；`CHAT_COMPLETION_PROMPT_READY` 已完成请求拼装，不能再用 `setExtensionPrompt` 影响本轮。群聊每个成员请求会重复 `GENERATION_STARTED`，`MESSAGE_SENT` 不是每成员一次；状态块在成员请求间持续存在，必须在每个成员请求前按当前在场集合清理/重建。`continue` 在输入框非空时也可能触发 `MESSAGE_SENT`；`regenerate` 在 `GENERATION_STARTED` 时旧尾楼尚未删除。

刷新结果是当前会话内存中的 `presentCharacters`（每轮的在场结果，内部名，不持久化），只用于本轮注入，不写入 `chat_metadata`。挂载前先清除旧的 `apercus_state_*` 注入，再为 `presentCharacters` 与勾选「始终注入」的角色设置状态块；用户新消息提到新角色时在同一轮补挂。

`quiet` / `impersonate` / dry run 不挂状态块；正常生成前若发现残留，先清除再按当前 `presentCharacters` 与「始终注入」勾选重建。

### 3.2 注入

每个挂载角色一条扩展注入，key 为 `apercus_state_<id>`（名册内部 id），位置 `IN_CHAT`、role `system`、depth 4，排在 recall 块之后；注入只按刷新后的 `presentCharacters` 与「始终注入」勾选挂载或清除，不在 filter 内重新扫描。角色离开场景时清除对应注入，重新出现时自动恢复。`CHAT_CHANGED` / 重载会清空 ST 的 `extension_prompts`（`clearChat`），状态块与 recall 注入需在下一次请求拼装前重设。

渲染顺序：

1. `变化原因：{why}`
2. 关系
3. 长期约定
4. 人物弧光（长期关键转折）
5. `ext`

过滤规则：

- 在场角色的状态块按 schema 完整注入，不按来源楼层过滤；面板仍显示全部来源。
- 状态块不设额外的字符截断；每个字段的长度和数组上限由 schema 保证。模型必须在 schema 内简短表达，插件不静默省略 `ext`、`moments` 或 `commit`，也不注入半条约定。
- 状态块是背景长期状态，当前可见剧情优先；若两者冲突，以当前剧情为准，注入内容不得让模型忽略最新剧情。
- 状态块内容必须对用户完全可见可改，不得注入未展示内容。

## 4. 分析流程

- 每次分析是一次 LLM 调用：一次请求读一遍新增楼层，沿途登记新角色与新别称；不再按角色逐个请求，也不重复发送全部可见楼层。
- 触发方式：固定节奏，每 N 楼（条消息）分析一次（N 为 `analysisInterval`，默认 20，范围 1–30），在该轮生成结束后派发，不阻塞生成，与压缩何时发生无关。每次分析读接下来的 N 楼；没分析的楼数比 N 多时（启用前已有的历史）连着跑，一次 N 楼，直到剩不到 N 楼，同一时间只有一次分析在跑。任一次失败就停下，自动触发随之暂停（下一次生成结束不再自动尝试），等用户手动重试。也可手动触发：状态面板的「立即分析」按钮与助手 `state_analyze` 走同一套运行器，读没分析过的楼层，同样一次 N 楼、连着跑到读完，不一次请求注入大量楼层；成功一次即恢复自动节奏。状态分析失败不影响压缩，两条流程互不写对方的数据。
- 输入：上次分析之后新增的楼层（按时间从旧到新）+ 当前名册 + 当前状态块（不含 `ext`）+ 分析画像。不读取摘要。
- 模型：状态分析与其他记忆后台请求同样使用插件连接当前选用的模型（ST `custom_model`，与 `/plan` 同源）；拿不到模型 id 时不派发。
- 楼层按「是否已分析」而不是「是否可见」选取：被插件自身压缩隐藏的楼层仍在聊天中，状态分析照常读取，因此两次分析之间发生压缩不会丢内容；用户自己隐藏的楼层不读。楼层数法见 `memory-retrieval.md` §2.1：开场白算第 1 楼，隐藏楼与空楼占楼号并计入 N，「没分析的楼数」按位置差算。没有进度记录时（刚启用）从聊天最早的楼层读起，之前没分析过的楼层从头补；补完之前状态块只反映已分析到的部分。进度那楼对得上就从它后面读，对不上（被编辑、swipe、删除，或前面删过楼使位置偏移）从该位置本身读起，不回读全部楼层。
- 进度标记：插件在 `apercus_state.progress` 记录最近一次成功分析的楼层（`messageid` + 该楼内容 hash）。失败时不推进，再次运行（用户手动重试）从同一位置重读；不需要快照。进度对不上时照常从该位置读起，并提示用户「上次分析到的楼层和记录对不上」；删楼造成的错位由用户自行处理，插件不回找、不自动修正。
- 状态分析读取完整楼层，并带 `messageid`，不按单楼截断。状态分析请求总量（状态块、名册、分析画像、本次读取的楼层、系统提示与输出预留）不得超过记忆模块公共设置 `requestTokenBudget`；超出时按不可用处理，不临时裁楼、不拆批。该值是用户在插件中配置的请求预算，不是模型真实窗口，也不要求 Gateway 或 ST 新增字段。`requestTokenBudget` 缺失或非法时按不可用处理。请求计数按 `memory-retrieval.md` §5.5 准入，计数不可用或请求失败时不派发、不写回；请求体超过后端上限（计数路由回 422）按不可用处理，提示把分析间隔调小。
- 重发与失败：每个窗口发一次请求；只有模型输出不合格（不是合法 JSON 或校验不过）时自动重发一次，重发的输出仍不合格按失败停下。请求本身失败（网络错误、运行时或网络层超时、网关非成功响应等）不自动重发；不推进 `progress`、不写回，自动触发暂停。失败在面板立即显示原因（不再等连续失败 3 次），由用户点「立即分析」重试（助手 `state_analyze` 同），成功一次后恢复自动节奏；连续失败次数照常累计并写进提示。
- 分析画像 `analysisProfile.text` 作为独立偏好基线下发，不与剧情消息混合，不作为剧情事实；为空时省略，不带摘要画像。这一窗没有任何角色有东西可记是正常结果：不建 block、不递增 rev，名册改动照常应用，`progress` 照推。「必须给全」按角色算：对还没有 block 的角色，第一次写必须给出完整分析字段（`why` 不得为空），以空 baseline 为输入（base rev=0），写回前若仍无 block 才创建 rev=1 的初始 block；给不出完整字段按 `invalid_output` 处理。某个角色的 block 若在分析期间被用户手动创建，丢弃该角色这次的输出。新角色在分析途中按名册改动登记，同一请求里即可使用。
- 输出：名册改动 + 涉及角色的分析字段，覆盖式更新；`ext` 不被自动分析覆盖。`arc.moments` 由模型带着旧节点一起输出，超过 5 条时插件保留最近的 5 条。写回前把每个角色校验后的输出与旧 block（去掉 `rev` 与 `ext`）做结构化深比较；完全相等才按无变化处理，否则写回并 `rev` +1。
- 名册改动（「名册改动」）：两种 LLM 输出共用同一 schema，是操作数组 `{op:'new', name, aliases?}` / `{op:'alias', name, alias}` / `{op:'merge', from, into}`，其中 `name` / `from` / `into` 都是正式名。不设 `rename`：改正式名、勾「始终注入」只在面板里手动做。助手经 `memory_patch` 改名册也用这三种。插件逐条按最新名册应用，一次一条，因此顺序无关：已存在的名字不再新建；目标已被合并掉的改动重定向到幸存角色；同一改动第二次应用无效果。不设「待裁定」队列，冲突的陈述由后一条明确陈述覆盖。
- 合并时的状态块：状态分析在报 `merge` 的同一次输出里必须写出幸存角色的分析字段，把被并入角色值得保留的状态写进去（可写成「作为某身份时…」）；只报合并不写幸存角色的，输出不合格，自动重发一次（见上）。写回后删除被并入角色的旧 block，旧 block 里用户手加的 `ext` 键搬给幸存角色，幸存角色已有的键不覆盖。摘要侧报的 `merge` 只改名册、不写状态：被并入角色的旧 block 留给下一次状态分析（请求里标明它是幸存角色的旧身份），LLM 写幸存角色时自然并入，写回后删除；幸存角色此时没有 block 的，旧 block 直接改挂到幸存角色名下。
- 名册维护规则（写进提示词）：已在名册中的名字不再新建；分析侧只给它要记状态的人物报 `new`，没东西可记的人物不报名册（摘要侧要不要报由摘要模型自己判断，见 `memory-retrieval.md`）；正文已表明某名字是既有角色的另一种叫法时，记为别名而不新建；正文尚未表明时（如伪装身份的陌生人）先新建，揭示后再合并；后续发现两条是同一人时必须报合并。
- 别称规则：每个角色别称数量不限，每个 1–8 字，且只能是一个称呼（含顿号、逗号、斜杠、分号或括号的无效）；「老板」「大哥」这类任何人都能叫的泛称不算。合并时被并入角色的正式名作为别称保留，这类从正式名并入的别称按正式名的 1–32 字上限，不受 8 字限制。
- 校验：LLM 写出的角色名必须已在名册中（正式名或别称）或显式标为新角色，否则输出非法，自动重发一次（见上）。
- 成功后有核心变化写回新 block、递增 rev、生成 `why` 与 `whyFrom`；无变化不写 block、不递增 rev。两种结果都推进 `progress`。名册改动写回名册本身。分析输入来源失配导致结果丢弃时，不改写旧 block 的 `whyFrom`，也不推进 `progress`。
- 分析开始时按角色记录 base rev（还没有 block 的角色为 0）与发起时的 `epoch`；写回前在锁内复核 rev、epoch 未变且输入楼层仍在原坐标匹配，任一变化就丢弃本次结果、不覆盖。这同时覆盖删除、插入、swipe/continue 改写与用户编辑；「用户正在编辑」指面板存在未保存修改，编辑期间不自动写回。
- 状态分析失败不写回、不阻塞生成，也不推进 `progress`；不自动重发，自动触发暂停，面板显示失败原因并等用户点「立即分析」重试，重试从同一位置重读。压缩失败仍走 `apercus_memory.failures` 的独立重试，两条流程互不触发。

## 5. 校验与手动编辑

### 5.1 校验

所有写入复用同一 validator：字段类型、长度、数组上限、id 模式、`whyFrom` 坐标、`rev` 与 `ext` 结构。名册写入另校验：`id` 唯一且不复用、正式名唯一、别称符合 §4 的规则。助手写入额外检查 `expected_rev`，冲突时整次拒绝。

### 5.2 三个按钮

| 操作 | 行为 | 界面提示 |
|---|---|---|
| 保存 | 写回 block、递增 rev、更新注入；不写 recentDiffs/history，不调用 AI | “仅保存，不记录变更，也不触发画像学习。” |
| 应用 | 与 previous 比较，写回 block、递增 rev、更新注入；diff 写 recentDiffs/history；无 diff 不记录、不调用模型 | “保存并记录本次变更，不触发画像学习。” |
| 重置本次修改 | 恢复 previous、递增 rev、更新注入；不写记录、不触发画像分析 | “恢复到打开编辑前的版本，不清空长期状态。” |

手动编辑是基线能力，不依赖助手。自动更新不得静默覆盖用户修改。画像学习不在状态面板的“应用”里触发，只在画像编辑器的“应用并学习”里单独触发。

状态面板显示人物名册：每行是正式名、别称与「始终注入」勾选。用户可以直接改正式名、增删别称、勾选或取消始终注入；未勾选的角色按自动在场（绿灯）注入，勾选后每轮都注入（蓝灯，类似世界书常量条目）。

状态面板有「立即分析」按钮：立即读没分析过的楼层（每次 N 楼一个请求、连着跑到读完，与自动分析同一套请求与写回），不要求分析开关处于打开状态；分析失败后自动触发暂停，靠它手动重试，成功一次后恢复自动节奏。

## 6. 摘要画像与分析画像

两份独立的可编辑 Markdown，各自记录一条请求通道的偏好，不共用一份 `text`，也不叫 memory：

| 画像 | 记录什么 | 只注入到 |
|---|---|---|
| 摘要画像 `summaryProfile` | 摘要怎么写：详略、保留哪类事实、人物名与别称的写法 | 摘要生成请求 |
| 分析画像 `analysisProfile` | 长期状态怎么分析：关系/约定/弧光的取舍、名册与 `why` 的写法 | 状态分析请求 |

两份互不合并、互不回退：摘要画像为空时摘要请求不带画像，不拿分析画像顶替，反之同理。

### 6.1 存储（`PROFILE_SCHEMA`，V1）

两份画像放在同一个 settings key 下，不另开第二个 key：

```text
extension_settings.apercus_state_profile = {
  schema: 1,
  summaryProfile:  { text: string, locked: boolean, updatedAt: number },
  analysisProfile: { text: string, locked: boolean, updatedAt: number }
}
```

每份画像用同一个子 schema：

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["text", "locked", "updatedAt"],
  "properties": {
    "text": {"type": "string", "maxLength": 12000},
    "locked": {"type": "boolean"},
    "updatedAt": {"type": "integer", "minimum": 0}
  }
}
```

容器 `PROFILE_SCHEMA`（下文的 `PROFILE` 指上面这份子 schema）：

```text
{
  type: object,
  additionalProperties: false,
  required: [schema, summaryProfile, analysisProfile],
  properties: { schema: {const: 1}, summaryProfile: PROFILE, analysisProfile: PROFILE }
}
```

- `text` 是可编辑 Markdown，由用户决定要不要分节；不开放任意文件路径，也不维护第二套 entries/guidance。
- 两份都跨聊天共享，由 ST `/api/settings/save` 写入当前用户 `settings.json`；插件不直接写 localStorage/sessionStorage。
- `updatedAt = max(Date.now(), 旧值 + 1)`，两份各自维护，同一毫秒连续写入也不同。
- `locked` 按画像独立，只停止后台自动修改；用户手动编辑和显式“应用并学习”仍然可用。

### 6.2 学习流程

“应用并学习”在摘要画像、分析画像的编辑器里各有一个，只处理自己这一份，由用户在手动修改后点击，触发一次画像学习：

- 输入：该画像的旧 `text`、新 `text`、字段级 diff；不带整段剧情，也不带另一份画像。
- 目标：看用户改了什么，推断用户对这条通道的偏好、习惯和之前总结不到位的地方，整理成该画像新的 `text`。
- 输出：该画像新的 `text`，不改 `schema/locked/updatedAt`，也不碰另一份画像。
- 展示 diff，用户确认后才写入；取消则保留用户手动保存的版本。
- 写入时只复核这一份的 `updatedAt`，冲突则重新预览。
- 不从剧情聊天后台自动提取画像；助手也不会主动记录，只有用户要求时才帮用户改或写。
- 请求：经插件 `POST /memory/chat`（`api.md` plugin-3.5，`task:'profile'`）发送两条消息：`system` 为画像学习提示词，`user` 为 JSON 文本 `{scope, before, after, diff:[{path, kind, before, after}]}`；`scope` 为 `summary` 或 `analysis`，`before` / `after` 分别是该画像的旧 `text` 与用户手动保存的新 `text`，`diff` 只列这一份画像 `text` 的字段级差异。不带整段剧情，不带另一份画像。
- 准入：`requestTokenBudget` 有效，且按 `memory-retrieval.md` §5.5 用 `countRequestTokens` 取得最终请求的完整请求计数（`scope:'request'`，`accuracy:'exact'`，或来源明确给出保守上界的 `approx`），输入计数加输出预留 16384 ≤ `requestTokenBudget` 才发送。不满足、请求失败或输出不合格时不写入，保留用户手动保存的版本，面板提示原因，由用户重试「应用并学习」；不自动重试。
- 输出：去除首尾空白的纯文本（不加代码围栏），作为该画像新的 `text`；超过 12000 字或为空按不合格处理。

### 6.3 锁定与编辑

- 用户始终可以手动改两份 `text`。
- 助手可按用户要求修改任一份 `text`，带 `scope` 与 `expected_updatedAt`，确认后写入。
- 某份 `locked:true` 时只停止这一份的后台自动修改；手动编辑和显式“应用并学习”仍可进行。
- 画像只保存上述字段，不写 key、登录凭据或上游错误正文。

### 6.4 使用边界

- `summaryProfile` 只进摘要生成和它自己的画像学习；`analysisProfile` 只进状态分析和它自己的画像学习。都不进剧情聊天请求，也不进助手请求。
- 摘要生成只把 `summaryProfile` 当偏好基线，状态分析只把 `analysisProfile` 当偏好基线，都不当剧情事实。
- 为空时省略，不静默补默认内容。

## 7. 助手工具契约

| 工具 | 类型 | 说明 |
|---|---|---|
| `state_get` | 读 | 入参 `name?`（角色正式名或别称），省略返回全部角色。每个角色返回正式名与别称、block 与渲染后的注入文本；可编辑字段以 `state_patch` 的入参 schema 为准 |
| `state_patch` | 写 | 入参 `name`、`patch`、`expected_rev`；按 schema 改 `why`、`whyFrom`、`rel`、`commit` 条目、`arc.moments` 与 ext。校验不过直接返回字段级错误，不写入 |
| `state_analyze` | 写 | 无入参；立即分析没分析过的楼层，每次 N 楼一个请求、连着跑到读完，请求形式与自动分析相同（同一 system prompt、schema、名册、分析画像与新增楼层）；写回分析字段与名册改动，不动 `ext` |
| `profile_get` | 读 | 入参 `scope: summary|analysis`，返回对应画像的 `text/locked/updatedAt`；可改字段以 `profile_patch` 的入参 schema 为准 |
| `profile_patch` | 写 | 入参 `scope`、`text`、`expected_updatedAt`；按用户要求改对应画像的 `text`，确认后写入 |

名册编辑走 `memory_patch` 的 `characters` 用法（见 `memory-retrieval.md` §6）。

## 8. 失败与边界

- 状态分析失败不写回、不阻塞生成，也不推进 `progress`；失败不自动重发，面板显示原因，由用户手动重试。自动更新不得覆盖用户正在编辑的内容。
- 画像学习失败不影响状态主流程；保留用户手动保存的版本，面板提示原因，用户可以重试“应用并学习”；不自动重试。
- 状态块每轮按在场过滤注入，内容对用户可见可改。
- 助手不读凭据、不写浏览器 storage、不触碰非本插件数据；所有写入可见、可撤销。
- Gateway MCP 与用途授权以 Gateway 仓库 `docs/api/api.md` 为准，本仓库不单方面新增。

## 9. 参考对照：LittleWhiteBox

§2 里的弧光和起因楼层参考了 LittleWhiteBox 仓库 HEAD `3.4.2`（2026-12-14 核对；本机安装版本未核对）的大总结与角色记忆文件（`modules/story-summary`）。长期状态保持精简，只记关系、长期约定、弧光与变化原因；字段名、上限和取舍以本稿 V1 为准。

| 方向 | LittleWhiteBox 的做法 | 本文对应 |
|---|---|---|
| 弧光 | 大总结存当前阶段（15 字内）、进度（0–100）和关键时刻列表；角色记忆文件写“阶段 + 节点（发生了什么 → 改变了什么）” | `why` 承载当前阶段，`arc.moments` 承载长期节点（§2.2）；进度没有客观口径，不采用 |
| 起因 | 关系记“最近一次改变它的事件”；事件带不超过两个直接起因 | `why` + `whyFrom`（§2.2） |
| 硬事实与当前处境 | 自动维护角色现在的身份、位置、伤势、持有物、持续限制，以及“现在的处境与想要什么” | 不采用：这类现状不由长期状态自动维护 |
