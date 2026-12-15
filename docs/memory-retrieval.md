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
剧情楼   = 未隐藏（!is_system）且运行时未被 extra[symbols.ignore] 标记
非剧情楼 = 系统提示、工具调用结果、用户自己隐藏的楼
可检索   = 被有效 Entry 覆盖、且当前由插件隐藏
有效 Entry = status:ok，且所有来源 hiddenByMemory:true、当前 is_system、messageid/hash/role/npc 均匹配
```

- `messageid` 就是 ST 的 `mesid` / `chat[]` 下标，从 0 起；删除后楼层会重排。
- 隐藏通过 `hideChatMessageRange` 设置 `is_system`，不 splice、不改楼层号；消息对象移动时 `is_system` 随之保留。
- 插件只隐藏成功摘要覆盖的楼；用户手动点回可见的楼不参与检索。
- 原生取消隐藏不发事件，不能依赖即时通知。每次压缩前、召回注入前、打开摘要面板时扫描有效 Entry：发现 `hiddenByMemory:true` 但当前可见的来源，即将该事件标 `stale`，并解开该事件其余仍由插件隐藏的来源；同时核对 `status:'ok'` 的 `messageid/hash/role/npc`，位置失配的按 §3.5 第一条重定位。ST 的中部插入（`/sys at`、`/sendas at`、复制消息）与 `/delname` 不发 `MESSAGE_DELETED`，不能只等删楼事件。
- 面板「取消隐藏」走同一条扫描/失效规则；这些楼重新进入可见剧情与重摘流程。
- `symbols.ignore` 是 `Symbol.for('ignore')` 运行时标记，JSON 持久化会丢失，不得作为持久化可见性字段。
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

- `searching`：派单后到搜索结束，跨轮保留、不重复派单。结果落地时只接受当前 recall、`status:'searching'` 且 `requestId` / `epoch` 与派单时一致的结果；不一致或已进入终态只丢弃该结果，不触碰当前 recall。60 秒超时计时只在 `searching` 时生效，超时后到达的结果一律丢弃。一致时有命中 → `ready`，无命中 → `empty`，超时 → `timeout`。`ready` 在下一次带新用户消息的请求（`normal`）拼装时注入，注入后置 `consumed:true`；`swipe` / `continue` / `regenerate` 不消费，留到下一次用户消息。`empty` / `timeout` 说明后置 `consumed:true`。`consumed:true` 的记录保留到下一次派单或请求结束，供面板显示；新标签可替换 `consumed:true` 的旧 recall。聊天切换/加载或删楼回滚时，所有未消费的 recall（`searching` / `ready` / `empty` / `timeout`）一律转 `empty` 并置 `consumed:true`，旧 `requestId` 的结果一律丢弃。

- 一个事件可以覆盖多个楼层；`sources` 是事件的实际来源集合。
- `excluded` 是手动删除摘要后的墓碑，记录来源与 `batchId`，防止自动或手动回填立即重摘；编辑/swipe 后来源 hash 变化时删除对应墓碑（不是忽略）；`memory_rebuild_all` 与存量回填必须跳过 `excluded` 精确匹配的来源。
- 本文所有 `hash` 字段（来源、`excluded`、`failures`、`lastCompression`）统一按删除全部 `<!--apercus-recall-->` 标签及末尾未闭合尾段后的正文（UTF-8 字节）计算；剥离召回标签不改变 hash，不触发重定位、`stale` 或回滚。
- `failures` 最多 10 条，`kind` 为 `request_failed` / `invalid_output`，不存上游原始错误正文；`hashes` 与 `messageids` 一一对应，用于重试前核对楼层未变。
- 每个批次的区间与其末端 `messageid/hash` 由该批 Entry 来源推导；`lastCompression` 缓存来源区间在剧情中最靠后的一批，供删楼事件快速核对（不按 `batchId` 数值取“最近”）。
- 删楼提示只走 UI，不额外持久化；存储中不保存被删正文。
- `entities` 是每条事件各自写出的实体；`p` / `l` 不是模型输出的独立字段，写入时由它投影得到，读取与过滤仍用 `p` / `l`。
- 实体索引不单独存储，读取时由有效 Entry 的 `entities` 折叠：同名合并，别名归到统一叫法下，记类型、别名、首次与末次 `messageid`、出现的事件数；`type` 与 `note` 取最近一次出现的。Entry 被回滚、删除或标 `stale/orphan` 后索引随之变化，不需要单独回滚。

### 2.3 摘要配置（`SUMMARY_CONFIG_SCHEMA`，待拍板）

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["schema", "rev", "enabled", "prompt", "contextTokenBudget", "compressionTriggerRatio", "keepVisible", "maxInjectMessages", "maxInjectTokens"],
  "properties": {
    "schema": {"const": 1},
    "rev": {"type": "integer", "minimum": 1, "readOnly": true},
    "enabled": {"type": "boolean"},
    "prompt": {"type": "string", "minLength": 1, "maxLength": 12000},
    "contextTokenBudget": {"type": "integer", "minimum": 1024, "maximum": 262144},
    "compressionTriggerRatio": {"type": "number", "exclusiveMinimum": 0, "maximum": 1},
    "batchMaxTokens": {"type": "integer", "minimum": 512, "maximum": 262144},
    "keepVisible": {"type": "integer", "minimum": 1, "maximum": 1000},
    "maxInjectMessages": {"type": "integer", "minimum": 1, "maximum": 32},
    "maxInjectTokens": {"type": "integer", "minimum": 1, "maximum": 32000}
  }
}
```

