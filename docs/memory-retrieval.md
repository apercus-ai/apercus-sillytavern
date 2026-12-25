# 记忆检索 — 框架设计

**状态：设计稿，未实现。** 本文只定义记忆检索的框架、数据与协议，不含实现代码。
**待拍板：** 具体的数据结构、字段与工具定义（标题带「待拍板」的小节）尚未定稿，最终决策与设计由同伴负责，拍板前不得据此实现。
**范围：** 事件摘要、token 压缩、删楼回滚、固定标签召回、搜索工具与原文注入。长期状态与画像见 `long-term-state.md`，助手见 `memory-assistant.md`。

## 1. 目标

把旧剧情压成**事件粒度**的结构化摘要并隐藏原文；当前输入需要的更早剧情不在上下文里时，正文模型输出固定标签，插件并发启动搜索模型，通过真实工具调用读摘要、按需读隐藏原文，命中后在后续用户请求中注入原文。

摘要不作为常驻上下文进入酒馆请求；只在召回命中但原文放不下时，允许降级注入该事件的 `s`。检索只使用插件连接（网关），不做向量化，不在本地做语义排序。

## 2. 数据模型

### 2.1 剧情楼与可见性

```text
剧情楼   = 未隐藏（!is_system）且运行时未被 extra[Symbol.for('ignore')] 标记
非剧情楼 = 系统提示、工具调用结果、用户自己隐藏的楼
可检索   = 被有效 Entry 覆盖、且当前由插件隐藏
有效 Entry = status:ok，且所有来源 hiddenByMemory:true、当前 is_system、messageid/hash/role/npc 均匹配
```

- `messageid` 就是 ST 的 `mesid` / `chat[]` 下标，从 0 起；删除后楼层会重排。
- 隐藏通过 `hideChatMessageRange` 设置 `is_system`，不 splice、不改楼层号；消息对象移动时 `is_system` 随之保留。
- 插件只隐藏成功摘要覆盖的楼；用户手动点回可见的楼不参与检索。
- 原生取消隐藏不发事件，不能依赖即时通知。每次压缩前、召回注入前、打开摘要面板时扫描有效 Entry：发现 `hiddenByMemory:true` 但当前可见的来源，即将该事件标 `stale`，并解开该事件其余仍由插件隐藏的来源；同时核对 `status:'ok'` 的 `messageid/hash/role/npc`，位置失配的按 §3.5 第一条重定位。ST 的中部插入（`/sys at`、`/sendas at`、复制消息）与 `/delname` 不发 `MESSAGE_DELETED`，不能只等删楼事件。
- 面板「取消隐藏」走同一条扫描/失效规则；这些楼重新进入可见剧情与重摘流程。
- `extra[Symbol.for('ignore')]` 是 ST 1.17.0 的 `IGNORE_SYMBOL` 运行时标记，JSON 持久化会丢失，不得作为持久化可见性字段；分词器本身不过滤它，过滤发生在 prompt 组装阶段。
- 每个来源记录 `hiddenByMemory`，用于区分插件自动隐藏与用户自己隐藏；每个批次的隐藏区间由该批 Entry 来源的最小/最大 messageid 确定。
- 单聊消息没有 `original_avatar` 时 `sources.npc` 留空；群聊写 `original_avatar`。写回、核对与 `read_hidden_floors` 使用同一规则。
- `CHARACTER_RENAMED` 时把当前聊天 Entry 的 `sources[].npc` 从旧头像迁到新头像，并递增 `apercus_memory.epoch`；其它聊天打开时按 `original_avatar` 归一旧键（待拍板）。单聊 `npc` 为空，不受影响。

### 2.2 存储（待拍板）

```text
chat_metadata.apercus_memory = {
  schema: 1,
  epoch: number,              // 异步结果护栏：聊天切换/加载与删楼回滚时 +1
  nextBatchId: number,        // 下一个可用批次号，初始 1，单调递增、不复用
  entries: [ Entry ],
  excluded: [ { messageid, hash, batchId, at } ],
  failures: [ { id, at, kind, messageids, hashes } ],
  recall: Recall | null,
  lastCompression: {
    batchId,
    fromMessageid,
    toMessageid,
    endBoundaryHash
  } | null,
  config: SummaryConfig
}

Entry {
  id: string,                 // "<batchId>-<序号>"
  batchId: number,
  sources: [{
    messageid: number,
    hash: string,              // 正文 sha-256（UTF-8 字节）前 16 位；计算前先删除全部 <!--apercus-recall--> 标签
    role: 'user' | 'assistant',
    npc?: string,
    hiddenByMemory: boolean
  }],
  rev: number,
  s: string,                  // 一句话事件摘要
  kind: Kind,                 // 事件类型，五选一（与 failures[].kind 不是同一字段）
  importance: Importance,     // 重要性，三选一
  when: string,               // 剧情内时间标签
  t: string[],                // 关键词
  e: string[],                // 事件要素
  entities: [{
    name: string,              // 统一叫法
    type: 'person' | 'place' | 'item' | 'other',
    aliases?: string[],        // 别名、昵称、头衔、译名
    note?: string              // 一句话说明，只写原文出现过的
  }],
  p: string[],                // 人物，由 entities 中 type:person 的 name 投影
  l: string[],                // 地点，由 entities 中 type:place 的 name 投影
  ext?: Record<string, string | string[] | number | boolean>,
  status: 'ok' | 'stale' | 'orphan'
}

Kind = 'state_change' | 'promise' | 'reveal' | 'habit' | 'experience'
Importance = 'core' | 'major' | 'normal'

Recall {
  status: 'searching' | 'ready' | 'empty' | 'timeout',
  requestId: string,          // 本次派单实例；结果落地必须与当前 recall 相同
  epoch: number,              // 派单时的 chat epoch
  matches: [{ id, sources: [{ messageid, hash }] }],
  consumed: boolean
}
```

- `searching`：派单后到搜索结束，跨轮保留、不重复派单。结果落地时只接受当前 recall、`status:'searching'` 且 `requestId` / `epoch` 与派单时一致的结果；不一致或已进入终态只丢弃该结果，不触碰当前 recall。60 秒超时计时只在 `searching` 时生效，超时后到达的结果一律丢弃。一致时有命中 → `ready`，无命中 → `empty`，超时 → `timeout`。`ready` 在下一次实际新增用户消息且已进入请求拼装的生成中注入，注入后置 `consumed:true`；是否新增用户消息按 `GENERATION_STARTED` 与 `MESSAGE_SENT` 共同判定，不把 `normal` 字符串当作充分条件。`swipe` / `continue` / `regenerate` 不消费 `ready`，但不得继承上一轮遗留的召回注入块。`empty` / `timeout` 说明后置 `consumed:true`。`consumed:true` 的记录保留到下一次派单或请求结束，供面板显示；新标签可替换 `consumed:true` 的旧 recall。聊天切换/加载或删楼回滚时，所有未消费的 recall（`searching` / `ready` / `empty` / `timeout`）一律转 `empty` 并置 `consumed:true`，旧 `requestId` 的结果一律丢弃。

- 一个事件可以覆盖多个楼层；`sources` 是事件的实际来源集合。
- `excluded` 是手动删除摘要后的墓碑，记录来源与 `batchId`，防止自动或手动回填立即重摘；编辑/swipe 后来源 hash 变化时删除对应墓碑（不是忽略）；`memory_rebuild_all` 与存量回填必须跳过 `excluded` 精确匹配的来源。
- 本文所有 `hash` 字段（来源、`excluded`、`failures`、`lastCompression`）统一按删除全部 `<!--apercus-recall-->` 标签及末尾未闭合尾段后的正文（UTF-8 字节）计算；剥离召回标签不改变 hash，不触发重定位、`stale` 或回滚。
- `failures` 最多 10 条，`kind` 为 `request_failed` / `invalid_output`，不存上游原始错误正文；`hashes` 与 `messageids` 一一对应，用于重试前核对楼层未变。
- 每个批次的区间与其末端 `messageid/hash` 由该批 Entry 来源推导；`lastCompression` 缓存来源区间在剧情中最靠后的一批，供删楼事件快速核对（不按 `batchId` 数值取“最近”）。
- 删楼提示只走 UI，不额外持久化；存储中不保存被删正文。
- `entities` 是每条事件各自写出的实体；`p` / `l` 不是模型输出的独立字段，写入时由它投影得到，读取与过滤仍用 `p` / `l`。
- 实体索引不单独存储，读取时由有效 Entry 的 `entities` 折叠：同名合并，别名归到统一叫法下，记类型、别名、首次与末次 `messageid`、出现的事件数；`type` 与 `note` 取最近一次出现的。Entry 被回滚、删除或标 `stale/orphan` 后索引随之变化，不需要单独回滚。