默认 `compressionTriggerRatio = 0.9`、`keepVisible = 20`、`maxInjectMessages = 8`、`maxInjectTokens = 3000`；`batchMaxTokens` 未设置时等于 `contextTokenBudget`。`contextTokenBudget` 是用户配置的可见剧情预算，不等于模型上下文窗口，首次启用时必须填写。`batchMaxTokens` 是单次摘要请求的总预算，计入系统提示、画像、剧情输入与输出预留；实际选批不得使请求总量超过该预算。网关目录提供本次模型窗口数值后，摘要批次的实际可用预算还必须取 `batchMaxTokens` 与「窗口数值扣除系统提示、画像、输出预留等固定开销后可用于本批剧情的额度」的较小值；窗口来源未就绪时按配置预算执行，不伪造窗口，请求失败按 §6 暂停规则处理。`rev` 初始为 1，由插件在每次写回配置时递增；`rev` 为只读，patch 不得携带。

## 3. 摘要与压缩

### 3.1 触发与选批

每轮回复结束、删楼回滚与解隐完成后，先扫描有效 Entry 的可见性（见 §2.1），再估算当前可见剧情楼 token。达到 `contextTokenBudget × compressionTriggerRatio` 才启动压缩，低于阈值不调用模型。

- 以完整剧情楼为最小单位，把系统提示、画像与输出预留先计入 `batchMaxTokens`，加入下一栋会超预算时收口；每批楼数不固定。输出预留固定按 2048 token 计（取值待拍板），不按 schema 动态估算。固定开销已超预算时提示配置错误，不调用模型。
- 一轮最多处理 5 批；未到上限时连续处理，直到可见 token 低于阈值或没有更多合格楼层。到上限仍高于阈值就暂停，等下一次触发继续，面板显示剩余进度。
- 最近 `keepVisible` 条剧情楼不因新压缩隐藏；已压缩事件重摘成功后仍隐藏。
- 自动批次按 `messageid` 升序从最旧合格楼开始，跨过已覆盖、`excluded` 与最近 `keepVisible` 条未覆盖楼，不要求连续；每批按该顺序取楼直到预算收口。`stale` 事件按来源最小 messageid 升序优先，其次才是未覆盖楼；仅当本次扫描确认其全部来源仍在记录坐标且 hash/role/npc 匹配时才进入自动重摘，坐标失配的 stale 只能等用户确认重绑或手动重摘。单栋未覆盖楼超过 `batchMaxTokens - 固定开销` 时跳过该楼、不阻塞后续选批，面板提示调整预算，不得每轮收出空批。
- `stale` 事件按完整事件重摘：每个符合上条坐标条件的 stale 事件单独成批，走单事件重摘语义（保留 `id/batchId`、`rev` +1），优先于未覆盖楼，不与其他楼合并；`keepVisible` 不阻止已压缩事件恢复。单个 stale 事件自身超过 `batchMaxTokens` 时跳过该事件、不阻塞其他选批，面板提示调整预算或手动重摘。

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
- 请求带上当前实体索引的名称与别名，按最近出现排序并计入 `batchMaxTokens`；索引放不进本批预算时只带最近出现的部分，被省略的实体本批不参与归一；已有实体沿用统一叫法，确实新出现的才新建。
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

面板列出事件、来源楼、摘要、结构化字段、状态与操作，支持查看原文、编辑、重摘、删除、取消隐藏、校验、存量回填和失败重试。删除摘要必须二次确认，并写 `excluded` 墓碑；「已排除」可恢复索引。所有文本使用 `textContent`，长列表分页或虚拟化。存量回填复用 §3.1 选批规则，去掉阈值门槛但保留 `keepVisible`、5 批上限、`excluded` 跳过与 `failures` 暂停；只处理未覆盖楼，与 `memory_rebuild_all`（重建有效 Entry）区分。

## 4. 召回与检索

### 4.1 固定标签

```text
<!--apercus-recall-->
```

- 字面量固定，无 query、无缺口提示、无 payload。
- 只在当前输入所需的更早剧情不在上下文里时输出；标签后必须继续写正文。
- 可出现在正文任意位置；插件对累积正文全文精确 `includes` 匹配。第一次出现完整标签即派单，不等生成结束；派单标志按每次生成实例（`GENERATION_STARTED` 重置），swipe / continue 算新生成。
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
- 搜索模式及依赖模型读取的隐藏原文能力，只有取得本次所用模型经网关目录契约提供的上下文窗口数值后才能启用（字段名与形状由网关仓库定义；现行 `/models` 投影没有该值）。窗口来源未落地时保持不可用，不派发搜索请求、不注入猜测窗口下的工具结果，也不得用 32768 等固定常数替代；`contextTokenBudget` 是可见剧情预算，不能拿来充数。

### 4.3 工具定义（待拍板）

#### `read_summaries`

不分页，一次返回全部命中事件；过滤条件全部可选，由模型自选组合。

| 项 | 值 |
|---|---|
| 参数 | `people?`、`places?`、`tags?`、`kind?`、`min_importance?`、`role?`、`q?`、`messageid_from?`、`messageid_to?`、`order?`（desc/asc） |
| 返回 | `{items:[{id,messageids,rev,sources:[{messageid,role,npc?}],s,kind,importance,when,t,e,entities,p,l,ext}],total}` |
| 过滤 | 多个条件同时成立才命中，同一条件的多个值任一命中。`people/places` 匹配统一叫法或任一别名；`tags`、`kind` 原文精确匹配；`min_importance` 取 `normal` / `major` / `core`，命中不低于该等级的事件；`q` 在 `s`、`t`、`when`、实体名与别名（含 `item` / `other`）里做子串匹配（忽略大小写）；事件任一来源落在楼层区间即命中 |
| 排序 | 默认按事件最大 messageid 降序 |
| 边界 | 只返回有效 Entry；工具不做语义排序。不设条数或字符上限，唯一约束是结果要装得进本次搜索请求：按 token 估算超过本次搜索请求剩余额度时不截断，整体返回 `{error:"too_large",total,counts:{entities,tags,kinds}}`；`counts` 是命中集合里各实体、标签、事件类型的事件数，模型加过滤后再调一次；`counts` 也受同一剩余额度约束，连它都放不下时只返回 `{error:"too_large",total}`。剩余额度的总量只取本次所用模型经网关目录契约提供的上下文窗口数值（待拍板，字段名与形状由网关仓库定义；现行 `/models` 投影无此字段，不得单方面新增或用固定常数猜测）。来源不可用时按 §4.2 的启用门槛保持不可用、不派单；来源可用时从窗口数值中扣除系统提示、用户消息快照、工具定义、输出预留，以及本轮已回传的 tool_calls 与 tool 结果 |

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

- `ready`：下一次带新用户消息的请求（`normal`）拼装时先复核 `recall.epoch === apercus_memory.epoch`，不等则丢弃并置 `empty + consumed`；再重新核对有效 Entry，命中事件全部来源优先注入，再按预算加邻楼：每个来源前后各 1 楼（取值待拍板）、按距离升序整楼准入。
- 注入通道固定为 `setExtensionPrompt`，key `apercus_recall`，位置 `IN_CHAT`、role `system`、depth 4（取值待拍板），排在状态块之前：只在 `normal`（带新用户消息）拼装时设置并消费；`swipe` / `continue` / `regenerate` 不设置、不消费；`quiet`（自动标题、翻译、向量化等）与 `impersonate` 不设置、不消费。`GENERATION_ENDED` / `GENERATION_STOPPED` / 生成失败后清除；若结束事件未触发，在下一次请求拼装前先清除残留再重设。不写 `mes` / `extra.display_text`、不落盘、不改 `chat_metadata`，也不与长期状态的 `apercus_state_<avatar>` 混用。
- 注入上限取 `maxInjectMessages` / `maxInjectTokens`，默认 8 条消息 / 3000 token；事件来源放不下就整事件放弃，不注入半截，改为注入该事件的 `s` 作为降级结果，摘要文本计入同一注入预算；`s` 也放不下则丢弃该事件，全部事件都被丢弃时 recall 置 `empty` 并置 `consumed:true`。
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
- dry run 不得清除派单标志、启动检索或写 recall。