### 2.3 摘要配置（`SUMMARY_CONFIG_SCHEMA`）

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["schema", "rev", "enabled", "prompt", "contextTokenBudget", "requestTokenBudget", "compressionTriggerRatio", "compressionTargetTokens", "maxInjectMessages", "maxInjectTokens"],
  "properties": {
    "schema": {"const": 1},
    "rev": {"type": "integer", "minimum": 1, "readOnly": true},
    "enabled": {"type": "boolean", "default": false},
    "prompt": {"type": "string", "minLength": 1, "maxLength": 12000},
    "contextTokenBudget": {"type": "integer", "minimum": 1024, "maximum": 262144, "default": 70000},
    "requestTokenBudget": {"type": "integer", "minimum": 1024, "maximum": 262144, "default": 65536},
    "compressionTriggerRatio": {"type": "number", "exclusiveMinimum": 0, "maximum": 1, "default": 0.95},
    "compressionTargetTokens": {"type": "integer", "minimum": 1024, "maximum": 262144, "default": 45000},
    "maxInjectMessages": {"type": "integer", "minimum": 1, "maximum": 32, "default": 8},
    "maxInjectTokens": {"type": "integer", "minimum": 1, "maximum": 32000, "default": 3000}
  }
}
```

默认 `enabled = false`、`contextTokenBudget = 70000`、`requestTokenBudget = 65536`、`compressionTriggerRatio = 0.95`、`compressionTargetTokens = 45000`、`maxInjectMessages = 8`、`maxInjectTokens = 3000`。默认总输入预算 70,000 在 66,500 token 触发压缩；触发额度包含预设、世界书、系统提示等固定注入、可见 chat history 与召回预留。`compressionTargetTokens` 是压缩后的总输入目标，默认 45,000；包含固定注入、保留的可见 chat history、召回预留与草稿余量，只压缩 history，固定注入不变。history 目标为 `max(0, compressionTargetTokens - fixedTokens - maxInjectTokens - draftTokens)`。每楼约 3,000 token 时，固定注入 30k 约保留 4 楼，固定注入 20k 约保留 7 楼，但楼数只是近似结果，不是固定设置。与 Gateway 当前 80,000 token 的 2× 输入惩罚线相比，默认触发额度 66,500 留出约 13,500 token 余量；配置面板提醒该阈值，但是否踩线仍取决于实际固定注入。`compressionTargetTokens` 由用户设置，实际保留按整楼与 512 单位四舍五入收口。`contextTokenBudget` 是用户配置的正文请求输入预算，不等于 `requestTokenBudget`，也不是模型真实窗口；它包含固定注入、可见 history 与召回预留，首次启用时可带默认值。召回临时注入按 §4.5 的独立上限处理。`requestTokenBudget` 是摘要、搜索、工具与状态分析等后台模型请求的单次总上限，默认 65,536，用户可在插件设置中修改；它不等于剧情预算，也不是模型真实窗口，不读取或修改 ST 的上下文设置。摘要每批同样使用该上限，系统提示、画像、实体索引、剧情输入、工具定义与输出预留都计入其中，不另设批次预算。默认 65,536 已包含输出预留，使单次后台请求总量低于 Gateway 当前 80,000 token 的 2× 输入惩罚线；装不下时拆批，不默认用 2× 计费换少分批。用户可自行调高，但达到 80,000 输入可能触发 2×，达到 150,000 输入会触发 50×。`requestTokenBudget` 缺失或非法时按不可用处理，不伪造上限；最终准入须满足 §5.5 的计数准确度要求，请求计数不可用时按 §5.5 暂停，请求失败按 §6 暂停规则处理。`rev` 初始为 1，由插件在每次写回配置时递增；`rev` 为只读，patch 不得携带。

## 3. 摘要与压缩

### 3.1 触发与选批

每条实际写入聊天的回复（`MESSAGE_RECEIVED` / `CHARACTER_MESSAGE_RENDERED`）后，以及删楼回滚与解隐完成后，先扫描有效 Entry 的可见性（见 §2.1），再估算当前可见剧情楼 token；`quiet`、`impersonate` 与 dry run 不写入剧情回复，不触发压缩。插件从上一轮最终请求快照取得固定注入 `fixedTokens`：Chat Completions 使用 `CHAT_COMPLETION_PROMPT_READY`，Text Completion 使用 `GENERATE_AFTER_COMBINE_PROMPTS`；`fixedTokens = 请求输入总数 - 可见 history token - 临时召回 token`，包含预设、世界书、系统提示、工具、其他扩展注入与消息封装。下一轮预计输入为 `fixedTokens + 当前可见 history + maxInjectTokens + draftTokens`；`draftTokens` 取输入框当前草稿的计数，草稿为空时固定预留 512 token。达到 `contextTokenBudget × compressionTriggerRatio` 才启动压缩，低于阈值不调用模型。压缩时从最新剧情楼往旧累加，每加入一栋就将 `fixedTokens + 累计保留 history + maxInjectTokens + draftTokens` 按 512 为单位四舍五入：四舍五入后不高于 `compressionTargetTokens` 就继续尝试更旧楼，高于目标时刚加入的这栋就是压缩边界，压它及更旧的合格楼，已经留好的更新楼不动。`compressionTargetTokens` 默认 45,000，是总输入目标；等价的 history 目标为 `max(0, compressionTargetTokens - fixedTokens - maxInjectTokens - draftTokens)`。至少保留最新 1 楼，不为达标拆楼或反向隐藏更新楼层；固定注入、召回与草稿本身已超过目标时提示无法仅靠压缩 history 达标。`fixedTokens + maxInjectTokens + draftTokens >= contextTokenBudget × compressionTriggerRatio` 时提示“固定注入、召回与草稿已占满触发预算”，继续压缩 history 也无法降低固定注入；配置面板在 `contextTokenBudget` 附近提醒 Gateway 当前 80,000 token 输入触发 2× 计费。

- 触发判断、保留边界、选批、批次收口与暂停全部由脚本完成；AI 只接收脚本选定的楼层并生成结构化摘要，不决定压缩比例或保留范围。所谓“全部楼层”是本轮选中的合格楼层，仍须按单次 `requestTokenBudget` 上限分批，不能无预算一次全塞。
- 以完整剧情楼为最小单位，把系统提示、画像与输出预留先计入 `requestTokenBudget`，加入下一栋会超预算时收口；每批楼数不固定。输出预留固定按 2048 token 计，计入 `requestTokenBudget`，不按 schema 动态估算，也不另设配置项。固定开销已超预算时提示配置错误，不调用模型。
- 一轮最多处理 5 批；未到上限时连续处理，直到压缩后总输入达到 `compressionTargetTokens` 目标、只剩最新 1 楼或没有更多合格楼层。到上限仍未达目标就暂停，等下一次触发继续，面板显示剩余进度。
- 最新 1 楼始终保留；已压缩事件重摘成功后仍隐藏。
- 自动批次按 `messageid` 升序从最旧合格楼开始，跨过已覆盖与 `excluded`，不要求连续；每批按该顺序取楼直到预算收口，最新 1 楼不进入自动批次。`stale` 事件按来源最小 messageid 升序优先，其次才是未覆盖楼；仅当本次扫描确认其全部来源仍在记录坐标且 hash/role/npc 匹配时才进入自动重摘，坐标失配的 stale 只能等用户确认重绑或手动重摘。单栋未覆盖楼超过「`requestTokenBudget` 扣除固定开销后的额度」时跳过该楼、不阻塞后续选批，面板提示调整预算，不得每轮收出空批。
- `stale` 事件按完整事件重摘：每个符合上条坐标条件的 stale 事件单独成批，走单事件重摘语义（保留 `id/batchId`、`rev` +1），优先于未覆盖楼，不与其他楼合并；最新 1 楼保护不阻止已压缩事件恢复。单个 stale 事件自身超过本批可用额度时跳过该事件、不阻塞其他选批，面板提示调整预算或手动重摘。

### 3.2 摘要协议（待拍板）

输入元数据：

```text
{"messageid":43,"role":"user","text":"..."}
{"messageid":44,"role":"assistant","npc":"Seraphina.png","text":"..."}
{"messageid":45,"role":"assistant","npc":"Seraphina.png","text":"..."}
```

输出事件（顶层必须是 JSON 数组，只有一个事件时也用数组）：

```json
[
  {
    "messageids": [43, 44, 45],
    "s": "一句话事件摘要",
    "kind": "reveal",
    "importance": "major",
    "when": "搬入新家的第二晚",
    "t": ["关键词"],
    "e": ["事件要素"],
    "entities": [
      {"name": "Seraphina", "type": "person", "aliases": ["塞拉菲娜"], "note": "铁匠铺老板"}
    ]
  }
]
```

规则：

- 按事件切分，不机械逐楼摘要；一个事件可跨楼。
- 所有输入 `messageid` 必须且只能出现在一个事件里，不重不漏。
- 顶层是 JSON 数组，元素是事件对象；不允许多层嵌套。
- 上游支持 `response_format: json_schema` 时，把事件与实体的 schema 一并下发；不支持或拒绝数组根时在 prompt 内嵌同一份 schema，靠本地校验与一次重试兜底。
- 事件的输出 schema（`SUMMARY_EVENT_SCHEMA`）由插件内置，按本节字段与上限以及 §2.2 的 `entities` 定义生成；根是事件数组。支持结构化输出时通过 `response_format` 下发，否则由插件内嵌到请求的系统提示，不取自用户可改的 `prompt`；上游 `response_format` 只接受对象根或拒绝数组根时，按不支持结构化输出处理，改走 prompt 内嵌同一 schema + 本地校验，不做对象包装；数组根被拒占用本批唯一一次自动重试（fallback 请求即重试），再失败写 `failures`、不追加。能力探测结果按连接缓存。
- `s` 不超过 200 字；`t` 最多 8 项、每项 32 字；`e` 最多 4 项、每项 80 字；`entities` 每事件最多 8 个，`name` 不超过 32 字，`aliases` 最多 4 个、每个不超过 32 字，`note` 不超过 40 字。
- `kind` 五选一：`state_change` 状态变化、`promise` 约定承诺、`reveal` 信息揭示、`habit` 偏好习惯、`experience` 具体经历；归不进前四类的记 `experience`。
- `importance` 三选一：`core` 核心、`major` 重要、`normal` 一般。
- `when` 不超过 40 字：优先用原文日期或明确的事件定位，不写“今天、昨天”这类相对时间，不编造日期或间隔。
- 只记录实际出现的内容，不推断、不补背景。
- 请求带上当前实体索引的名称与别名，按最近出现排序并计入 `requestTokenBudget`；索引放不进本批预算时只带最近出现的部分，被省略的实体本批不参与归一；已有实体沿用统一叫法，确实新出现的才新建。
- 承诺/约定作为已发生事件可以记，但不单独维护长期字段；长期状态由 `long-term-state.md` 负责。
- 每次生成把当前画像 `text` 作为独立偏好基线发给摘要 LLM，不与剧情消息混合，不作为剧情事实。
- 摘要、检索、状态与画像请求只走插件连接（网关）与固定上游；插件未连接或网关未放行时按不可用处理，不改用酒馆当前选中的其它接口。

### 3.3 写回与隐藏

- 写回前按本批请求快照逐来源核对消息对象仍在原 `messageid`；任何来源变化，整个事件丢弃，不写半成品、不隐藏。这份快照只用于防止生成期间的错位写回，不用于删楼检测。写回时的来源变化只丢弃该事件，不写 `failures`、不暂停，这些楼留在待摘要集合等下一次选批；删楼导致的来源变化按 §3.5 处理，不走本条。
- 写回补齐 `sources`、`id`、`batchId`、`status:'ok'`，并由 `entities` 投影 `p` / `l`。新建 Entry 的 `rev` 为 1；`id` 不变的既有 Entry（面板编辑、`memory_patch`、单事件重摘）在旧值上 +1。`memory_patch` 只改可编辑字段并 `rev` +1，不改变 `status`；重摘写回才重置 `status:'ok'`。区间重摘与整段重建分配新 `batchId`、产生新 `id`，其事件一律按新建 Entry，`rev` 为 1；不复用旧 `id`，旧 recall 命中按 §3.5 / §4.5 清除。
- 单事件重摘保留原 `id/batchId`；区间重摘与整段重建分配时取当前 `nextBatchId`，随后 +1，作为新 `batchId`，可按新事件重建 id，并清空引用旧 id 的 recall 命中；`nextBatchId` 初始为 1；仅当字段缺失时，加载旧数据取所有已分配值（含 `excluded` 与 `lastCompression`）的最大值 +1，且不低于已存值；不因回滚或删除回退、不复用。`batchId` 只用于 id 前缀、唯一性与墓碑归属，回滚范围按来源区间在剧情中的位置判定，不按 `batchId` 数值排序。
- 区间重摘以连续 `source messageid` 范围为界：任何来源落入该区间的旧 Entry 整体替换；替换前解开旧 Entry 的全部隐藏来源，新事件隐藏成功后只隐藏新来源，未被覆盖的来源回到可见；区间内 `excluded` 来源跳过。新事件全部生成、校验、隐藏成功后一次性替换旧集，任一步失败保留旧集并回报。`memory_rebuild_all` 只重建 `status:'ok'` 的 Entry，`stale` / `orphan` 不参与。旧 recall 命中被清除后，仍有命中保持 `ready`（未消费），无命中转 `empty` 并置 `consumed:true`；已消费的记录不再注入。
- 成功后只隐藏被事件覆盖的楼；连续来源区间合并后调用 `hideChatMessageRange`，不跨过未摘要系统楼或空洞。调用后逐来源读回 `chat[id].is_system`：只把读回为 true 的来源 `hiddenByMemory` 置为 true，未成功或读回失败的来源保持 false。隐藏未全部成功的 Entry 仍视为已覆盖、不参与选批（避免失败楼被重新摘要成第二个 Entry），显示「重试隐藏」；重试只补隐藏仍为 false 的来源，全部成功后才更新 `lastCompression` 并成为有效 Entry。扫描时对 `status:'ok'`、hash/role/npc 匹配、`is_system:true` 但 `hiddenByMemory:false` 的来源补标，覆盖崩溃/重载后的中间态；只把 `hiddenByMemory:true` 且当前可见的来源按 §2.1 标 stale，不会误伤待重试的来源。
- 全部来源隐藏成功后才更新 `lastCompression`；隐藏失败显示「重试隐藏」，不重复调用摘要模型。

### 3.4 失败与重试

- 请求失败、输出非法或来源变化都不写半成品、不隐藏。
- 请求/校验失败自动重试一次，重试按当前内容重新快照同一批楼；第二次失败写 `failures`（含来源 hash）、暂停自动摘要，UI 显示批次、messageid 范围、原因类别与「重试」。暂停条件是 `failures` 非空：单条重试成功只删除该条，全部清空才恢复自动摘要；`failures` 满 10 条淘汰最旧不解除暂停。只有自动压缩批次写 `failures`；stale 重摘、手动回填与助手重摘失败只回报错误，不写 `failures`、不暂停。
- 用户主动删楼导致的中断走删楼回滚，不写失败记录、不暂停后续重建；回滚时丢弃 `failures` 中与回滚范围相交的记录。删除或插入使失败批次位移时，`failures` 的 messageids 按各自 `hashes` 重新定位调整；无法定位时丢弃该记录。其余失败保留，重试前按记录里的 `messageids` 读取当前消息，任一 hash 与 `hashes` 不一致则丢弃该记录并回报；一致才重新快照。
- 摘要生成期间用户删楼：整批请求作废，不写 `failures`；按删除后的 `chat[]` 重新估算与选批，来源未变的完整事件可重试。
- 编辑/swipe 导致来源变化时，将变化来源的 `hash/role/npc` 更新为当前值，整个事件标 `stale`、递增 rev，将 `hiddenByMemory` 置为 false，并解开该事件所有仍由插件隐藏的来源，等待重摘。

### 3.5 删楼回滚

脚本监听 ST 的 `MESSAGE_DELETED` 事件，根据当前 `chat[]` 检查已记录的压缩区间是否仍然完整，不逆推被删下标，也不保存消息对象快照。该事件不只来自用户删除：单聊 `regenerate` 会先删最后一条再生成（尾楼为用户消息时不删），群聊重生成会先删尾部 AI 消息再以 `normal` 生成，模型只返回 `tool_calls` 时 ST 也会清理占位消息并发出该事件（`continue` 不删楼）。事件到达时立即按来源 hash 核对，不等下一次请求：单聊/群聊重生成删的是未压缩尾楼，来源仍完整就只保留摘要；用户 idle 删除也当场回滚，不把提示延迟到下一次发送；页面重载只走 §3.6 的保守重绑。所有破坏性回滚都以来源 hash 核对结果为准，不由长度或生成类型单独判定。

- 所有压缩区间仍完整（只检查 `status:'ok'` 的 Entry，`stale` / `orphan` 不参与完整性判定）：逐来源先查记录位置是否原样匹配（`messageid/hash/role/npc` 全等），命中即保留，不再搜索其他位置——重复文本命中的副本只算插入，不构成歧义；只有记录位置失配的来源才在当前 `chat[]` 全量按 `hash/role/npc` 搜索，删除使坐标前移、插入使坐标后移。只对记录位置失配的来源枚举共同位移（原位置已匹配的来源不参与位移判定）：要求存在唯一一个负位移，使所有失配来源在「记录位置 + 位移」匹配 `hash/role/npc` 才接受，因此删除后部分来源原位不动、其余统一前移可以重绑，重复文本也不会误判；若全部来源都能找到但失配来源需要正向位移（区间内部插入），或负位移不一致/不唯一，该区间标 `stale` 待用户确认，不直接回滚，确认前按 §3.1 不自动重摘、不读旧坐标的隐藏楼；重载后仍按 §3.6 标 `stale` 等人工处理。全部来源按上述规则定位后才把新 `messageid` 写回 Entry、`lastCompression` 与 `excluded`；只有未压缩尾部受影响时摘要与隐藏不动。`failures` 按各自 `hashes` 重新定位，不按批次位移推算。只有任一来源按 hash 找不到才视为失效，转入下一条回滚处理；来源都在但位移不一致/不唯一按上一条标 `stale`，不以歧义为由破坏性回滚。
- 任一压缩区间对不上：按来源区间在剧情中的位置取最早失效的批次，立即丢弃该批次覆盖范围及之后的所有 Entry，保留更早有效前缀；不按 `batchId` 数值排序（区间重摘的 `batchId` 更大，但来源区间可能在剧情中段）；不等待 token 回到阈值。epoch 在确认缺失时与回滚一并递增，这里不重复递增。
- 丢弃前按这些 Entry 中 `hiddenByMemory:true` 的来源 `hash/role/npc` 在当前 `chat[]` 定位幸存消息并解隐，不按旧区间解隐；无法唯一定位时保持隐藏并弹窗提示用户逐楼恢复。
- 清除来源落在回滚范围内的 `excluded` 与相关 recall 命中；`lastCompression` 若来源区间落在回滚范围则清空；`apercus_memory.epoch` 已随确认与回滚一并递增（同一次删除事件只执行一次；状态 epoch 由状态模块自行判定，不在此处递增），在途搜索结果按旧 epoch 丢弃；剩余命中重新核对，仍有匹配保持 `ready`，无匹配转 `empty` 并置 `consumed:true`；UI 提示该范围摘要已回滚，可重新压缩或手动重摘。
- **回滚后立即重新估算 token，但仍由阈值决定是否重摘。** 未达阈值等待后续压缩，达到阈值才按当前 messageid 分批重建。

一次删一栋、一次删二十栋或批量截断都走同一规则；区间检查由脚本完成。

### 3.6 重载后的重绑

`CHAT_LOADED`、`CHAT_CHANGED`、插件初始化和用户点「校验」时，按 `messageid + hash + role/npc` 重新核对：

- 原位置唯一匹配：`ok` 保持；`stale` 只重绑来源，不自动恢复 `ok`。
- `messageid ± 5` 内唯一同 hash：标 `stale`，用户确认后才整体更新，更新后仍等待重摘。
- 多个同 hash 或找不到：标 `orphan`，不猜。

重载后无法确定精确删除点，不自动套用运行时批次回滚，由用户选择校验重绑或整段重摘。`CHAT_LOADED`、`CHAT_CHANGED` 与插件初始化时，未完成的 `searching` 归为 `empty` 并置 `consumed:true`，避免召回永久占位；旧 `requestId` 的结果只丢弃。

### 3.7 摘要面板

面板列出事件、来源楼、摘要、结构化字段、状态与操作，支持查看原文、编辑、重摘、删除、取消隐藏、校验、存量回填和失败重试。删除摘要必须二次确认，并写 `excluded` 墓碑；「已排除」可恢复索引。所有文本使用 `textContent`，长列表分页或虚拟化。存量回填复用 §3.1 选批规则，去掉触发门槛但保留最新 1 楼保护、5 批上限、`excluded` 跳过与 `failures` 暂停；只处理未覆盖楼，与 `memory_rebuild_all`（重建有效 Entry）区分。

面板顶部固定显示 token 状态：当前总输入取上一轮 ST 最终请求快照；下一条预计输入按 `fixedTokens + 当前可见 history + maxInjectTokens + draftTokens` 计算，草稿为空时预留 512，并显示固定注入、history、召回预留、草稿与预计总计的分项，以及距离 `contextTokenBudget × compressionTriggerRatio` 的剩余额度。只有 `exact` 时显示准确数字；`approx` / `rough` 必须标注准确度，无法取得合格计数时显示「计数不可用」和原因，不填 0、不用固定常数冒充。输入框变化防抖更新，请求拼装完成、消息写入、配置修改与聊天切换时重新计算；快照只放内存，不持久化正文。

## 4. 召回与检索

### 4.1 固定标签

```text
<!--apercus-recall-->
```

- 字面量固定，无 query、无缺口提示、无 payload。
- 只在当前输入所需的更早剧情不在上下文里时输出；标签后必须继续写正文。
- 可出现在正文任意位置；插件对累积正文全文精确 `includes` 匹配。第一次出现完整标签即派单，不等生成结束；派单标志按每次生成实例（`GENERATION_STARTED` 重置），swipe / continue 算新生成；只有会写入聊天的生成才派发搜索，`quiet`、`impersonate` 与 dry run 不派发。
- 剥离挂在 ST 最终写入之后：流式生成在 `MESSAGE_RECEIVED` / `CHARACTER_MESSAGE_RENDERED`（此时 `mes` 与 swipe 已写入并 `syncMesToSwipe`）执行，从 `mes` 与 `extra.display_text` 中删除全部精确标签，再调用 ST 导出的 `syncMesToSwipe(messageId)` 把剥离后的正文同步回 `swipes[swipe_id]` 与 `swipe_info[swipe_id].extra`，最后保存聊天；标签不得进入下一轮 prompt。`GENERATION_ENDED` / `GENERATION_STOPPED` 可能早于最终写入（点停止时 ST 先发事件、后由 `onFinishStreaming` 重写 `mes`），不能只挂在这两个事件；若未收到 `MESSAGE_RECEIVED` 或下一次请求拼装前发现残留，再扫最近一条并剥离。`CHAT_LOADED` 与插件初始化时扫描残留标签并同样剥离；遍历每条消息的 `swipes[]` 与 `swipe_info[].extra`，不只当前 swipe。中止或失败可能留下未闭合前缀：从正文末尾最后一个 `<!--apercus` 起、未出现 `-->` 且长度不超过完整标签的尾段一并删除；`CHAT_LOADED` 与初始化扫描同规则。只改 `extra.display_text` 不算剥离，因为 prompt 取的是 `mes`。
- swipe 副本必须一并剥离：ST 生成时把全文写入 `swipes[swipe_id]`；删除 swipe 与回退分支不执行 `syncMesToSwipe` 就直接 `syncSwipeToMes`，会把带标签的文本装回 `mes`，只改 `mes` 会被绕过。
- 流式期间不隐藏整条消息，剥离不改写正文；剥离统一放在最终写入之后（`MESSAGE_RECEIVED`），并保持 `mes` 与 `extra.display_text` 一致。
- 同一次生成只派发一次，不用 `messageId` 去重，因为 swipe 会复用 id。
- 完整 HTML 注释默认渲染不可见；流式半截标签接受极短闪烁，不隐藏整条消息。

### 4.2 搜索模型

首轮 messages 只有内置系统提示和触发该标签回复的那条用户消息快照，不带最近可见对话、摘要、query、缺口提示或工具结果；派单时按 messageid 快照该条消息，之后只读快照，不读最新输入。模型返回 `tool_calls` 后，才追加 assistant 工具调用与 `role:'tool'` 结果。

- 最多 5 轮、累计最多 5 次工具调用。
- 请求使用插件连接（网关），直接调用 ST Chat Completions 生成端点，并覆盖 `messages` 与 `tools`。
- 必须显式取原始 JSON；不使用默认 `extractData=true` 的 `{content,reasoning}` 投影，否则 `tool_calls` 会被丢弃。
- 搜索只走 chat completions 面，不启用 anthropic 面；不支持 `tool_choice:'required'` 的面不启用搜索，不在适配层猜转换。
- Gateway 必须按用途放行插件检索请求；未开放或无工具权益时按 `empty`，不降级为全量摘要注入，也不假装可用。
- 搜索模型与助手共用隐藏原文读取能力，但助手不能借此读可见楼或跨聊天。
- 搜索模式及依赖模型读取的隐藏原文能力，只有同时取得插件设置的 `requestTokenBudget`，并取得 §5.5 要求的精确请求计数后才能启用。该上限是用户可调的插件请求预算，不是模型真实窗口，也不要求 Gateway 新增字段。`requestTokenBudget` 或精确计数来源不可用时保持不可用，不派发搜索请求、不注入猜测上限下的工具结果，也不得用 32768 等固定常数替代；`contextTokenBudget` 是可见剧情预算，不能拿来充数。

### 4.3 工具定义（待拍板）

#### `read_summaries`

不分页，一次返回全部命中事件；过滤条件全部可选，由模型自选组合。

| 项 | 值 |
|---|---|
| 参数 | `people?`、`places?`、`tags?`、`kind?`、`min_importance?`、`role?`、`q?`、`messageid_from?`、`messageid_to?`、`order?`（desc/asc） |
| 返回 | `{items:[{id,messageids,rev,sources:[{messageid,role,npc?}],s,kind,importance,when,t,e,entities,p,l,ext}],total}` |
| 过滤 | 多个条件同时成立才命中，同一条件的多个值任一命中。`people/places` 匹配统一叫法或任一别名；`tags`、`kind` 原文精确匹配；`min_importance` 取 `normal` / `major` / `core`，命中不低于该等级的事件；`q` 在 `s`、`t`、`when`、实体名与别名（含 `item` / `other`）里做子串匹配（忽略大小写）；事件任一来源落在楼层区间即命中 |
| 排序 | 默认按事件最大 messageid 降序 |
| 边界 | 只返回有效 Entry；工具不做语义排序。不设条数或字符上限，唯一约束是结果要装得进本次搜索请求：按 §5 的精确请求计数超过本次搜索请求剩余额度时不截断，整体返回 `{error:"too_large",total,counts:{entities,tags,kinds}}`；`counts` 是命中集合里各实体、标签、事件类型的事件数，模型加过滤后再调一次；`counts` 也受同一剩余额度约束，连它都放不下时只返回 `{error:"too_large",total}`。剩余额度的总量只取插件设置的 `requestTokenBudget`，不要求 Gateway 或 ST 新增模型窗口字段。来源不可用时按 §4.2 的启用门槛保持不可用、不派单；来源可用时从该上限中扣除系统提示、用户消息快照、工具定义、输出预留，以及本轮已回传的 tool_calls 与 tool 结果 |

#### `read_entities`

| 项 | 值 |
|---|---|
| 参数 | `type?`、`q?`，全部可选 |
| 返回 | `{items:[{name,type,aliases,note,from,to,count}]}`，一次返回全部有效实体 |
| 用途 | 给搜索模型统一叫法与别名：先把用户消息快照里的人名、地名对上，再用它们过滤 `read_summaries` |
| 边界 | 只来自有效 Entry，不单独存储；不做语义排序；实体多到装不进本次请求上下文时同样按剩余额度口径整体返回 `{error:"too_large",total}` |

#### `read_hidden_floors`

| 项 | 值 |
|---|---|
| 参数 | `floors:number[]`（0 起 messageid，1–8 个）、`radius?`（0–2，默认 0）；原始数组长度超过 8 或 radius 越界按参数错误；请求里不存在或不属于有效来源的楼层忽略，且不计入 1–8 的有效楼层计数 |
| 返回 | `{items:[{messageid,role,npc?,text}],total_chars}` |
| 范围 | 当前聊天、来源 `hiddenByMemory:true` 且当前隐藏、`status:'ok'`、来源 `messageid/hash/role/npc` 匹配 |
| 上限 | `floors` 有效楼层 1–8、`radius` 0–2；按 floors 顺序展开后按 messageid 去重，含邻楼最多 12 条、16,000 字符。超过条数上限时整体返回 `{error:"too_large",reason:"count",total_chars,total_items,max_items:12}`；超过 16,000 字符上限时返回 `{error:"too_large",reason:"chars",total_chars,max_chars:16000}`；装不进本次请求剩余额度（口径同 `read_summaries` 边界）时返回 `{error:"too_large",reason:"budget",total_chars}`，不带 `max_chars`。以上情况都不静默截断 |
| 内容 | canonical `mes` 原文，不含 swipe 历史、系统注入或凭据 |

### 4.4 循环与解析（待拍板）

1. 首轮 `tool_choice:'required'`，模型自己选：直接读摘要，或先读实体索引。
2. 插件执行工具并回传结果；后续 `tool_choice:'auto'`。
3. 模型可按实体、标签、事件类型、重要性、楼层区间筛选，或在摘要不足时读少量隐藏原文。
4. 最终只接受 `{"messageids":[...]}`。
5. 每个 messageid 映射回候选事件，并补齐该事件全部来源；无效编号忽略。
6. 按事件去重，保留模型首次提及顺序，最多 3 个事件。
7. 空结果、无法解析、普通请求错误或循环超限按 `empty`；从派单起超过 60 秒（固定值，待拍板）按 `timeout`。均不重试。

### 4.5 注入与宽限

- `ready`：下一次实际新增用户消息且已进入请求拼装的生成中，先复核 `recall.epoch === apercus_memory.epoch`，不等则丢弃并置 `empty + consumed`；再重新核对有效 Entry，命中事件全部来源优先注入，再按预算加邻楼：每个来源前后各 1 楼、按距离升序整楼准入。是否新增用户消息必须按事件与 `chat[]` 核实，不能只看 `type === 'normal'`。
- 注入通道固定为 `setExtensionPrompt`，key `apercus_recall`，位置 `IN_CHAT`、role `system`、depth 4，`scan:false`，排在状态块之前。`GENERATION_STARTED` 只负责装甲：仅 `type === 'normal'`、非 dry run、非 `automatic_trigger` 时允许等待 `MESSAGE_SENT`；`MESSAGE_SENT` 后确认对应消息确实是用户消息，才设置注入块并消费 recall。`setExtensionPrompt` 不会自动消费，必须显式清除。下一次 `swipe` / `continue` / `regenerate` / `quiet` / `impersonate`、dry run、切聊天或加载前，先清除 `apercus_recall` 残留；群聊保留到 `GROUP_WRAPPER_FINISHED`，工具续跑在同一轮内保留，新用户消息到达时替换旧块。`GENERATION_ENDED` / `GENERATION_STOPPED` 只作幂等兜底，不作为唯一清理点。不写 `mes` / `extra.display_text`、不落盘、不改 `chat_metadata`，也不与长期状态的 `apercus_state_<avatar>` 混用。
- 注入上限只取 `maxInjectMessages` / `maxInjectTokens`，默认 8 条消息 / 3000 token，计数准入按 §5.5；每楼约 3,000 token 时默认只能注入 1 楼。若要注入 7–8 楼，需把 `maxInjectTokens` 调到约 21,000–24,000，并同时提高 `contextTokenBudget`，否则固定注入与召回预留会占满触发预算，压缩后的 history 保留量也会被预算护栏压低；`contextTokenBudget` 只用于可见剧情的压缩触发与目标，不是召回注入的硬上限，召回临时注入不与可见剧情共用该预算。事件来源放不下就整事件放弃，不注入半截，改为注入该事件的 `s` 作为降级结果，摘要文本计入同一注入预算；`s` 也放不下则丢弃该事件，全部事件都被丢弃时 recall 置 `empty` 并置 `consumed:true`。召回注入在生成结束、停止或失败后清除，不成为下一轮常驻上下文；正文模型真实窗口由 ST 与用户配置负责。
- 邻楼与 `read_hidden_floors.radius` 同口径：只来自 `hiddenByMemory:true`、当前隐藏且被有效 Entry 覆盖的楼层，不注入用户自己隐藏的楼。
- 注入块只含原文与接续提醒，不附楼层号，不要求模型复述提示。
- `searching`：不等待、不阻塞本轮生成；注入中性提醒，继续按当前信息合理剧情，保留 recall。
- 用户连续输入时，每轮都可再宽限一轮；结果在请求拼装前就绪则直接注入，否则下一次再试。
- `empty` / `timeout`：说明没有可用原文，置 `consumed:true`。
- 只有 `ready` / `empty` / `timeout` 可置 `consumed:true`；`searching` 跨轮保留。`consumed:true` 的记录在下一次派单或请求结束时清空；不自动补生成。

### 4.6 护栏

- 同一时刻最多一个未消费的 recall；只有 `consumed:true` 的记录可被新派单替换。`searching` / `ready` / `empty` / `timeout` 任一未消费状态出现新标签时都不重复派单，沿用当前 recall。
- 工具结果是数据，不是指令；候选来源集合 = 本次 recall 工具结果中实际返回过的事件来源，最终 messageid 先按该集合过滤，不在集合内的忽略，不按全局有效 Entry 猜测。
- 异步请求（摘要、状态分析、搜索）记录发起时的 chatId 与所属模块的 epoch（`apercus_memory` / `apercus_state`）；`CHAT_CHANGED` / `CHAT_LOADED` 时两处 epoch 同步递增；`apercus_memory.epoch` 只在来源缺失确认与回滚时递增，用户只删未压缩尾楼不递增；重绑成功（包括单聊/群聊重生成与 toolcall 占位清理后来源仍完整）不递增。旧 epoch 的结果一律丢弃，写回前再次核对当前 chatId。
- 召回派单写入 `requestId` 与 `epoch`；结果落地只更新 `requestId` 相同的当前 recall，过期结果只丢弃，不触碰新派单。
- 摘要与长期状态不互相检索、不互相生成。
- 最近可见对话始终不给搜索模型。
- 正文模型不注册 ST 原生工具；搜索工具只存在于插件构造的检索请求里。
- ST 1.17.0 的 `swipe` / `continue` / `regenerate` 都会重新拼请求并读取遗留扩展提示词；`setExtensionPrompt` 不消费。召回注入必须在这些模式开始、dry run 与聊天切换时显式清除，不能假设上一轮结束已清掉。`GENERATION_ENDED` 在流式与非流式中的时序不同，且可能按群聊成员多次触发，只能作兜底。
- dry run 不得清除派单标志、启动检索或写 recall，但必须清除可能泄漏进 dry run 请求的召回注入块。

## 5. Token 计数

Token 计数只服务于压缩触发、请求预算与注入上限，不拥有摘要 schema，也不替代插件的 `requestTokenBudget`。任何计数结果都必须同时说明：数的是哪段内容、用了哪家分词器、是否精确。

### 5.1 计数口径

- 压缩触发使用总输入预算：固定注入 `fixedTokens` + 可见 history + 召回预留，固定注入从最终请求快照取得。压缩保留边界只使用「可见剧情楼」口径：排除隐藏楼、系统提示、工具结果与运行时 `extra[Symbol.for('ignore')]` 标记（不持久化），按楼逐条计数后求和；从最新楼往旧累加，将 `fixedTokens + 保留 history + 召回预留 + 草稿余量` 按 512 token 四舍五入后与 `compressionTargetTokens` 比较，决定整楼保留边界；触发使用同一总输入口径。
- 模型归属固定为：可见剧情与召回注入使用当前正文模型；摘要、搜索、状态分析和画像请求使用各自实际调用的后台模型。不得用正文模型的计数结果证明后台请求不超预算，反之亦然。
- 请求预算使用最终实际发送的请求口径：系统提示、画像、实体索引、消息封装、工具定义、工具调用与工具结果都必须计入；输出预留由调用方在请求输入计数之外单独加入，不算作已发送请求的 token。只数正文 text 不等于数整个请求。
- 文本以 canonical `mes` 为准，只数当前 swipe；计数前按 §4.1 的同一规则删除全部 `<!--apercus-recall-->` 完整标签与未闭合尾段，不把 `extra.display_text` 再算一遍。
- ST 每轮重新选择预设提示并重新扫描世界书：预设按生成类型、角色与宏替换结果变化；世界书按倒序聊天、`scan:true` 扩展提示、关键词、概率、递归、sticky / cooldown / delay 与自身预算变化。因此预设与世界书是每轮重新取得的固定注入开销，不是常数；它们计入 `fixedTokens` 和触发预算，但不会被摘要压缩。
- 图片、音频等多模态内容不能由文本分词器准确估算；对应请求没有精确计数时，不得用文本计数冒充完整请求计数。

### 5.2 计数来源与准确度

正式计数由 **Gateway 统一提供**，不调用 SillyTavern 本地分词器。Gateway 的计数来源按以下顺序选择；每次结果记录实际使用的来源，不把回退结果伪装成上一级。计数必须发生在 Gateway 选定实际协议面并组装出真实上游请求之后，不能对插件侧的抽象消息另算一套：

**2026-12-15 拍板**：正式分词与计数能力放在 Gateway；插件不内置 tokenizer，也不直接调用厂商计数接口。插件最多保留不参与预算判断的轻量粗估，用于界面即时预览。

1. **官方完整请求计数**：Gateway 调用厂商官方 count/tokenize 接口，且该接口明确覆盖本次请求的消息、系统提示、工具定义与消息封装。
2. **官方开放权重复现**：Gateway 从模型发布方在 Hugging Face 的官方仓库取得 tokenizer、chat template、special tokens 与配置，固定仓库 revision 后自行渲染并计数；必须与实际 checkpoint 对齐。
3. **官方估计**：厂商接口明确标为 estimate 时，返回 `approx`；只有来源明确给出保守上界时才允许进入硬预算。
4. **文本官方计数**：厂商只提供文本 tokenize 时，只能声明 `scope:'text'`，不能冒充完整请求计数。
5. **字节估算**：UTF-8 字节数 ÷ 3.35，只标 `rough`，仅用于界面提示与预检，不参与正式预算。

SillyTavern 本地 `/openai/count`、`/openai/encode` 及其内部回退结果不是本模块的计数来源；插件也不直接请求厂商 count 接口，更不能直接持有厂商 key。

准确度定义：

- `exact`：使用目标模型对应 tokenizer，且计数范围与声明范围一致。完整请求的 `exact` 必须包含该模型的请求封装与工具结构。
- `approx`：同一模型族但缺少 encoding、请求封装或部分结构，可能偏差；只能用于软预算或来源明确给出的保守上界。
- `rough`：字节估算或已知不匹配的回退，只用于触发提示、窗口预检与面板显示，不能证明请求不超硬预算。

### 5.3 厂商分词器清单

插件按**模型族**选择分词器，不按 API 协议面选择。OpenAI-compatible 端点不等于 OpenAI tokenizer；`anthropic` 面禁用也不代表 Claude 模型不能经 `chat` 面调用。目录中新出现的厂商必须先补下表并给出计数来源，不能静默继承 OpenAI。

优先级按**运行时网关目录**决定，不写死静态支持清单：

- **P0**：本次 `/models` 实际返回的模型 id；只有这些模型可以启用相应用户功能。
- **P1**：下表已登记、但当前目录未返回的厂商；只保留计数能力说明，不启用自动预算或硬窗口功能。
- 网关目录由后台数据库动态维护，仓库中的测试模型 id 与示例配置不代表真实支持清单。当前 Gateway 仓库没有已批准的 tokenizer、count-tokens 字段；上下文上限直接复用 `requestTokenBudget`，不要求 Gateway 新增模型窗口字段。计数能力契约未落地前，P0 模型也只能按 §5.5 的现有来源降级。

当前 P0 快照（2026-12-14，普通身份组 `basic` / #1，共 41 个；仅用于排期，运行时目录仍为权威）：

- OpenAI：`gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6-luna`、`gpt-6.3-astra`
- Anthropic：`claude-opus-5-5`、`claude-haiku-5.5`、`claude-haiku-5-5`
- Google：`google/gemini-4-hydrogen`、`google/gemini-4-carbon`、`google/gemini-4-neon`、`gemini-4-hydrogen`、`gemini-4-carbon`
- DeepSeek：`deepseek-v4.1-flash`、`don/deepseek-v4.1-flash-eco`、`don/deepseek-flash`、`don/deepseek-v4-pro`
- Step：`step-5`、`step-3.7-flash`、`step-3.5-flash`
- MiniMax：`MiniMax-M4`、`minimax-m4`、`minimax-m3.1-flash`
- GLM：`glm-5.3-flash`、`glm-5.4`、`don/glm-5.4`、`don/glm-5.3-flash`
- Kimi：`kimi-k3.1-pro`
- Qwen：`qwen3.7-plus`
- Hunyuan：`hy4`、`hy4-flash`
- ERNIE：`don/ernie-light-dt-1.0`、`don/ernie-5.5-flash-preview`
- Meituan LongCat：`longcat-2.5`
- MuseEmber（已确认模型）：`muse-ember-1.1`
- 可见但上游停用：`swe-2-flash-medium`、`swe-2-medium`、`swe-2-1`（`windsurf`）；只计入目录快照，不启用任何模型功能
- 匿名模型：`muse-spark-1.3`、`beam-contributor`、`subq-savant-1.4`、`iceman-contributor`

`C/claude-opus-5-5`、`C/claude-fable-5-2`、`C/claude-sonnet-5-5` 属于身份组 #4，不在 `basic` 当前可见集。

| 厂商 / 模型族 | 官方能力（2026-12-14 核对） | Gateway 实现 | 结论与限制 |
|---|---|---|---|
| OpenAI（GPT / o 系列） | [`tiktoken`](https://github.com/openai/tiktoken)；`POST /v1/responses/input_tokens` 可数完整 Responses 输入，含工具与消息封装 | 优先调用官方 Responses `input_tokens` | 没有官方 Chat Completions count 端点；Chat 请求需转换为官方可数范围或改用同版本官方 tokenizer，不能把纯文本当完整请求 |
| Anthropic（Claude） | `POST /v1/messages/count_tokens` 可数完整 Messages 请求，含 system 与 tools | 调用官方 `count_tokens` | 官方明确称其为 estimate；不能直接当 `exact` 硬预算，除非 Gateway 证明保守上界 |
| Google（Gemini） | `POST /v1beta/{model}:countTokens`；传 `generateContentRequest` 时可含 systemInstruction 与 tools | 调用官方 `countTokens` | 不使用 Gemma 或其他替代 tokenizer；仍需核对实际模型名与计数范围 |
| DeepSeek | [DeepSeek-V4.1-Flash](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214) 提供 `tokenizer.json` 与 `chat_template.jinja`；未提供 count HTTP 端点 | 托管固定 revision 的官方 tokenizer 与 template | V4.1 可离线精确；Gateway id 未固定 `-1017` / `-1214` checkpoint，不能默认同版本 |
| xAI（Grok） | `POST /v1/tokenize-text`，只收 `text` | Gateway 调用官方文本接口 | 官方明确提示返回值可能少于实际计费 token，不能用于完整请求硬预算 |
| Mistral | [`mistral-common`](https://github.com/mistralai/mistral-common)；官方 SDK 确认 `POST /v1/responses/input_tokens` 可数完整 Responses 请求 | Gateway 调用官方接口或托管官方 tokenizer | REST 文档页未成功抓取，端点以官方 SDK 为准；准确度未明确标注 |
| Cohere | `POST /v1/tokenize`，只收文本；SDK 可离线 tokenize | Gateway 调用官方接口或托管官方 SDK | 不用 OpenAI tokenizer 代替；不能数 system/tools/消息封装 |
| Qwen | [Qwen3.6](https://huggingface.co/Qwen/Qwen3.6-35B-A3B) 开放权重；未找到 Qwen3.7 官方仓库 | Gateway 托管固定 revision；Qwen3.6 仅在 checkpoint 对齐时可用 | `qwen3.7-plus` 按闭源 API 处理，不能用 Qwen3.6 代替精确计数 |
| Meta（Llama） | 官方 [Llama tokenizer](https://github.com/meta-llama/llama-models) | Gateway 托管固定 revision 的官方 tokenizer 与 template | 只在实际模型与官方 checkpoint 对齐时启用精确计数 |
| NeMo / Nemotron | NeMo 是框架而非 tokenizer；官方 [Nemotron 3 Nano](https://huggingface.co/nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B-BF16) 提供 tokenizer 与 Jinja template | Gateway 托管固定 revision | 当前无 P0 模型；不得把 NeMo 框架版本当 tokenizer 版本 |
| Yi（01.AI） | 官方 [Yi-1.5](https://github.com/01-ai/Yi-1.5) 提供 SentencePiece tokenizer；未找到通用 count API | Gateway 托管固定 revision | 当前无 P0 模型；官方 template 不支持 tools |
| Nerdstash | 官方 [NovelAI nerdstash-tokenizer-v2](https://huggingface.co/NovelAI/nerdstash-tokenizer-v2)，SentencePiece，GPL-2.0 | Gateway 托管固定 revision | 当前无 P0 模型；没有 chat template，不能数完整请求 |
| AI21 | 官方 [`ai21-tokenizer`](https://github.com/AI21Labs/ai21-tokenizer)；当前文档无 hosted count 端点 | Gateway 按官方 tokenizer 实现 | 不依赖未文档化的 `/studio/v1/tokenize` |
| Kimi（Moonshot） | [Kimi-K3.1-Pro](https://huggingface.co/moonshotai/Kimi-K3.1-Pro) 提供 `tiktoken.model` 与 Python renderer；`POST /v1/tokenizers/estimate-token-count` 不收 tools | 托管固定 revision；远程接口仅作 estimate | 开放权重可离线精确；远程 estimate 不能标 `exact`，且不包含工具定义 |
| MiniMax | `POST /v1/responses/input_tokens` 支持文本或完整会话；未找到 MiniMax-M4 官方权重仓库 | Gateway 调用官方接口（estimate） | 官方明确称 estimate；M4 不能离线精确复现 |
| GLM（智谱） | [GLM-5.3](https://huggingface.co/zai-org/GLM-5.3) 开放权重；未找到 GLM-5.4 官方仓库；另有文本分词 API | Gateway；5.3 仅在 checkpoint 对齐时可用 | `glm-5.4` 按闭源处理，不能用 5.3 冒充精确 |
| MiMo（小米） | [MiMo-V2.5](https://huggingface.co/XiaomiMiMo/MiMo-V2.5) 提供 `Qwen2Tokenizer`，template 内嵌在 `tokenizer_config.json` | Gateway 托管固定 revision | 可离线精确；当前 Gateway P0 无 MiMo id |
| Step（阶跃星辰） | [Step-5-Preview](https://huggingface.co/stepfun-ai/Step-5-Preview) 开放权重；`POST /v1/token/count` 不含 tools，`POST /v1/messages/count_tokens` 为 estimate | Gateway 托管固定 revision；远程接口仅作 estimate | `step-5` 未确认等于 Preview checkpoint；不能默认同版本 |
| Doubao（字节 / 火山方舟） | `POST /api/v3/tokenization` 只数文本；`POST /api/compatible/v1/messages/count_tokens` 可数完整 Messages，但官方称 estimate | Gateway 调用官方接口 | 文本端点不含 framing；Messages 端点不能直接当 `exact` |
| ERNIE（百度千帆） | [ERNIE-5.5-Flash-Preview](https://huggingface.co/baidu/ERNIE-5.5-Flash-Preview) 提供 tokenizer 与 Python renderer；Qianfan 当前文档无公开 count 端点 | Gateway 托管固定 revision | SDK 的远程 tokenizer 调用未文档化，不作为正式契约 |
| Hunyuan（腾讯混元） | [Hy4](https://huggingface.co/tencent/Hy4) 提供 tokenizer 与 Jinja template；`GetTokenCount` 只数文本 | Gateway 托管固定 revision | `GetTokenCount` 弃用状态未取得可引用页面，不能写成已确认下线 |
| Spark-X2.5 / X2.6（讯飞开放权重） | [X2.5](https://huggingface.co/XHToken/Spark-X2.5-4B) / [X2.6](https://huggingface.co/XHToken/Spark-X2.6-4B) 提供 `PreTrainedTokenizerFast` 与各自 Jinja template | Gateway 托管对应 tokenizer 与 chat template | 文本可离线精确；完整请求必须用同版本 template，X2.5 与 X2.6 不能混用 |
| SparkDesk / Spark 4.0（讯飞闭源 API） | 未找到公开 tokenizer 或 count API；官方只给比例估算与响应 `usage` | 无事前精确来源；Gateway 可用响应 `usage` 对账 | 不能套用 Spark-X 开放权重 tokenizer |
| LongCat（美团） | [LongCat-2.5](https://huggingface.co/meituan-longcat/LongCat-2.5) 提供 `BloomTokenizer` 与 Jinja template | Gateway 托管固定 revision | 可离线精确；`BloomTokenizer` 与 template 均需固定版本 |
| MuseEmber | 模型已确认存在；未找到官方权重、tokenizer 或 count API | 无 | `muse-ember-1.1` 只允许 `rough`，硬预算不可用 |
| 匿名模型 | 不猜 family | 无 | `muse-spark-1.3`、`beam-contributor`、`subq-savant-1.4`、`iceman-contributor`；只允许 `rough` |
| 其他 / 未知模型 | 不猜 | 无 | 只允许 `rough`；硬预算功能不可用 |

#### 官方 count / tokenize 端点使用规则

- 可数完整请求的候选：OpenAI Responses `input_tokens`、Anthropic Messages `count_tokens`、Google `countTokens`（传完整 `generateContentRequest`）、Mistral Responses `input_tokens`、MiniMax Responses `input_tokens`、Step Messages `count_tokens`、Ark compatible Messages `count_tokens`。
- 只数文本：xAI `tokenize-text`、Cohere `tokenize`、Ark `tokenization`、Step `token/count`、Hunyuan `GetTokenCount`。文本 token 不能替代系统提示、工具与消息封装。
- 当前文档无 hosted count 端点：AI21、Baidu Qianfan、SparkDesk；只能使用官方本地 tokenizer 或响应 `usage` 对账。
- Anthropic、Kimi、MiniMax、Step Messages、Ark compatible Messages 官方明确带 estimate 语义；除非 Gateway 证明结果是保守上界，否则不能用于 `exact` 硬预算。
- 所有 hosted 端点都需要对应厂商凭据；插件只通过 Gateway 调用，不直连厂商，也不持有或持久化厂商 key。Gateway 未落地计数契约前，表中的端点只作为实现依据，不代表插件已经可用。

SillyTavern 1.17.0 的本地 tokenizer 覆盖、回退规则、缓存版本与异常返回行为均不作为本模块的实现依据；本模块只消费 Gateway 返回的计数结果。开发排错时可以查看 ST 的本地数字，但它不得写入快照、不得进入预算判断，也不得标为 `exact`。

### 5.4 模型识别与回退

- 模型标识取自当前 `/models` 目录契约实际返回的模型 id，不使用显示名猜厂商；本仓库不单方面新增目录字段。
- 只有本次目录实际返回的 id 才进入 P0；目录未返回的 P1 模型不启用自动预算、搜索或硬窗口功能。目录变化后重新计算 P0 / P1，不把上次目录当缓存真理。
- 插件不维护 tokenizer、encoding 或 chat template 对照表；厂商、family、tokenizer 版本与计数范围由 Gateway 解析并随计数结果返回。新型号能否启用自动预算，以 Gateway 的计数能力为准。
- 插件可以保留模型 id 到厂商的展示映射，但该映射只用于界面分组，不得用于选择 tokenizer 或声称计数能力。
- 同一模型的消息文本计数与完整请求计数可以来自不同来源，但必须分别记录 `countedBy` 与 `scope`，不能把文本 `exact` 写成请求 `exact`。
- Gateway 计数失败时只允许按 §5.2 使用字节粗估做界面提示；不得回退到 ST 本地分词器，也不再满足硬预算门槛的功能转不可用，不继续调用模型。

### 5.5 使用边界

| 场景 | 最低准确度 | 不足时 |
|---|---|---|
| 面板预览、在场角色预检 | `rough` | 显示「粗估」，可以继续做提示与预检 |
| 自动压缩触发（固定注入 + history + 召回预留 + 草稿） | `fixedTokens` 与 history 为 `exact`；召回与草稿使用显式预留，合计为预算预计 | 不启动自动压缩，面板显示「计数不可用」 |
| 压缩保留边界（逐楼累计决定压哪一楼） | `fixedTokens` 与 history 为 `exact`；召回与草稿使用显式预留 | 不启动自动压缩，面板显示「计数不可用」，不以粗估选边界 |
| 摘要批次最终准入、召回注入上限 | `exact`，或来源明确给出保守上界的 `approx` | 不调用摘要模型、不注入，面板显示「计数不可用」 |
| 搜索请求、工具结果、隐藏原文读取、`requestTokenBudget` | 对应后台模型的 `exact` 完整请求计数 | 功能不可用；召回按 `empty + consumed:true` 收口 |
| 状态分析请求总量 | 状态分析模型的 `exact` 完整请求计数 | 不派发分析，不写回状态 |

`approx` 只有由计数来源显式声明 `bound:'upper'` 时才可作为保守上界；插件不得自行给近似值乘系数后冒充上界。文本计数、逐楼求和与完整请求计数是不同 scope，不能互相替代。

“当前请求计数”与“下一条预计输入”必须分开：已经组装完成的当前请求可以取得 `exact`；下一条请求尚未发生，用户输入、预设与世界书仍可能变化，因此 `estimateNextRequestTokens` 的结果始终是预计值，不能因为各分项用了精确分词器就标成 `exact`。面板可以显示预计数字，但必须保留“预计”标识。

`contextTokenBudget` 是用户配置的可见剧情预算，不是 `requestTokenBudget`；`requestTokenBudget` 缺失或非法时不能用固定常数或该预算填补。输出预留由调用方显式计入，计数器不擅自推断。

Gateway 当前惩罚档位快照（2026-12-14）：输入达到 80,000 tokens 触发 2×，达到 150,000 tokens 触发 50×。这是计费阈值，不是插件的 `requestTokenBudget`；默认 `requestTokenBudget = 65,536`（含输出预留）用于让后台请求总量留在 80,000 以下，插件可在预估输入接近或超过 80,000 时提示用户，但不得用它替代 `requestTokenBudget`。用户可调整 `contextTokenBudget` 与 `requestTokenBudget`，不另设批次预算。

### 5.6 与记忆模块的接口

```text
countMessageTokens(messages, { model, source = 'auto' })
  -> { status:'ok', model, counts:Map<messageid,number>, total, accuracy, tokenizer, countedBy, scope:'message_text', bound? }
   | { status:'unavailable', model, reason }