## 5. Token 估算

Token 为压缩触发与注入预算服务，不拥有摘要 schema。

### 5.1 计数口径

- 当前占用：世界书、预设与上下文的 token，不含玩家即将输入的内容。
- 下一次预估：当前占用加输入框草稿。
- 记忆压缩使用「可见剧情楼」口径：排除隐藏楼、系统提示、工具结果与运行时 `symbols.ignore` 标记（不持久化）。

### 5.2 计数路径

1. 插件连接是 Gateway 且接口可用：网关分词。
2. 否则：酒馆本地 tokenizer 端点（按 family 的 `/api/tokenizers/<family>/encode`，或 `/api/tokenizers/openai/count`）。
3. 前两档不可用：UTF-8 字节数 ÷ 3.35。

准确度分为 `exact` / `approx` / `rough`，必须原样显示，不能把近似值标成精确。酒馆按模型名猜分词器，认不出会退回 cl100k；插件维护模型家族对照表，未知型号标近似或粗估。

### 5.3 与记忆模块的接口（待拍板）

```text
countMessageTokens(messages, { model, source })
  -> { counts: Map<messageid, number>, total, accuracy, tokenizer }

estimateVisibleStoryTokens(messages, { model, source })
  -> { total, accuracy }
```

`messages` 是只读数据视图，至少含 `messageid`、`text`、`is_system`、`extra[symbols]`。记忆模块据此做阈值判断、选批和注入截断，不自行实现第二套分词。

### 5.4 外部依赖

网关分词接口仍以 Gateway 仓库契约为准，本仓库不定义端点或字段。首版可先用酒馆本地分词与字节估算推进；网关精确计数、检索用途授权、常驻回忆规则和模型上下文窗口来源未落地前，相关能力不得假装可用。窗口来源缺口不能用固定常数或 `contextTokenBudget` 填补。

摘要请求还依赖上游的结构化输出能力：支持 `response_format: json_schema`（或等价函数调用约束）时按 `SUMMARY_EVENT_SCHEMA` 约束；不支持时退化为 prompt 内嵌 schema + 本地校验 + 一次重试。该能力未确认前不得假定结构化输出可用。

### 5.5 调用与成本边界

- 压缩：每批 1 次摘要请求；失败自动重试 1 次，单批最多 2 次。每轮最多 5 批，即每轮最多 10 次请求；到上限仍高于阈值时暂停，下一次触发继续。批次数由 token 预算决定，不设固定楼数。
- 实体与事件标签：`entities` 与 `kind` / `importance` / `when` 都随摘要在同一次请求里写出，不单独调用；实体索引随下一批压缩请求带回模型。
- 召回：每次 recall 最多 5 轮生成请求、5 次工具调用，不重试；最坏 5 次请求。
- 状态：每个角色每次触发 1 次分析请求；画像浅度/深度各 1 次。
- 检索依赖网关工具调用权益与本次模型的上下文窗口来源（§4.2）；任一缺失时按 `empty` 并置 `consumed:true`，不派单、不降级为全量摘要注入，也不伪造成功。
- 超预算或额度不足：压缩暂停并保留失败；召回 `empty`；状态不推进 cursor。
- 面板显示调用次数与 token 估算；不新增自动扩容或隐性重试。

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
- 纯函数、validator 与状态机用 `node --test` + fixture 验证；新增 `ui/token/`、`ui/memory/` 时同步扩展 `npm run check`。
- 测试不接真实 ST/网关；实现批需同步 AGENTS.md 的硬边界：两个 `chat_metadata` 命名空间、`extension_settings` 画像与四类模型调用。
- 验收门控：三篇文档的状态从「设计稿，未实现」改为「可用」前，必须在本地实机 ST 上跑通冒烟，并写下实际加载的版本号；未实测的版本不得写进文档或面板（AGENTS.md 第 8 条）。`node --test` 与 `npm run check` 通过只是前置，不等于验收。
- 冒烟范围：标签捕获与剥离（含切换、删除、回退 swipe 后不回灌）；压缩触发、批次收口与隐藏；删楼回滚与解隐；原生取消隐藏后的 `stale` 标记；召回的实体筛选、注入与清除；长期状态注入；摘要面板的手动操作。
- 网关分词、检索授权或本次模型上下文窗口来源未就绪时，对应能力在面板显示为不可用；依赖它们的功能不标「可用」，召回按 `empty + consumed:true` 收口。