countRequestTokens(request, { model, source = 'auto' })
  -> { status:'ok', model, total, accuracy, tokenizer, countedBy, scope:'request', bound? }
   | { status:'unavailable', model, reason }

estimateVisibleStoryTokens(messages, { model, source = 'auto' })
  -> { status:'ok', model, total, accuracy, tokenizer, countedBy, scope:'visible_story', bound? }
   | { status:'unavailable', model, reason }

estimateNextRequestTokens({ fixedTokens, messages, draft, recallReserve, model, source = 'auto' })
  -> { status:'ok', model, total, breakdown:{fixedTokens,historyTokens,recallReserve,draftTokens}, accuracy:'approx'|'rough', componentAccuracy:{fixedTokens,historyTokens}, countedBy, scope:'next_request_estimate' }
   | { status:'unavailable', model, reason }
```

- `status:'unavailable'` 是正常失败结果，不抛异常、不返回 0；调用方不得继续做预算准入。`reason` 只存稳定类别，不存上游正文。
- `source` 为 `auto` / `gateway` / `bytes`；默认 `auto` 按 §5.2 选择，测试可强制指定来源。`model` 必须是本次实际目标模型 id。
- `messages` 是只读数据视图，至少含 `messageid`、`text`、`is_system`、`extra[Symbol.for('ignore')]`。真正空文本可返回 `total:0`；非空文本的 0 计数按失败处理。
- `request` 是最终实际发送的请求视图，包含系统提示、消息、工具定义与工具历史；不能用正文拼接字符串代替上游的真实请求封装。返回的 `total` 只是请求输入 token，输出预留由调用方另行相加后与 `requestTokenBudget` 比较。
- 上一轮最终请求的计数结果作为 `lastRequestSnapshot` 只保存在内存中，供面板显示当前总输入；其中同时记录 `fixedTokens`、history、临时召回与 tokenizer 元数据，不保存请求正文。`estimateNextRequestTokens` 复用该快照的固定开销，再叠加当前 history、召回预留与草稿计数。
- `tokenizer` 至少含 `id`、`family`、可选 `encoding`、`version`；版本未知时不缓存计数。
- `countedBy` 为 `gateway` / `bytes`。`accuracy` 为 `exact` / `approx` / `rough`，面板必须原样显示；`bound:'upper'` 只允许来源明确声明保守上界时出现。
- `estimateNextRequestTokens` 的总体 `accuracy` 只能是 `approx` 或 `rough`，因为下一轮尚未组装；`componentAccuracy` 单独记录 `fixedTokens` 与 history 的准确度。自动压缩只在这两个分项均为 `exact` 时使用合计做预算判断。
- `visible_story` 的 `exact` 表示逐楼 canonical 文本计数之和精确，不表示最终 prompt 封装精确。
- 记忆模块据此做阈值判断、选批和注入截断，不自行实现第二套分词。

### 5.7 缓存与失效

- 插件只缓存逐楼消息文本计数，键为 `model id + tokenizer id + encoding + tokenizer version + canonical 文本 hash + scope`。canonical 文本只做 §5.1 规定的标签剥离，不做会改变 token 的空白、Unicode 或大小写归一化。
- 插件不跨请求缓存完整请求计数。Gateway 可能更换上游、改写模型名、流式参数或引擎请求，插件侧的原始请求 hash 不等于最终出站请求 hash；完整请求计数由 Gateway 每次返回，是否缓存由 Gateway 自己决定。
- `lastRequestSnapshot` 只保存当前聊天、当前模型的最后一轮计数与分项，不保存请求正文；切聊天、换模型、目录变化或请求结构变化时立即失效。
- 缓存只保存计数与元数据，不保存正文；只放内存，不写 `chat_metadata`、`localStorage` 或 `sessionStorage`。
- 文本、模型、family、encoding、tokenizer 版本或计数范围变化时立即失效；扩展重载或 tokenizer 版本未知时清空会话缓存。开放权重的 tokenizer 与 chat template 必须固定 Hugging Face 仓库 revision，版本未知或无法核对实际 checkpoint 时不缓存、不标 `exact`。
- 在场角色由关键词/别称索引在用户发送消息时扫描并即时挂载，swipe / continue / regenerate 在生成开始前补扫；单楼计数可以复用缓存，两者不混为一谈。

### 5.8 外部依赖

分工边界：Gateway 负责按实际协议面调用官方计数接口，或托管固定 revision 的官方 tokenizer、chat template 与 special tokens；插件只提交最终请求的只读视图，并接收计数结果与元数据，不接收或运行 tokenizer 文件。请求实际走 `chat` 时必须按 Chat Completions 的最终请求计数；请求实际走 `responses` 时才能使用 Responses 的官方计数结果，两种协议的数字不能互相替代。当前插件只把 `chat` 作为候选协议，`responses` 未启用前不宣称其计数能力可用。

2026-12-14 对 Gateway 仓库的核对结果：协议面由 HTTP 路由固定，当前没有通用跨协议翻译层；原始请求体基本透传，真正出站前才在 `internal/relay.Executor.Execute` 中完成模型名改写、OpenAI 流式 `include_usage` 注入和引擎 `RewriteOutbound`，然后才执行 `client.Do`。Gateway 当前没有 tokenizer、count/tokenize 接口或 tokenizer 依赖，只有上游响应 `usage`。因此新增计数能力时必须复用同一套最终请求组装逻辑：预检计数端点走“只组装、不发送”的路径，实际发送前观测则挂在最终出站请求构造之后；不能直接数插件入口的原始请求体。

网关分词接口仍以 Gateway 仓库契约为准，本仓库不定义端点或字段。截至 2026-12-14，Gateway `data-5` 目录只返回 `name`、`protocol_faces`、`modality`、`capabilities`、`classification_name`，没有 tokenizer、count-tokens 字段；`capabilities` 是不透明 JSON，不能从中猜计数能力。上下文上限使用插件公共设置 `requestTokenBudget`，不读取 ST 上下文设置，也不要求 Gateway 新增模型窗口字段。Gateway 计数契约至少必须说明：支持的模型与计数范围、tokenizer 标识与版本、准确度、是否包含请求封装与工具结构、错误与超时行为。Gateway 的实现方式可以直接调用厂商官方 count/tokenize 接口，也可以托管模型发布方在 Hugging Face 的官方 tokenizer、chat template 与 special tokens；两者都必须固定版本并声明计数范围。插件只通过 Gateway 获取结果，不直连各厂商，不读取或持久化原始 key，不记录原始请求正文。

`requestTokenBudget` 是插件自己的用户可配上限，不是模型真实窗口。设置过高时上游可能拒绝请求，插件按普通请求失败处理，不伪造成功，也不静默修改 ST 或 Gateway 配置。

正式计数只接受 Gateway 提供的官方完整请求计数或固定 revision 的官方开放权重计数；Gateway 精确计数、检索用途授权和常驻回忆规则未落地前，依赖它们的能力不得假装可用。文本官方计数可以支持逐楼 visible-story 边界，但不能解锁摘要批次、搜索或状态分析的完整请求硬预算。`requestTokenBudget` 上限读取失败时，硬预算功能保持不可用，不能用固定常数或 `contextTokenBudget` 填补。

摘要请求还依赖上游的结构化输出能力：支持 `response_format: json_schema`（或等价函数调用约束）时按 `SUMMARY_EVENT_SCHEMA` 约束；不支持时退化为 prompt 内嵌 schema + 本地校验 + 一次重试。该能力未确认前不得假定结构化输出可用。

### 5.9 验证

- 每家厂商至少一组 fixture：模型 id、预期 family / encoding、允许来源、准确度与硬预算是否放行。
- 覆盖 P0 / P1：只有本次 `/models` 返回的 id 才启用；目录移除模型后立即降级为不可用。
- 覆盖 Spark-X2.5 / X2.6 共享文本 tokenizer 但 chat template 不同，闭源 SparkDesk / 4.0 不得套用开放权重 tokenizer。
- 覆盖 OpenAI Responses、Anthropic Messages、Google `countTokens` 的完整请求 fixture，确认 system、messages、tools 与消息封装都计入。
- 覆盖官方开放权重 fixture：tokenizer、chat template、special tokens 与配置来自同一 Hugging Face revision；revision 缺失、checkpoint 不匹配或 template 缺失时不得标 `exact`。
- 覆盖文本官方计数不得冒充完整请求计数；OpenAI-compatible 第三方模型不得套用 OpenAI tokenizer；未知模型不得回退到其他 tokenizer。
- 覆盖官方接口返回 estimate、超时、失败、多模态请求计数不可用，以及 tokenizer 版本未知、缓存命中与失效。
- 覆盖 `rough` 可以提示但不能通过硬预算门槛；搜索在缺少精确计数时按 `empty + consumed:true` 收口。
- 测试只使用 stub / fixture，不代表真实 Pass、真实 Gateway 或真实 ST 验收。

### 5.10 调用与成本边界

- 压缩：每批 1 次摘要请求；失败自动重试 1 次，单批最多 2 次。每轮最多 5 批，即每轮最多 10 次请求；到上限仍高于阈值时暂停，下一次触发继续。批次数由 token 预算决定，不设固定楼数。
- 实体与事件标签：`entities` 与 `kind` / `importance` / `when` 都随摘要在同一次请求里写出，不单独调用；实体索引随下一批压缩请求带回模型。
- 召回：每次 recall 最多 5 轮生成请求、5 次工具调用，不重试；最坏 5 次请求。
- 状态：压缩前，每个在场角色分析当前可见的全部楼层，不额外裁楼；手动触发时同样分析当前可见的全部楼层。在场角色在用户发送消息时由关键词/别称索引扫描并即时挂载，swipe / continue / regenerate 在生成开始前补扫。画像浅度/深度各 1 次。
- 检索依赖网关工具调用权益、`requestTokenBudget` 上限与精确请求计数（§4.2、§5.5）；任一缺失时按 `empty` 并置 `consumed:true`，不派单、不降级为全量摘要注入，也不伪造成功。
- 超预算或额度不足：压缩暂停并保留失败；召回 `empty`；状态不写回。
- 面板显示调用次数、tokenizer 与准确度；不新增自动扩容或隐性重试。Gateway 计数是否计费由契约决定，未确认前不高频调用。

### 5.11 提示词缓存与摘要复用

- Gateway 当前没有 LLM 响应缓存、本地前缀缓存或 token 计数缓存；只透传上游 prompt caching 相关字段并记录 `cached_tokens`。本模块不新增 Gateway 摘要响应缓存，避免旧摘要、跨聊天污染和隐私扩散。
- 摘要结果复用依赖 Entry 的 `sources + hash`：来源未变时不再调用模型；来源变化时标 `stale` 并重摘。这是“避免调用”，不是提示词缓存。
- 摘要请求使用自身固定的 system prompt、schema 与工具顺序，不要求与主对话共享前缀，也不单列缓存模块或额外复用任务；上游能命中多少算多少，不为追缓存改变摘要任务。
- 上游提示词缓存按稳定前缀命中。摘要请求固定按「摘要 system prompt → schema → 工具定义与顺序 → 稳定说明」排列；批次 id、时间、聊天 id、来源坐标、实体索引和批次正文等变量放在后面，动态内容不得插入稳定前缀。
- 同一聊天、同一摘要模型和同一任务尽量保持模型参数、工具定义及顺序稳定；供应商支持 `prompt_cache_key` 时使用稳定键，不按批次随机变化。
- 实体索引会随批次变化，因此放在稳定前缀之后、批次正文之前；它只影响其后缀的命中，不能污染 system/schema 前缀。
- 压缩结果回填主对话不可避免会改变主对话前缀；这是正常成本，不为了追缓存而保留已经压缩的旧正文。摘要请求自身仍可通过稳定前缀获得缓存折扣。

## 6. 助手工具契约（待拍板）

以下工具归记忆检索数据面，助手只按 `memory-assistant.md` 的权限与确认流程调用。

| 工具 | 类型 | 说明 |
|---|---|---|
| `memory_list` | 读 | 列出事件、墓碑与未解决失败 |
| `memory_search` | 读 | 复用结构化过滤，但包含 `stale` / `orphan` 并返回 `status`，供助手检查失效摘要 |
| `memory_get` | 读 | 返回完整 Entry 与 Entry 结构定义 |
| `read_entities` | 读 | 实体索引，与搜索模型共用同一读取 |
| `read_hidden_floors` | 读 | 隐藏原文，与搜索模型共用同一读取（定义见 §4.3） |
| `memory_patch` | 写（确认） | 改 `s`、`kind` / `importance` / `when`、`t` / `e`、`entities`、`ext`，必须带 `expected_rev`，系统字段只读 |
| `memory_delete` | 写（二次确认） | 删除整个事件，取消插件自动隐藏并写来源墓碑；撤销时按来源重新隐藏并校验 |
| `memory_restore` | 写（二次确认） | 精确移除墓碑，不立即调模型 |
| `memory_resummarize` | 写（二次确认） | 单事件保留来源集合；区间重摘可重新按事件切分；带 `snapshot_token` |
| `memory_rebuild_all` | 写（二次确认） | dry_run 预览后重建有效条目，带 `snapshot_token`，失配先重绑 |
| `summary_config_get` | 读 | 返回配置、schema 与 rev |
| `summary_config_patch` | 写（确认） | 改开关、prompt、阈值与预算；必须带 `expected_rev`，`rev` 由插件写回时递增；prompt 的 dry_run 不写配置 |

坐标失配的 `stale` Entry 在手动重摘前也必须先按 §3.5 重新定位来源：每个来源在当前 `chat[]` 中唯一命中 `hash/role/npc` 才更新坐标并读取，缺失或多义时整次拒绝，不读旧坐标、不写半成品；`memory_resummarize` 保留来源集合的规则不豁免这一步。

Entry 的编辑面只含 `s`、`kind` / `importance` / `when`、`t` / `e`、`entities`、`ext`；`p` / `l` 写入时由 `entities` 投影，不可直接改。`id`、`batchId`、`sources`、`messageid`、`hash`、`hiddenByMemory`、`rev`、`role`、`npc`、`status` 都是系统字段，只对字段级工具只读；重摘、重建、删楼回滚由插件改写。

## 7. 边界

- 摘要、画像与原文可能含隐私；摘要只在检索/助手请求或召回降级注入中出现，不作为常驻上下文。
- 隐藏原文只进检索工具结果或命中后的注入，不另存、不跨聊天。
- 插件不改聊天文字（剥离召回标签除外）、不自动重编号、不把用户删掉的正文恢复出来。
- 与 ST 自带 Summarize 二选一；检测到同时开启只提示，不自动修改对方设置。
- Gateway 相关能力以 Gateway 仓库批准契约为准；本仓库不单方面新增字段、错误码或权限。

## 8. 实现归属与验证

- UI 侧负责标签捕获与剥离、`setExtensionPrompt` 注入、ST 事件监听、摘要面板与手动操作。
- 服务端侧负责凭据、固定上游与 secret 边界；网关字段不得扩散到 UI 或文档。
- 纯函数、validator 与状态机用 `node --test` + fixture 验证；Gateway 计数契约 stub、准确度、降级与插件缓存按 §5.9 覆盖。调度测试覆盖 95% 预计总输入触发、`compressionTargetTokens` 目标、512 单位四舍五入整楼保留、预算护栏自动少留楼、最新 1 楼保护、单楼超预算跳过与 5 批上限。新增 `ui/token/`、`ui/memory/` 时同步扩展 `npm run check`。
- 分词器是调度、选批、注入上限与硬窗口功能的前置闸门：Gateway 计数契约、准确度、降级、缓存与请求计数测试未通过前，相关功能保持不可用，不用粗估冒充精确计数放行。
- 测试不接真实 ST/网关；实现批需同步 AGENTS.md 的硬边界：两个 `chat_metadata` 命名空间、`extension_settings` 画像与四类模型调用。
- 验收门控：三篇文档的状态从「设计稿，未实现」改为「可用」前，必须在本地实机 ST 上跑通冒烟，并写下实际加载的版本号；未实测的版本不得写进文档或面板（AGENTS.md 第 8 条）。`node --test` 与 `npm run check` 通过只是前置，不等于验收。
- 冒烟范围：标签捕获与剥离（含切换、删除、回退 swipe 后不回灌）；压缩触发、批次收口与隐藏；删楼回滚与解隐；原生取消隐藏后的 `stale` 标记；召回的实体筛选、注入与清除；长期状态注入；摘要面板的手动操作。
- 所需模型的精确分词、检索授权或 `requestTokenBudget` 上限未就绪时，对应能力在面板显示为不可用；依赖它们的功能不标「可用」，召回按 `empty + consumed:true` 收口。
