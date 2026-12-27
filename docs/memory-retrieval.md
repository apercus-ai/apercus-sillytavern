# 记忆检索 — 框架设计

**状态：V1 设计稿，未实现。** 本文只定义记忆检索的框架、数据与协议，不含实现代码。
**待拍板：** 本文已无待拍板小节；已收口的 V1 字段、预算与搜索工具不得再按旧稿实现。
**范围：** 事件摘要、token 压缩、删楼回滚、固定标签召回、搜索工具与原文注入。长期状态与画像见 `long-term-state.md`，助手见 `memory-assistant.md`。

## 1. 目标

把旧剧情压成**事件粒度**的结构化摘要并隐藏原文；当前输入需要的更早剧情不在上下文里时，正文模型输出固定标签，插件并发启动搜索模型，通过真实工具调用读摘要（含内联 `entities`），命中摘要 id 后由脚本按来源注入原文。

摘要不作为常驻上下文进入酒馆请求；只在召回命中时注入该事件的 `s`：完整原文放不下时降级，或该事件排在原文事件之后（一次最多 3 个事件注入原文，见 §4.5）。检索只使用插件连接（网关），不做向量化，不在本地做语义排序。

## 2. 数据模型

### 2.1 剧情楼与可见性

```text
剧情楼   = 未隐藏（!is_system）且运行时未被 extra[Symbol.for('ignore')] 标记
非剧情楼 = 系统提示、工具调用结果、用户自己隐藏的楼
楼层数法 = 一楼是 chat 数组里的一条消息，开场白算第 1 楼；按数量取楼或判断够不够数一律按位置差算，
           中间每条都算（不分角色、是否为空、是否隐藏，含被本插件压缩隐藏的）；用户自己隐藏的楼占楼号但状态分析不读其内容
可检索   = 被有效 Entry 覆盖、且当前由插件隐藏
有效 Entry = status:ok，且所有来源 hiddenByMemory:true、当前 is_system、messageid/hash/role 均匹配
```

- `messageid` 就是 ST 的 `mesid` / `chat[]` 下标，从 0 起；删除后楼层会重排。
- 隐藏通过 `hideChatMessageRange` 设置 `is_system`，不 splice、不改楼层号；消息对象移动时 `is_system` 随之保留。
- 插件只隐藏成功摘要覆盖的楼；用户手动点回可见的楼不参与检索。
- 原生取消隐藏不发事件，不能依赖即时通知。每次压缩前、召回注入前、打开摘要面板时扫描有效 Entry：发现 `hiddenByMemory:true` 但当前可见的来源，即将该事件标 `stale`，写 `excluded` 墓碑，并解开该事件其余仍由插件隐藏的来源；同时核对 `status:'ok'` 的 `messageid/hash/role`，位置失配的按 §3.5 第一条重定位。ST 的中部插入（`/sys at`、`/sendas at`、复制消息）与 `/delname` 不发 `MESSAGE_DELETED`，不能只等删楼事件。
- 面板「取消隐藏」走同一条扫描/失效规则；这些楼重新进入可见剧情与重摘流程。
- `extra[Symbol.for('ignore')]` 是 ST 1.17.0 的 `IGNORE_SYMBOL` 运行时标记，JSON 持久化会丢失，不得作为持久化可见性字段；分词器本身不过滤它，过滤发生在 prompt 组装阶段。
- 每个来源记录 `hiddenByMemory`，用于区分插件自动隐藏与用户自己隐藏；每个批次的隐藏区间由该批 Entry 来源的最小/最大 messageid 确定。
- ST 最终发送给模型的消息角色只有 `user` / `assistant` / `system`；群聊中的具体角色名不是稳定 role，不能从 ST 的角色卡身份推断 `npc`。摘要来源只记录 `role`，角色身份由摘要模型从正文与 `entities` 中提取。
- 角色改名或合并不改写摘要来源；`entities` 的统一叫法由后续重摘或助手编辑维护。

### 2.2 存储

```text
chat_metadata.apercus_memory = {
  schema: 1,
  epoch: number,              // 异步结果护栏：聊天切换/加载与删楼回滚时 +1
  nextBatchId: number,        // 下一个可用批次号，初始 1，单调递增、不复用
  entries: [ Entry ],
  excluded: [ { messageid, hash, batchId, at } ],
  failures: [ { id, at, kind, messageids, hashes } ],
  recall: Recall | null,
  characters: [ { id, name, aliases, alwaysInject } ],   // 人物名册，见 §2.2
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
    hiddenByMemory: boolean
  }],
  rev: number,
  s: string,                  // 综合短摘要
  entities: [{
    name: string,              // 统一叫法，必要时带限定语
    type: 'character' | 'object' | 'other',
    aliases?: string[]         // 别名、昵称、头衔、译名、化名、伪装身份
  }],
  status: 'ok' | 'stale' | 'orphan'
}

Recall {
  status: 'searching' | 'ready' | 'empty',
  requestId: string,          // 本次派单实例；结果落地必须与当前 recall 相同
  epoch: number,              // 派单时的 chat epoch
  matches: [{ id, sources: [{ messageid, hash }] }],
  consumed: boolean
}
```

- `searching`：派单后到搜索结束，跨轮保留、不重复派单。结果落地时只接受当前 recall、`status:'searching'` 且 `requestId` / `epoch` 与派单时一致的结果；不一致或已进入终态只丢弃该结果，不触碰当前 recall。插件不设自己的搜索超时（与 `/plan` 相同）；请求失败（含运行时或网络层超时、非成功响应）按 §4.4 第 7 条归 `empty`。一致时有命中 → `ready`，无命中 → `empty`。`ready` 在下一次实际新增用户消息且已进入请求拼装的生成中注入，注入后置 `consumed:true`；是否新增用户消息按 `GENERATION_STARTED` 与 `MESSAGE_SENT` 共同判定，不把 `normal` 字符串当作充分条件。`swipe` / `continue` / `regenerate` 不消费 `ready`，但不得继承上一轮遗留的召回注入块。`empty` 说明后置 `consumed:true`。`consumed:true` 的记录保留到下一次派单或请求结束，供面板显示；新标签可替换 `consumed:true` 的旧 recall。聊天切换/加载或删楼回滚时，所有未消费的 recall（`searching` / `ready` / `empty`）一律转 `empty` 并置 `consumed:true`，旧 `requestId` 的结果一律丢弃。

- 一个事件可以覆盖多个楼层；`sources` 是事件的实际来源集合，同一 Entry 内 `messageid` 不得重复。
- `excluded` 不是一项独立功能，没有「排除」按钮：用户在摘要面板取消隐藏某条摘要的来源楼后，插件记下这些来源与 `batchId`，防止自动压缩与存量回填立刻把它们重新摘要、隐藏；编辑/swipe 后来源 hash 变化时删除对应墓碑（不是忽略）；存量回填必须跳过 `excluded` 精确匹配的来源；用户手动重摘该压缩区间时不受它限制，成功后清除对应墓碑。插件不提供直接删除摘要的入口；摘要随来源删除而回滚，或由重摘替换。
- 本文所有 `hash` 字段（来源、`excluded`、`failures`、`lastCompression`）统一按删除全部 `<!--apercus-recall-->` 标签及末尾未闭合尾段后的正文（UTF-8 字节）计算；剥离召回标签不改变 hash，不触发重定位、`stale` 或回滚。
- `failures` 最多 10 条，`kind` 为 `request_failed` / `invalid_output`，不存上游原始错误正文；`hashes` 与 `messageids` 一一对应，用于重试前核对楼层未变。
- 每个批次的区间与其末端 `messageid/hash` 由该批 Entry 来源推导；`lastCompression` 缓存来源区间在剧情中最靠后的一批，供删楼事件快速核对（不按 `batchId` 数值取“最近”）。
- 删楼提示只走 UI，不额外持久化；存储中不保存被删正文。
- `entities` 与 `s` 一起结构化存在每条 Entry 中，是检索模型判断事件相关性的依据；不单独维护实体表或实体 id 层。实体类型只允许 `character` / `object` / `other`：角色、具体物品、其他值得跨事件追踪的对象；地点不作为实体，避免“电影院”这类统称把不同事件串在一起。实体只存 `name` / `type` / 可选 `aliases`，说明文字由摘要 `s` 承担。实体名应能唯一指认，必要时带限定语；不抽裸统称，不做模糊合并。
- 人物名册 `characters[]` 是共享数据，一行一个剧情角色 `{ id, name, aliases, alwaysInject }`，按角色存储、不由 Entry 折叠得出；召回搜索与长期状态读它；摘要请求不读它，摘要照旧用自己的实体索引。Entry 的 `entities` 只存名字与别称，不存名册 id，角色合并后也不改写旧 Entry。
- 实体索引不单独存储，读取时由有效 Entry 的 `entities` 折叠（人物名册不在此列，单独存储）：只按统一叫法或别名做精确匹配，有歧义时不合并；记类型、别名、首次与末次 `messageid`、出现的事件数。Entry 被回滚、替换或标 `stale/orphan` 后索引随之变化，不需要单独回滚。
- 持久化入口：`apercus_memory` 与 `apercus_state` 的所有写回统一经插件 `POST /memory/metadata`（`api.md` plugin-3.7，ST 用户＋严格同源，不要求网关已授权）；写者只提交要替换的命名空间（`patch` 恰好含二者中至少一个，值为对象，整命名空间替换、不递归 merge）。写 `apercus_memory` / `apercus_state` 时不得经 ST `saveMetadata` / `saveChat` 或插件其他路由写聊天文件；本入口只约束这两个命名空间的写回，隐藏与标签剥离仍可经 ST 保存消息。`expectedIntegrity` 与 `patch` 必须同时从同一份命名空间快照捕获，不得用最新 `integrity` 配旧 `patch`；刷新 token 或重读命名空间后必须重算 `patch`，否则按 409 `metadata_conflict` 丢弃并重载。磁盘 `integrity` 缺失 / 空时仅当 `initialize:true`、`expectedIntegrity` 为非空字符串，且目标 header 中 `apercus_memory` 与 `apercus_state` 均缺失或为空对象（`{}`）时允许引导（任一命名空间非空或不是缺失 / 空对象 → 409 `metadata_conflict`，禁止覆盖既有无 slug 命名空间），服务端仍生成并写回新 UUID；服务端不能验证 `expectedIntegrity` 是否来自 ST 内存，不宣称验证内存 provenance；信任边界是严格同源已认证调用方在 ST 用户边界内受信、由写者遵守规则。引导成功后磁盘已有新 slug，后续携带旧内存 slug 的并发写按 409 冲突处理。写者规则（客户端规则，服务端不验证 provenance）：本聊天尚无本路由返回 slug 时恒发 `initialize:true`（磁盘 `integrity` 非空时仍严格比较，不会绕过）；已有本路由返回 slug 后发 `initialize:false`。写者发起时同时捕获 `target` 与当前聊天加载 epoch；仅当响应 200 且当前 `target` / epoch 仍匹配时，才在同一个原子提交中更新 ST 内存中本次 `patch` 对应的 `apercus_memory` / `apercus_state` 命名空间（一个或两个）与 `chat_metadata.integrity`；`target` / epoch 不匹配时丢弃响应，失败不改内存。409 `metadata_conflict` 只在当前聊天目标与加载 epoch 仍匹配发起时捕获值时重新载入该当前聊天，不自动重试，其他错误不得当成功。画像仍写 `extension_settings.apercus_state_profile`，不经过该路由。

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
    "contextTokenBudget": {"type": "integer", "minimum": 1024, "maximum": 262144, "default": 63000},
    "requestTokenBudget": {"type": "integer", "minimum": 1024, "maximum": 262144, "default": 70000},
    "compressionTriggerRatio": {"type": "number", "exclusiveMinimum": 0, "maximum": 1, "default": 0.95},
    "compressionTargetTokens": {"type": "integer", "minimum": 1024, "maximum": 262144, "default": 40000},
    "maxInjectMessages": {"type": "integer", "minimum": 1, "maximum": 32, "default": 16},
    "maxInjectTokens": {"type": "integer", "minimum": 1, "maximum": 32000, "default": 24000}
  }
}
```

默认 `enabled = false`、`contextTokenBudget = 63000`、`requestTokenBudget = 70000`、`compressionTriggerRatio = 0.95`、`compressionTargetTokens = 40000`、`maxInjectMessages = 16`、`maxInjectTokens = 24000`。`compressionTriggerRatio` 用户可调，默认 0.95。

`maxInjectMessages` 是一次召回最多注入的原文楼层数，默认 16，不是最多召回 16 个事件。一次召回最多 3 个事件注入原文：按模型给出的顺序取前 3 个，第 4 个起只注入该事件的摘要 `s`，不取原文。命中事件的完整来源优先，全部放得下才继续加邻楼；邻楼与来源合计也不得超过该上限（默认 16 楼）。某个事件的完整来源超过条数或 token 上限时，整事件改用摘要 `s`，此时该事件的摘要块按 1 条计入 `maxInjectMessages`；摘要也放不下才丢弃。`maxInjectTokens` 是召回注入的 token 硬上限，不是每轮固定预留；实际 `recallReserveTokens` 按当前召回状态动态取得：`ready` 时为选中事件在当前剩余空间内可完整注入的计划量（模型顺序前 3 个事件原文优先，放不下时降级为 `s`；第 4 个起只用 `s`），`searching` / `empty` / 无召回时为 0，避免搜索期间按不确定的满额上限过度压缩 history。默认总输入预算 63,000 在 59,850 token 触发压缩；触发额度包含预设、世界书、系统提示等固定注入、可见 chat history、动态召回预留与草稿。`compressionTargetTokens` 是压缩后的总输入目标，默认 40,000；包含固定注入、保留的可见 chat history、动态召回预留与草稿余量，只压缩 history，固定注入不变。history 目标为 `max(0, compressionTargetTokens - fixedTokens - recallReserveTokens - draftTokens)`。每楼约 3,000 token 时，固定注入 30k、召回预留 3k、目标 40k 约保留 2 楼，固定注入 20k、召回预留 3k、目标 40k 约保留 5–6 楼；若召回按 24k 上限预留，则固定注入 30k 或 20k 时目标都已无法容纳 history（仍至少保留最新 1 楼），但 `ready` 通常只按实际计划量预留，不会长期占满 24k。楼数只是近似结果，不是固定设置。与 Gateway 当前 80,000 token 的 2× 输入惩罚线相比，默认触发额度 59,850 留出约 20,150 token 余量；配置面板提醒该阈值，但是否踩线仍取决于实际固定注入。`compressionTargetTokens` 由用户设置，实际保留按整楼与 512 单位四舍五入收口。`contextTokenBudget` 是用户配置的正文请求输入预算，不等于 `requestTokenBudget`，也不是模型真实窗口；它包含固定注入、可见 history 与动态召回预留，首次启用时可带默认值。召回临时注入按 §4.5 的动态上限处理。`requestTokenBudget` 是摘要、搜索、工具与状态分析等后台模型请求的单次总上限，默认 70,000，用户可在插件设置中修改；它不等于剧情预算，也不是模型真实窗口，不读取或修改 ST 的上下文设置。摘要每批同样使用该上限，系统提示、画像、实体索引、剧情输入、工具定义与输出预留都计入其中，不另设批次预算。默认 70,000 已包含输出预留，使单次后台请求总量低于 Gateway 当前 80,000 token 的 2× 输入惩罚线；装不下时拆批，不默认用 2× 计费换少分批。用户可自行调高，但达到 80,000 输入可能触发 2×，达到 150,000 输入会触发 50×。`requestTokenBudget` 缺失或非法时按不可用处理，不伪造上限；最终准入须满足 §5.5 的计数准确度要求，请求计数不可用时按 §5.5 暂停，请求失败按 §6 暂停规则处理。`rev` 初始为 1，由插件在每次写回配置时递增；`rev` 为只读，patch 不得携带。

## 3. 摘要与压缩

### 3.1 触发与选批

每条实际写入聊天的回复（`MESSAGE_RECEIVED` / `CHARACTER_MESSAGE_RENDERED`）后，以及删楼回滚与解隐完成后，先扫描有效 Entry 的可见性（见 §2.1），再估算当前可见剧情楼 token；`quiet`、`impersonate` 与 dry run 不写入剧情回复，不触发压缩。插件从上一轮最终请求快照取得固定注入 `fixedTokens`：Chat Completions 以 `CHAT_COMPLETION_SETTINGS_READY` 的最终请求视图及随后的可信 `apercus` usage 为锚点，`CHAT_COMPLETION_PROMPT_READY` / `GENERATE_AFTER_DATA` 只用于预览；Text Completion 使用 `GENERATE_AFTER_COMBINE_PROMPTS`。`fixedTokens = 请求输入总数 - 可见 history token - 临时召回 token`，包含预设、世界书、系统提示、工具、其他扩展注入与消息封装；只有同聊天、同模型、同 tokenizer、同请求快照且属于 §5.6 允许配对的 fixed/history 分项才可相减。下一轮预计输入为 `fixedTokens + 当前可见 history + recallReserveTokens + draftTokens`；`recallReserveTokens` 按 §2.3 的召回状态动态计算，`draftTokens` 取输入框当前草稿的计数，草稿为空时固定预留 512 token。达到 `contextTokenBudget × compressionTriggerRatio` 才启动压缩，低于阈值不调用模型。压缩时从最新剧情楼往旧累加，每加入一栋就将 `fixedTokens + 累计保留 history + recallReserveTokens + draftTokens` 按 512 为单位四舍五入：四舍五入后不高于 `compressionTargetTokens` 就继续尝试更旧楼，高于目标时刚加入的这栋就是压缩边界，压它及更旧的合格楼，已经留好的更新楼不动。`compressionTargetTokens` 默认 40,000，是总输入目标；等价的 history 目标为 `max(0, compressionTargetTokens - fixedTokens - recallReserveTokens - draftTokens)`。至少保留最新 1 楼，不为达标拆楼或反向隐藏更新楼层；固定注入、召回与草稿本身已超过目标时提示无法仅靠压缩 history 达标。`fixedTokens + recallReserveTokens + draftTokens >= contextTokenBudget × compressionTriggerRatio` 时提示“固定注入、召回与草稿已占满触发预算”，继续压缩 history 也无法降低固定注入；配置面板在 `contextTokenBudget` 附近提醒 Gateway 当前 80,000 token 输入触发 2× 计费。

- 触发判断、保留边界、选批、批次收口与暂停全部由脚本完成；AI 只接收脚本选定的楼层并生成结构化摘要，不决定压缩比例或保留范围。所谓“全部楼层”是本轮选中的合格楼层，仍须按单次 `requestTokenBudget` 上限分批，不能无预算一次全塞。
- 以完整剧情楼为最小单位，把系统提示、画像与输出预留先计入 `requestTokenBudget`，加入下一栋会超预算时收口；每批楼数不固定。输出预留固定按 2048 token 计，计入 `requestTokenBudget`，不按 schema 动态估算，也不另设配置项。固定开销已超预算时提示配置错误，不调用模型。
- 一轮最多处理 5 批；未到上限时连续处理，直到压缩后总输入达到 `compressionTargetTokens` 目标、只剩最新 1 楼或没有更多合格楼层。到上限仍未达目标就暂停，等下一次触发继续，面板显示剩余进度。
- 最新 1 楼始终保留；已压缩事件重摘成功后仍隐藏。
- 自动批次按 `messageid` 升序从最旧合格楼开始，跨过已覆盖与 `excluded`，不要求连续；每批按该顺序取楼直到预算收口，最新 1 楼不进入自动批次。`stale` 事件按来源最小 messageid 升序优先，其次才是未覆盖楼；仅当本次扫描确认其全部来源仍在记录坐标且 hash/role 匹配时才进入自动重摘，坐标失配的 stale 只能等用户确认重绑或手动重摘。单栋未覆盖楼超过「`requestTokenBudget` 扣除固定开销后的额度」时跳过该楼、不阻塞后续选批，面板提示调整预算，不得每轮收出空批。
- `stale` 事件按完整事件重摘：每个符合上条坐标条件的 stale 事件单独成批，走单事件重摘语义（保留 `id/batchId`、`rev` +1），优先于未覆盖楼，不与其他楼合并；最新 1 楼保护不阻止已压缩事件恢复。单个 stale 事件自身超过本批可用额度时跳过该事件、不阻塞其他选批，面板提示调整预算或手动重摘。

### 3.2 摘要协议（V1）

输入元数据：

```text
{"messageid":43,"role":"user","text":"..."}
{"messageid":44,"role":"assistant","text":"..."}
{"messageid":45,"role":"assistant","text":"..."}
```

输出事件（顶层必须是 JSON 数组，只有一个事件时也用数组）：

```json
[
  {
    "messageids": [43, 44, 45],
    "s": "一句话事件摘要",
    "entities": [
      {"name": "Seraphina", "type": "character", "aliases": ["塞拉菲娜"]}
    ]
  }
]
```

`SUMMARY_EVENT_SCHEMA`：

```json
{
  "type": "array",
  "minItems": 1,
  "items": {
    "type": "object",
    "additionalProperties": false,
    "required": ["messageids", "s", "entities"],
    "properties": {
      "messageids": {
        "type": "array",
        "minItems": 1,
        "uniqueItems": true,
        "items": {"type": "integer", "minimum": 0}
      },
      "s": {"type": "string", "minLength": 1, "maxLength": 200},
      "entities": {
        "type": "array",
        "maxItems": 8,
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": ["name", "type"],
          "properties": {
            "name": {"type": "string", "minLength": 1, "maxLength": 32},
            "type": {"enum": ["character", "object", "other"]},
            "aliases": {
              "type": "array",
              "uniqueItems": true,
              "items": {"type": "string", "minLength": 1, "maxLength": 8}
            }
          }
        }
      },
      "roster": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": ["op"],
          "properties": {
            "op": {"enum": ["new", "alias", "merge"]},
            "name": {"type": "string"},
            "aliases": {"type": "array", "items": {"type": "string"}},
            "alias": {"type": "string"},
            "from": {"type": "string"},
            "into": {"type": "string"}
          }
        }
      }
    }
  }
}
```

#### 默认摘要提示词（V1）

Schema 负责格式校验；提示词只负责“什么值得记、怎么记得有用”。插件在支持结构化输出时通过 `response_format` 下发 `SUMMARY_EVENT_SCHEMA`，不支持时把同一 schema 嵌入系统提示；下面这段内容提示词不包含 schema 副本。

```text
你是互动叙事小说的剧情记忆压缩器。你的输出不会直接展示给玩家，也不会替代原文；它会被另一个检索模型用来判断哪些旧剧情与当前问题相关，然后由插件找回原文。因此摘要必须具体、自包含、便于语义检索。

输入说明：
- messages 是按时间顺序排列的剧情楼层，每条包含 messageid、role、text。
- role 只区分 user / assistant，不代表具体角色名。用户消息可能包含用户的选择或行动，助手消息可能包含角色动作、对话或旁白。
- existing_entities 是当前实体索引里的名称与别名（人物、物品、其他都带），用于保持一致。
- profile_baseline 是摘要画像（`summaryProfile`）的 `text`，只影响摘要侧重点，不能补成剧情事实；为空时省略，不用分析画像顶替。

输出结构由 SUMMARY_EVENT_SCHEMA 约束，你只需要决定每个字段写什么。

事件切分：
- 一个事件应当有明确的剧情动作、决定、揭示、冲突、关系变化或物品变化。
- 同一事件的延续即使跨多条消息也应合并；出现明显转折、新目标、场景结束或无关段落时可以拆分。
- 不要机械逐楼生成一条，也不要把无关内容硬合并。
- 每条输入消息必须且只能归属于一个事件，不重不漏。

messageids：
- 填写这条事件实际覆盖的输入楼层。

s：
- 用“谁 + 对谁/何物 + 做了什么 + 结果/新状态 + 谁知道或不知道 + 未决事项”来写，保持因果和事件顺序。
- 摘要要像检索锚点：具体人名、物品名、组织名、动作和结果优先，少用代词，少写抒情。
- 必须自包含，脱离上下文也能看懂；不要写“他继续之前的事”这类依赖前文的表达。
- 保留人名、别名、物品名、数字、承诺或约定的原词；地点可以写进 s 帮助定位，但不要抽成地点实体。
- 保留会影响后续剧情的事实，例如决定、约定、承诺、交易、揭示、冲突、伤势、物品归属、角色关系变化。
- “知情状态”也是事实：谁知道了秘密、谁仍不知道、谁把某物交给了谁；原文明确写出时才记。
- 只写本事件新发生或发生变化的事实；未变化的背景不要复述，但摘要仍须脱离上下文可读。
- 只写原文明确发生的内容，不推断动机、心理或后续，不补背景，不把偏好基线当剧情事实。
- 不写作者评价、写作建议、楼层号、token 或“本段摘要”等元话。
- 不超过 200 字，使用原文的主要语言。

entities：
- 抽取这条事件里值得跨事件追踪的稳定对象，没有则为空数组；不要把所有名词都抽成实体。
- character：人物、生物、AI、幽灵等稳定角色。
- object：具体、可持续追踪的实体物品。
- other：其他值得跨事件追踪的对象，例如组织、家族、特定概念。
- 不抽地点、动作、情绪、时间或裸统称。
- name 写正式名字，只写一个称呼；要加限定语就直接写进名字，如「铁匠王老板」，不用括号、顿号或斜杠。
- aliases 写原文里对同一个对象的其他叫法：别称、昵称、头衔、译名、化名、伪装身份，一项一个，数量不限；只有当前原文里只指这一个角色的叫法才算，「老板」「大哥」这类谁都能叫的不算。没有就不写。
- 人物名册里已有相同名字或别名时，复用统一叫法，不新建近名实体；无法确认是同一对象时不要强行合并。
- 不为实体写 note 或描述，说明文字放在 s 里。

摘要正反例：
- 不好：“两人关系恶化，发生了冲突。” 这句话放在很多事件上都成立，找不回具体是哪一次。
- 好：“Seraphina 发现用户拿走了旧钥匙，愤怒离开，并约定午夜在剧院门口对峙。” 人物、动作、结果和后续约定都具体。
```

输入侧额外提供两类上下文，均不作为剧情消息：

- `existing_entities`：当前实体索引的名称与别名，用于统一叫法与别名；按最近出现排序并计入 `requestTokenBudget`，放不进预算时带最近的一部分。
- `profile_baseline`：摘要画像 `summaryProfile` 的 `text`，只影响摘要侧重点，不能补成剧情事实；为空时省略，不带分析画像 `analysisProfile`。

规则：

- 按事件切分，不机械逐楼摘要；一个事件可跨楼。
- 所有输入 `messageid` 必须且只能出现在一个事件里，不重不漏。
- 顶层是 JSON 数组，元素是事件对象；不允许多层嵌套。
- 上游支持 `response_format: json_schema` 时，把事件与实体的 schema 一并下发；不支持或拒绝数组根时在 prompt 内嵌同一份 schema，靠本地校验与一次重试兜底。
- 事件的输出 schema（`SUMMARY_EVENT_SCHEMA`）由插件内置，按本节字段与上限以及 §2.2 的 `entities` 定义生成；根是事件数组。支持结构化输出时通过 `response_format` 下发，否则由插件内嵌到请求的系统提示，不取自用户可改的 `prompt`；上游 `response_format` 只接受对象根或拒绝数组根时，按不支持结构化输出处理，改走 prompt 内嵌同一 schema + 本地校验，不做对象包装；数组根被拒占用本批唯一一次自动重试（fallback 请求即重试），再失败写 `failures`、不追加。能力探测结果按连接缓存。
- `s` 不超过 200 字；`entities` 每事件最多 8 个，`name` 不超过 32 字，`aliases` 数量不设上限、每个不超过 8 字。`name` 与每个别名都只能是一个称呼：含顿号、逗号、斜杠、分号或括号的判不合格，由本地校验把关（错误码沿用 `entity_name_invalid` / `entity_alias_invalid`），不在下发的 schema 里加 `pattern`。
- 只记录实际出现的内容，不推断、不补背景。
- 请求带上当前实体索引的名称与别名，按最近出现排序并计入 `requestTokenBudget`；索引放不进本批预算时只带最近出现的部分，被省略的实体本批不参与归一；已有实体沿用统一叫法，确实新出现的才新建。这一部分照旧，不因人物名册改动：摘要请求不带名册，长期状态与摘要不要求完全同步。要不要把一个人物放进名册由摘要模型自己判断（分析侧只给它要记状态的人物报名册），因此名册里可以有只有条目、没有状态块的人物。
- 「名册改动」是事件对象上的可选 `roster` 数组，挂在它所写的那一条事件上，与状态分析输出同一 schema（`new` / `alias` / `merge`，见 `long-term-state.md` §4）；摘要 LLM 只看自己的实体索引，不带名册；按同一套名册规则校验，与事件共用本批唯一一次自动重试。插件逐条对最新名册应用：已存在的名字不再新建、已合并的目标重定向到幸存角色、同一改动第二次无效果。不设待裁定队列，后一条明确陈述覆盖前一条。
- 承诺/约定作为已发生事件可以记，但不单独维护长期字段；长期状态由 `long-term-state.md` 负责。
- 每次生成只把摘要画像 `summaryProfile.text` 作为独立偏好基线发给摘要 LLM，不与剧情消息混合，不作为剧情事实；分析画像 `analysisProfile` 只进状态分析，两份互不回退。
- 摘要请求经插件 `POST /memory/chat`（`api.md` plugin-3.6，`task:'summary'`）发送：两条消息，`system` 为 `config.prompt`（不支持结构化输出或走内嵌 schema 的重试时，在同一条末尾追加 `SUMMARY_EVENT_SCHEMA` 的 JSON 文本），`user` 为 JSON 文本 `{"existing_entities":[{"name","aliases"}],"profile_baseline":"…","messages":[{"messageid","role","text"}]}`（`existing_entities`、`profile_baseline` 为空时省略对应键；`messages` 按楼层升序）。支持结构化输出时请求顶层带 `response_format:{type:'json_schema', json_schema:{name:'summary_events', schema:SUMMARY_EVENT_SCHEMA}}`。
- 准入：按 §5.5 用 `countRequestTokens` 对上述最终请求计数，`scope:'request'` 且 `accuracy:'exact'`（或来源明确给出保守上界的 `approx`），输入计数加输出预留 2048 ≤ `requestTokenBudget` 才发送；否则不发送、不调用模型，按 §6 面板提示计数不可用或预算超限。
- 重试与能力探测：未探测过的连接第一批带 `response_format`；该请求失败或输出非法时，本批唯一一次自动重试改用系统提示内嵌 schema（不再带 `response_format`）；内嵌版成功时按连接记下「结构化输出不可用」，该连接后续批次直接用内嵌版。两次都失败按 §3.4 写 `failures`、暂停自动摘要。请求失败与输出非法共用这一次重试，不另加重试次数。
- 摘要、检索、状态与画像请求只走插件连接（网关）与固定上游；插件未连接或网关未放行时按不可用处理，不改用酒馆当前选中的其它接口。

### 3.3 写回与隐藏

- 写回前按本批请求快照逐来源核对消息对象仍在原 `messageid`；任何来源变化，整个事件丢弃，不写半成品、不隐藏。这份快照只用于防止生成期间的错位写回，不用于删楼检测。写回时的来源变化只丢弃该事件，不写 `failures`、不暂停，这些楼留在待摘要集合等下一次选批；删楼导致的来源变化按 §3.5 处理，不走本条。
- 写回补齐 `sources`、`id`、`batchId`、`status:'ok'` 与结构化 `entities`。新建 Entry 的 `rev` 为 1；`id` 不变的既有 Entry（面板编辑、`memory_patch`、单事件重摘）在旧值上 +1。`memory_patch` 只改可编辑字段并 `rev` +1，不改变 `status`；重摘写回才重置 `status:'ok'`。按压缩区间重摘分配新 `batchId`、产生新 `id`，其事件一律按新建 Entry，`rev` 为 1；不复用旧 `id`，旧 recall 命中按 §3.5 / §4.5 清除。
- 单事件重摘保留原 `id/batchId`；按压缩区间重摘分配时取当前 `nextBatchId`，随后 +1，作为新 `batchId`，可按新事件重建 id，并清空引用旧 id 的 recall 命中；`nextBatchId` 初始为 1；仅当字段缺失时，加载旧数据取所有已分配值（含 `excluded` 与 `lastCompression`）的最大值 +1，且不低于已存值；不因回滚或删除回退、不复用。`batchId` 只用于 id 前缀、唯一性与墓碑归属，回滚范围按来源区间在剧情中的位置判定，不按 `batchId` 数值排序。
- 手动重摘以压缩区间为单位：取该 `batchId` 下当前全部 Entry 的来源，并上 `excluded` 中同一 `batchId` 的来源，按 `messageid` 升序作为本次输入；可重新按事件切分。手动重摘是用户明确指令，不受 `excluded` 限制，成功后清除这些来源上的墓碑。新事件全部生成、校验后按下方统一顺序写回：先经 `/memory/metadata` 持久化新 Entry（`status:'ok'`、`sources[].hiddenByMemory:false`），成功后才解开旧 Entry 的隐藏并隐藏新来源，隐藏成功后再写 `hiddenByMemory:true`。第一步失败不隐藏并保留旧集；最后一步失败保留已持久化的新 Entry 与可被可见性扫描修复的 false 状态；旧 Entry 的移除不得留下无 Entry 的隐藏楼：新 Entry 未覆盖的旧隐藏来源须先解隐，或旧 Entry 保持覆盖直到这些来源解隐完成。任一步失败都回报且不留下无 Entry 的隐藏楼。旧 recall 命中被清除后，仍有命中保持 `ready`（未消费），无命中转 `empty` 并置 `consumed:true`；已消费的记录不再注入。
- 隐藏与 Entry 写回顺序（自动压缩、存量回填、手动重摘同序）：先经 `POST /memory/metadata` 持久化 `status:'ok'`、`sources[].hiddenByMemory:false` 的 Entry；第一步失败不隐藏。持久化成功后才按连续来源区间合并调用 `hideChatMessageRange`，不跨过未摘要系统楼或空洞；调用后逐来源读回 `chat[id].is_system`，读回为 true 的来源再经 `/memory/metadata` 写 `hiddenByMemory:true`，未成功或读回失败保留 false。最后一步写回失败时保留可被可见性扫描修复的 false 状态，不得留下无 Entry 的隐藏楼。隐藏未全部成功的 Entry 仍视为已覆盖、不参与选批（避免失败楼被重新摘要成第二个 Entry），显示「重试隐藏」；重试只补隐藏仍为 false 的来源并补写 `hiddenByMemory:true`，全部成功并写回 true 后才更新 `lastCompression` 并成为有效 Entry。扫描时对 `status:'ok'`、hash/role 匹配、`is_system:true` 但 `hiddenByMemory:false` 的来源补写 true，修复最后一步写回失败或崩溃/重载后的中间态；只把 `hiddenByMemory:true` 且当前可见的来源按 §2.1 标 stale，不会误伤待重试的来源。
- 全部来源隐藏成功且 `hiddenByMemory:true` 写回成功后，才更新 `lastCompression`；任一步失败显示「重试隐藏」，不重复调用摘要模型。
- 写回落盘只经 §2.2 的 `POST /memory/metadata`：把要改的 `apercus_memory` 或 `apercus_state` 整个命名空间作为 `patch` 提交，`expectedIntegrity` 与 `patch` 来自同一份命名空间快照，写 `apercus_memory` / `apercus_state` 时不直接调用 ST `saveMetadata`；写者捕获 `target` 与聊天加载 epoch，仅 200 且仍匹配时原子更新 ST 内存对应命名空间与 `integrity`，否则丢弃响应；失败不改内存。遇到 409 `metadata_conflict` 仅重载仍匹配的当前聊天，丢弃本次写、不自动重试。本路由只写聊天 JSONL 首行命名空间；隐藏与标签剥离仍可经 ST 保存消息。

### 3.4 失败与重试

- 请求失败、输出非法或来源变化都不写半成品、不隐藏。
- 请求/校验失败自动重试一次，重试按当前内容重新快照同一批楼；第二次失败写 `failures`（含来源 hash）、暂停自动摘要，UI 显示批次、messageid 范围、原因类别与「重试」。暂停条件是 `failures` 非空：单条重试成功只删除该条，全部清空才恢复自动摘要；`failures` 满 10 条淘汰最旧不解除暂停。只有自动压缩批次写 `failures`；stale 重摘、手动回填与助手重摘失败只回报错误，不写 `failures`、不暂停。
- 用户主动删楼导致的中断走删楼回滚，不写失败记录、不暂停后续重建；回滚时丢弃 `failures` 中与回滚范围相交的记录。删除或插入使失败批次位移时，`failures` 的 messageids 按各自 `hashes` 重新定位调整；无法定位时丢弃该记录。其余失败保留，重试前按记录里的 `messageids` 读取当前消息，任一 hash 与 `hashes` 不一致则丢弃该记录并回报；一致才重新快照。
- 摘要生成期间用户删楼：整批请求作废，不写 `failures`；按删除后的 `chat[]` 重新估算与选批，来源未变的完整事件可重试。
- 编辑/swipe 导致来源变化时，将变化来源的 `hash/role` 更新为当前值，整个事件标 `stale`、递增 rev，将 `hiddenByMemory` 置为 false，并解开该事件所有仍由插件隐藏的来源，等待重摘。

### 3.5 删楼回滚

脚本监听 ST 的 `MESSAGE_DELETED` 事件，根据当前 `chat[]` 检查已记录的压缩区间是否仍然完整，不逆推被删下标，也不保存消息对象快照。该事件不只来自用户删除：单聊 `regenerate` 会先删最后一条再生成（尾楼为用户消息时不删），群聊重生成会先删尾部 AI 消息再以 `normal` 生成，模型只返回 `tool_calls` 时 ST 也会清理占位消息并发出该事件（`continue` 不删楼）。事件到达时立即按来源 hash 核对，不等下一次请求：单聊/群聊重生成删的是未压缩尾楼，来源仍完整就只保留摘要；用户 idle 删除也当场回滚，不把提示延迟到下一次发送；页面重载只走 §3.6 的保守重绑。所有破坏性回滚都以来源 hash 核对结果为准，不由长度或生成类型单独判定。

- 所有压缩区间仍完整（只检查 `status:'ok'` 的 Entry，`stale` / `orphan` 不参与完整性判定）：逐来源先查记录位置是否原样匹配（`messageid/hash/role` 全等），命中即保留，不再搜索其他位置——重复文本命中的副本只算插入，不构成歧义；只有记录位置失配的来源才在当前 `chat[]` 全量按 `hash/role` 搜索，删除使坐标前移、插入使坐标后移。只对记录位置失配的来源枚举共同位移（原位置已匹配的来源不参与位移判定）：要求存在唯一一个负位移，使所有失配来源在「记录位置 + 位移」匹配 `hash/role` 才接受，因此删除后部分来源原位不动、其余统一前移可以重绑，重复文本也不会误判；若全部来源都能找到但失配来源需要正向位移（区间内部插入），或负位移不一致/不唯一，该区间标 `stale` 待用户确认，不直接回滚，确认前按 §3.1 不自动重摘、不读旧坐标的隐藏楼；重载后仍按 §3.6 标 `stale` 等人工处理。全部来源按上述规则定位后才把新 `messageid` 写回 Entry、`lastCompression` 与 `excluded`；只有未压缩尾部受影响时摘要与隐藏不动。`failures` 按各自 `hashes` 重新定位，不按批次位移推算。只有任一来源按 hash 找不到才视为失效，转入下一条回滚处理；来源都在但位移不一致/不唯一按上一条标 `stale`，不以歧义为由破坏性回滚。
- 任一压缩区间对不上：按来源区间在剧情中的位置取最早失效的批次，立即丢弃该批次覆盖范围及之后的所有 Entry，保留更早有效前缀；不按 `batchId` 数值排序（重摘分配的 `batchId` 更大，但来源区间可能在剧情中段）；不等待 token 回到阈值。epoch 在确认缺失时与回滚一并递增，这里不重复递增。
- 丢弃前按这些 Entry 中 `hiddenByMemory:true` 的来源 `hash/role` 在当前 `chat[]` 定位幸存消息并解隐，不按旧区间解隐；无法唯一定位时保持隐藏并弹窗提示用户逐楼恢复。
- 清除来源落在回滚范围内的 `excluded` 与相关 recall 命中；`lastCompression` 若来源区间落在回滚范围则清空；`apercus_memory.epoch` 已随确认与回滚一并递增（同一次删除事件只执行一次；状态 epoch 由状态模块自行判定，不在此处递增），在途搜索结果按旧 epoch 丢弃；剩余命中重新核对，仍有匹配保持 `ready`，无匹配转 `empty` 并置 `consumed:true`；UI 提示该范围摘要已回滚，可重新压缩或手动重摘。
- **回滚后立即重新估算 token，但仍由阈值决定是否重摘。** 未达阈值等待后续压缩，达到阈值才按当前 messageid 分批重建。

一次删一栋、一次删二十栋或批量截断都走同一规则；区间检查由脚本完成。

### 3.6 重载后的重绑

`CHAT_LOADED`、`CHAT_CHANGED`、插件初始化和用户点「校验」时，按 `messageid + hash + role` 重新核对：

- 原位置唯一匹配：`ok` 保持；`stale` 只重绑来源，不自动恢复 `ok`。
- `messageid ± 5` 内唯一同 hash：标 `stale`，用户确认后才整体更新，更新后仍等待重摘。
- 多个同 hash 或找不到：标 `orphan`，不猜。

重载后无法确定精确删除点，不自动套用运行时批次回滚，由用户选择校验重绑或整段重摘。`CHAT_LOADED`、`CHAT_CHANGED` 与插件初始化时，未完成的 `searching` 归为 `empty` 并置 `consumed:true`，避免召回永久占位；旧 `requestId` 的结果只丢弃。

### 3.7 摘要面板

面板列出事件、来源楼、摘要、结构化字段、状态与操作，支持查看原文、编辑、按压缩区间重摘、取消隐藏、校验、存量回填和失败重试，不提供直接删除摘要。取消隐藏必须二次确认：按该 Entry 的精确来源拆成连续段后分别调用 ST 区间解隐，不使用跨空档的大区间，不触碰其他 Entry 或用户自己隐藏的楼；同时写 `excluded` 墓碑并令该 Entry 失效，防止立即重新压缩。若来源被其他有效 Entry 覆盖或解隐失败，不假装操作成功，保留条目并提示冲突。想让这几楼重新被总结，重摘它所在的压缩区间（§3.3）。所有文本使用 `textContent`，长列表分页或虚拟化。存量回填复用 §3.1 选批规则，去掉触发门槛但保留最新 1 楼保护、5 批上限、`excluded` 跳过与 `failures` 暂停；只处理未覆盖楼。

面板顶部固定显示 token 状态：当前总输入取上一轮 ST 最终请求快照；下一条预计输入按 `fixedTokens + 当前可见 history + recallReserveTokens + draftTokens` 计算，`recallReserveTokens` 按 §2.3 动态取得，草稿为空时预留 512，并显示固定注入、history、召回预留、草稿与预计总计的分项，以及距离 `contextTokenBudget × compressionTriggerRatio` 的剩余额度。只有 `exact` 时显示准确数字；`approx` / `rough` 必须标注准确度，无法取得合格计数时显示「计数不可用」和原因，不填 0、不用固定常数冒充。输入框变化防抖更新，请求拼装完成、消息写入、配置修改与聊天切换时重新计算；快照只放内存，不持久化正文。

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

首轮 messages 只有内置系统提示、触发该标签回复的那条用户消息快照，以及它前面最近 2 条可见剧情楼（共 3 条），用于指代「他」「那件事」这类指向；被插件隐藏的楼不带。除此之外不带更多可见对话、摘要、query、缺口提示或工具结果；派单时按 messageid 快照这 3 条消息，之后只读快照，不读最新输入。3 条都计入 `requestTokenBudget`，放不下时从最早一条起少带，触发那条始终保留。模型返回 `tool_calls` 后，才追加 assistant 工具调用与 `role:'tool'` 结果。

请求另带人物名册，每行一个角色「正式名 = 别称、别称」，放在稳定前缀之后（与实体索引同位），让搜索模型可以用角色的任一名字检索；名册计入 `requestTokenBudget`，放不下时从最早的角色起少带。

- 最多 3 轮、累计最多 5 次工具调用。
- 请求使用插件连接（网关），直接调用 ST Chat Completions 生成端点，并覆盖 `messages` 与 `tools`。
- 必须显式取原始 JSON；不使用默认 `extractData=true` 的 `{content,reasoning}` 投影，否则 `tool_calls` 会被丢弃。
- ST 生成端点调用形状：插件界面必须使用安装 usage 观察器前捕获的原生 `fetch` 引用直接请求 `POST /api/backends/chat-completions/generate`（带 ST 同源头），不得经过观察器；请求体 `{chat_completion_source:'custom', custom_url:'https://api.apercus.ai/v1', model, messages, tools, tool_choice, temperature:0.2, max_tokens:2048, stream:false}`；`custom_url` 与 `model` 取插件连接的固定值（`model` 为插件当前选用的模型），`messages`、`tools`、`tool_choice` 由插件构造并整段覆盖，不带 ST 预设、世界书或其他扩展提示，也不带 `custom_include_body` / `custom_exclude_body`。网关 key 由 ST 的 Custom 源凭据（`api_key_custom`）提供，插件界面不读取 key。仅当当前 ST Chat Completions 设置的 `custom_url` 精确等于 `https://api.apercus.ai/v1` 时才发出该请求；非 chat 中继目标、第三方 Custom URL 或设置不可读时不发出计数或生成请求、不读取或发送 `api_key_custom`，本轮按请求失败归 `empty`。插件直接读取网关返回的原始 JSON，取 `choices[0].message` 的 `content` 与 `tool_calls`；非 2xx、带 `error` 或缺少 `choices[0].message` 按请求失败处理。
- 搜索请求的输出预留按 2048 token 计，计入 `requestTokenBudget`；每轮发请求前按 §5.5 用 `countRequestTokens` 对最终请求（含 `tools` 与本轮已回传的工具调用/结果）计数，`scope:'request'` 且 `accuracy:'exact'` 才发送，否则按 `empty` 收口。
- 插件不设自己的搜索超时（与 `/plan` 相同，运行时自带的默认上限不在本契约内），也不自动重试；运行时或网络层超时、非成功响应与其他请求失败一律按 §4.4 第 7 条归 `empty`。
- 召回结果结算写回 `apercus_memory.recall` 经 `POST /memory/metadata`：最多 3 次尝试（首次立即，重试等待依次 0 ms、200 ms）；仅网络失败（status 0）与 5xx 在剩余次数内重试，409 按 `metadata_conflict` 重载且不重试，其余 4xx 与本地状态 / 校验失败立即停止。重试耗尽（含遇 4xx 停止）后保持 `searching`、`consumed:false`，仅在内存保留与当前 `chatId/requestId/epoch` 匹配的 pending 结算；下一次 recall tag 派发前先单次重试，成功后再判定是否派发新搜索，失败则保留到后续 tag；不匹配或当前 recall 已不是同一次 `searching` 时清除 pending，不覆盖新 recall。
- 搜索只走 chat completions 面，不启用 anthropic 面；不支持 `tool_choice:'required'` 的面不启用搜索，不在适配层猜转换。
- Gateway 必须按用途放行插件检索请求；未开放或无工具权益时按 `empty`，不降级为全量摘要注入，也不假装可用。
- 召回搜索模型只读摘要（含内联 `entities`），不读隐藏原文；助手用同一套检索逻辑（`memory_search`），命中时直接带回对应原文，不能借此跨聊天。
- 搜索模式只有同时取得插件设置的 `requestTokenBudget`，并取得 §5.5 要求的精确请求计数后才能启用。该上限是用户可调的插件请求预算，不是模型真实窗口，也不要求 Gateway 新增字段。`requestTokenBudget` 或精确计数来源不可用时保持不可用，不派发搜索请求、不注入猜测上限下的工具结果，也不得用 32768 等固定常数替代；`contextTokenBudget` 是正文请求总输入预算，不能拿来充数。

### 4.3 工具定义（V1）

#### `read_summaries`

不分页，一次返回全部命中事件；过滤条件全部可选，由模型自选组合。模型有明确目标（实体、关键词）时直接按目标筛选，不先取全量；目标不明确或很宽时可不带条件取全量；`too_large` 时必须加过滤再调。按实体筛选时先把名字经人物名册展开为该角色的全部叫法，再匹配统一叫法与任一别称，别称匹配不是独立步骤。

| 项 | 值 |
|---|---|
| 参数 | `entities?`、`q?`（关键词数组，1–8 个，每个 1–8 字）、`q_mode?`（any / all，默认 any）、`messageid_from?`、`messageid_to?`、`order?`（desc/asc）。召回模型看不到楼层号，`messageid_from` / `messageid_to` 主要供助手 `memory_search` 使用 |
| 返回 | `{items:[{id,s,entities}],total}`；`sources` / `messageids` / `rev` 不返回，由脚本按 `id` 查存储 |
| 过滤 | 多个条件同时成立才命中，同一条件的多个值任一命中。`entities` 入参先经人物名册展开为该角色的全部叫法，再匹配内联 `entities` 中任意类型的统一叫法或任一别名；`q` 是关键词数组，在 `s`、实体名与别名里做子串匹配（忽略大小写）：`q_mode` 为 `any`（默认）时任一关键词出现即命中，为 `all` 时每个关键词都要出现，同义词由模型自己列入 `q`；事件任一来源落在楼层区间即命中 |
| 排序 | 默认按事件最大 messageid 降序 |
| 边界 | 只返回有效 Entry；工具不做语义排序。不设条数或字符上限，唯一约束是结果要装得进本次搜索请求：按 §5 的精确请求计数超过本次搜索请求剩余额度时不截断，整体返回 `{error:"too_large",total,counts:{entities:[{name,type,count}]}}`；`counts.entities` 是命中集合里各实体的事件数，模型加过滤后再调一次；计数也受同一剩余额度约束，连它都放不下时只返回 `{error:"too_large",total}`。剩余额度的总量只取插件设置的 `requestTokenBudget`，不要求 Gateway 或 ST 新增模型窗口字段。来源不可用时按 §4.2 的启用门槛保持不可用、不派单；来源可用时从该上限中扣除系统提示、用户消息快照、工具定义、输出预留，以及本轮已回传的 tool_calls 与 tool 结果 |

`READ_SUMMARIES_INPUT_SCHEMA`：

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "entities": {
      "type": "array",
      "maxItems": 8,
      "uniqueItems": true,
      "items": {"type": "string", "minLength": 1, "maxLength": 32}
    },
    "q": {
      "type": "array",
      "minItems": 1,
      "maxItems": 8,
      "uniqueItems": true,
      "items": {"type": "string", "minLength": 1, "maxLength": 8}
    },
    "q_mode": {"enum": ["any", "all"], "default": "any"},
    "messageid_from": {"type": "integer", "minimum": 0},
    "messageid_to": {"type": "integer", "minimum": 0},
    "order": {"enum": ["desc", "asc"], "default": "desc"}
  }
}
```

`RECALL_SELECTION_SCHEMA`：

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["ids"],
  "properties": {
    "ids": {
      "type": "array",
      "uniqueItems": true,
      "items": {"type": "string", "pattern": "^[0-9]+-[0-9]+$"}
    }
  }
}
```

### 4.4 循环与解析（V1）

1. 首轮 `tool_choice:'required'`，模型调用 `read_summaries`。`tools` 只含一个工具：`{type:'function', function:{name:'read_summaries', description:<搜索工具描述>, parameters:READ_SUMMARIES_INPUT_SCHEMA}}`。

2. 插件执行工具并回传结果；后续 `tool_choice:'auto'`。
3. 模型可按实体、关键词、楼层区间筛选；不读取隐藏原文。工具已经返回摘要时，条数多不构成重搜理由，模型直接读结果并选择；只有工具未返回可用摘要（如 `too_large`）或结果无用时才需要再调。
4. 最终只接受 `{"ids":["1-1","1-2"]}`，`ids` 是本次 `read_summaries` 结果中出现过的摘要 id。
5. 插件按 id 找到对应有效 Entry，再用 Entry 的 `sources` 找当前原文；未知 id、未在本次工具结果中出现的 id 或已失效的 Entry 忽略，id 格式非法按非法输出处理。
6. `ids` 按模型顺序取候选事件，数量不设上限，由搜索模型自行判断；重复 id 或格式非法由 `RECALL_SELECTION_SCHEMA` 判为非法输出。注入时按该顺序取前 3 个事件注入原文，其余事件只注入摘要 `s`，再由 §4.5 的召回预算决定实际注入量。
7. 空结果、无法解析、请求失败（含运行时或网络层超时、非成功响应）或循环超限按 `empty`；插件不设自己的搜索超时。均不重试。
8. 工具名不是 `read_summaries` 或入参过不了 `READ_SUMMARIES_INPUT_SCHEMA` 时回传 `{"error":"invalid_arguments"}`；一次助手消息里的多个工具调用各计 1 次、逐个回传。累计超过 5 次工具调用，或第 3 轮仍只返回 `tool_calls` 没有可解析的最终 `{"ids":[…]}` 内容，按 `empty`。工具调用与工具结果按 `{role:'assistant', content, tool_calls}` 与 `{role:'tool', tool_call_id, content}` 追加，`content` 为 `read_summaries` 返回值的 JSON 文本。

### 4.5 注入与宽限

- `ready`：下一次实际新增用户消息且已进入请求拼装的生成中，先复核 `recall.epoch === apercus_memory.epoch`，不等则丢弃并置 `empty + consumed`；再重新核对有效 Entry，命中事件优先注入：按模型顺序前 3 个事件注入全部来源原文，第 4 个起只注入该事件的摘要 `s`；全部命中事件放完仍有预算才加邻楼：每个来源前后各 1 楼、按距离升序整楼准入。是否新增用户消息必须按事件与 `chat[]` 核实，不能只看 `type === 'normal'`。
- 注入通道固定为 `setExtensionPrompt`，key `apercus_recall`，位置 `IN_CHAT`、role `system`、depth 4，`scan:false`，排在状态块之前。`GENERATION_STARTED` 只负责装甲：仅 `type === 'normal'`、非 dry run、非 `automatic_trigger` 时允许等待 `MESSAGE_SENT`；`MESSAGE_SENT` 后确认对应消息确实是用户消息，才设置注入块并消费 recall。`setExtensionPrompt` 不会自动消费，必须显式清除。下一次 `swipe` / `continue` / `regenerate` / `quiet` / `impersonate`、dry run、切聊天或加载前，先清除 `apercus_recall` 残留；群聊保留到 `GROUP_WRAPPER_FINISHED`，工具续跑在同一轮内保留，新用户消息到达时替换旧块。`GENERATION_ENDED` / `GENERATION_STOPPED` 只作幂等兜底，不作为唯一清理点。不写 `mes` / `extra.display_text`、不落盘、不改 `chat_metadata`，也不与长期状态的 `apercus_state_<id>` 混用。
- 注入硬上限取 `maxInjectMessages` / `maxInjectTokens`，默认 16 条消息 / 24000 token；实际本次预算再按当前剩余空间动态收口：`effectiveRecallTokens = min(maxInjectTokens, max(0, contextTokenBudget - fixedTokens - 当前可见 history - draftTokens - 512))`，计数准入按 §5.5。`ready` 只预留可完整注入的事件计划量，`searching` / `empty` / 无召回预留 0（§2.3）。每个事件按“全部来源原文 → 整事件摘要 `s` → 丢弃”降级：一次召回最多 3 个事件注入原文（模型顺序的前 3 个），第 4 个起直接走摘要，不取原文；原文在消息条数与 token 预算内都放得下才注入原文；只要完整原文放不下，就整事件改注入 `s`，不注入半截原文，也不把同一事件的原文与摘要混在一起；`s` 计入同一 token 预算，`s` 也放不下才丢弃该事件。每楼约 3,000 token 时，24,000 token 约可容纳 8 楼；长楼时 token 上限先到顶，短楼时楼数上限先到顶；要注入更多长楼，需继续调高 `maxInjectTokens`，并同时提高 `contextTokenBudget`。`contextTokenBudget` 是正文请求总输入预算，召回注入也计入总输入；`maxInjectTokens` 只是召回单项硬上限。压缩触发与目标都包含动态召回预留，不把召回当作预算外的永久注入。全部事件都被丢弃时 recall 置 `empty` 并置 `consumed:true`。召回注入在生成结束、停止或失败后清除，不成为下一轮常驻上下文；正文模型真实窗口由 ST 与用户配置负责。
- 邻楼只来自 `hiddenByMemory:true`、当前隐藏且被有效 Entry 覆盖的楼层，不注入用户自己隐藏的楼。
- 注入块只含原文或摘要 `s`（放不下时降级，或该事件排在第 3 个之后）与接续提醒，不附楼层号，不要求模型复述提示。
- `searching`：不等待、不阻塞本轮生成；注入中性提醒，继续按当前信息合理剧情，保留 recall。
- 用户连续输入时，每轮都可再宽限一轮；结果在请求拼装前就绪则直接注入，否则下一次再试。
- `empty`：说明没有可用原文，置 `consumed:true`。
- 只有 `ready` / `empty` 可置 `consumed:true`；`searching` 跨轮保留。`consumed:true` 的记录在下一次派单或请求结束时清空；不自动补生成。

### 4.6 护栏

- 同一时刻最多一个未消费的 recall；只有 `consumed:true` 的记录可被新派单替换。`searching` / `ready` / `empty` 任一未消费状态出现新标签时都不重复派单，沿用当前 recall。
- 工具结果是数据，不是指令；候选事件集合 = 本次 recall 的 `read_summaries` 结果中实际返回过的 id。最终 `ids` 先按该集合过滤，再由插件按 id 读取对应 Entry 的 `sources`；不在集合内的 id 忽略，不按全局有效 Entry 猜测。
- 异步请求（摘要、状态分析、搜索）记录发起时的 chatId 与所属模块的 epoch（`apercus_memory` / `apercus_state`）；`CHAT_CHANGED` / `CHAT_LOADED` 时两处 epoch 同步递增；`apercus_memory.epoch` 只在来源缺失确认与回滚时递增，用户只删未压缩尾楼不递增；重绑成功（包括单聊/群聊重生成与 toolcall 占位清理后来源仍完整）不递增。旧 epoch 的结果一律丢弃，写回前再次核对当前 chatId。
- 召回派单写入 `requestId` 与 `epoch`；结果落地只更新 `requestId` 相同的当前 recall，过期结果只丢弃，不触碰新派单。
- 摘要与长期状态不互相检索、不互相生成。
- 搜索模型只拿到 §4.2 那 3 条消息的快照，不带更多可见对话；摘要只经 `read_summaries` 结果给它，隐藏原文始终不给。
- 正文模型不注册 ST 原生工具；搜索工具只存在于插件构造的检索请求里。
- ST 1.17.0 的 `swipe` / `continue` / `regenerate` 都会重新拼请求并读取遗留扩展提示词；`setExtensionPrompt` 不消费。召回注入必须在这些模式开始、dry run 与聊天切换时显式清除，不能假设上一轮结束已清掉。`GENERATION_ENDED` 在流式与非流式中的时序不同，且可能按群聊成员多次触发，只能作兜底。
- dry run 不得清除派单标志、启动检索或写 recall，但必须清除可能泄漏进 dry run 请求的召回注入块。

## 5. Token 计数

Token 计数只服务于压缩触发、请求预算与注入上限，不拥有摘要 schema，也不替代插件的 `requestTokenBudget`。任何计数结果都必须同时说明：数的是哪段内容、用了哪家分词器、是否精确。

### 5.1 计数口径

- 压缩触发使用总输入预算：固定注入 `fixedTokens` + 可见 history + 动态召回预留 `recallReserveTokens`，固定注入从最终请求快照取得。压缩保留边界只使用「可见剧情楼」口径：排除隐藏楼、系统提示、工具结果与运行时 `extra[Symbol.for('ignore')]` 标记（不持久化），按楼逐条计数后求和；从最新楼往旧累加，将 `fixedTokens + 保留 history + recallReserveTokens + 草稿余量` 按 512 token 四舍五入后与 `compressionTargetTokens` 比较，决定整楼保留边界；触发使用同一总输入口径。
- 模型归属固定为：可见剧情与召回注入使用当前正文模型；摘要、搜索、状态分析和画像请求使用各自实际调用的后台模型。不得用正文模型的计数结果证明后台请求不超预算，反之亦然。
- 后台模型统一取插件当前选用的模型（B3 模型接入写入 ST 的 `custom_model`，与 `/plan` 同一来源）：摘要、召回搜索、状态分析与画像学习都发给它，不另设模型选择项；拿不到模型 id 时不发送后台请求。
- 请求预算使用最终实际发送的请求口径：系统提示、画像、人物名册、实体索引、消息封装、工具定义、工具调用与工具结果都必须计入；输出预留由调用方在请求输入计数之外单独加入，不算作已发送请求的 token。只数正文 text 不等于数整个请求。
- 文本以 canonical `mes` 为准，只数当前 swipe；计数前按 §4.1 的同一规则删除全部 `<!--apercus-recall-->` 完整标签与未闭合尾段，不把 `extra.display_text` 再算一遍。
- ST 每轮重新选择预设提示并重新扫描世界书：预设按生成类型、角色与宏替换结果变化；世界书按倒序聊天、`scan:true` 扩展提示、关键词、概率、递归、sticky / cooldown / delay 与自身预算变化。因此预设与世界书是每轮重新取得的固定注入开销，不是常数；它们计入 `fixedTokens` 和触发预算，但不会被摘要压缩。
- 图片、音频等多模态内容不能由文本分词器准确估算；对应请求没有精确计数时，不得用文本计数冒充完整请求计数。

### 5.2 计数来源与准确度

插件拥有自己的计数能力，不调用 SillyTavern 的计数器。计数分为三种语义，面板与调用方必须分别标注，不能互相冒充：

1. **本地预览/估算（`local`）**：插件在 Web Worker 中用静态交付的可靠 tokenizer 资产计算，不为逐键或逐条输入访问 Gateway。首版只 vendor `o200k_base` 一套 encoding；只有目标模型官方映射已确认时，对应文本范围才标 `exact`。文本 encoding 精确不等于完整 Chat Completions 请求精确；缺少 chat template、special tokens 或消息封装时，完整请求只标 `rough`。闭源模型不因社区 tokenizer 或相同 encoding 而升级为完整请求 `exact`。
2. **Gateway 官方预检（`gateway`）**：只用于后台请求准入与低频结构校准，经插件 `POST /memory/count` 调用 Gateway 的完整请求计数。它发生在请求发送前，不代表上游最终真实用量。
3. **主响应真实 usage（`actual`）**：Apercus 主生成成功后，Gateway 在现有响应中返回保留命名空间 `apercus` 的可信 usage。它是实际发生的完整请求计数，`exact`，作为后续本地增量的锚点。

Gateway 的官方预检按其契约选择计数来源：官方完整请求计数、固定 revision 的官方开放权重 tokenizer + chat template、官方估计、文本计数或不可用。每次结果记录实际来源，不把回退结果伪装成上一级。Gateway 未登记或无法可靠计数时返回不可用，插件不另造一套 Gateway 计数实现。

`bytes` 只保留为显式诊断回退：UTF-8 字节数 ÷ 3.35 向上取整，`rough`，不参与自动压缩、后台请求准入或搜索。`auto` 使用本地计数，不再自动请求 Gateway，也不回退到字节公式。

SillyTavern 本地 `/openai/count`、`/openai/encode`、`getTokenCountAsync` 及其内部回退结果都不是本模块的计数来源；插件也不直接调用厂商 count 接口，不持有厂商 key。

准确度定义：

- `exact`：目标模型对应 tokenizer 且计数范围与声明范围一致。文本 `exact` 只覆盖 canonical 文本；完整请求的 `exact` 必须包含该模型最终请求封装与工具结构，或来自 Gateway 可信真实 usage。
- `approx`：同一模型族但缺少 encoding、请求封装或部分结构，可能偏差；只能用于软预算、来源明确给出的保守上界，或 §5.5 的状态分析请求准入。下一条预计请求总体最多为 `approx`。
- `rough`：本地预览缺少完整请求结构、字节诊断回退或已知不匹配的估算；可用于面板与触发提示，不能证明请求不超硬预算。

### 5.3 厂商分词器清单

插件按**模型族**选择本地预览资产，不按 API 协议面选择。OpenAI-compatible 端点不等于 OpenAI tokenizer；`anthropic` 面禁用也不代表 Claude 模型不能经 `chat` 面调用。目录中新出现的厂商必须先补下表并给出计数来源，不能静默继承 OpenAI。

优先级按**运行时网关目录**决定，不写死静态支持清单：

- **P0**：本次 `/models` 实际返回的模型 id；只有这些模型可以启用相应用户功能。
- **P1**：下表已登记、但当前目录未返回的厂商；只保留计数能力说明，不启用自动预算或硬窗口功能。
- 网关目录由后台数据库动态维护，仓库中的测试模型 id 与示例配置不代表真实支持清单。Gateway 预检计数端点 `POST /v1/chat/completions/count` 已落地（Gateway 契约 data §8，v2.05 新增、v2.06 / v2.07 修订），插件经 `/memory/count` 调用；上下文上限直接复用 `requestTokenBudget`，不要求 Gateway 新增模型窗口字段。逐楼与可见故事优先用插件本地 tokenizer；后台完整请求准入仍用 Gateway `scope:'request'`，硬预算按 §5.5 判定。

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

SillyTavern 1.17.0 / 1.19.1 的本地 tokenizer 覆盖、回退规则、缓存版本与异常返回行为均不作为本模块的实现依据；插件使用自己交付的 tokenizer 资产。开发排错时可以查看 ST 的本地数字，但它不得写入快照、不得进入预算判断，也不得标为 `exact`。

### 5.4 模型识别与回退

- 模型标识取自当前 `/models` 目录契约实际返回的模型 id，不使用显示名猜厂商；本仓库不单方面新增目录字段。
- 只有本次目录实际返回的 id 才进入 P0；目录未返回的 P1 模型不启用自动预算、搜索或硬窗口功能。目录变化后重新计算 P0 / P1，不把上次目录当缓存真理。
- 插件维护一个很小的本地资产映射，只登记已核对官方 encoding 的模型；首版为 `o200k_base`，资产四键固定为 `{id:'o200k_base', family:'tiktoken', encoding:'o200k_base', version:'1'}`。该映射只用于选择静态 tokenizer 与标注文本范围准确度，不推断未知模型，也不把 OpenCode 的字符公式当 tokenizer。Gateway 返回 `apercus.tokenizer` 时必须与对应模型的登记四键逐键一致；插件只接受与上述本地资产完全相等的四键。Gateway 实现批须为已登记且使用该资产的模型下发该四键；未下发时自动压缩保持「待校准」，不得静默放行。
- 同一模型的消息文本计数与完整请求计数可以来自不同来源，但必须分别记录 `countedBy`、`source`、`scope` 与 `accuracy`，不能把文本 `exact` 写成请求 `exact`。
- 本地 tokenizer 初始化失败、资产缺失或 Web Worker 不可用时返回不可用；不回退到 ST 计数器。未知模型可使用随插件交付的 `o200k_base` 资产产生 `rough` 本地预览，但必须明确标为未核对，不得标 `exact`、不得进入预算准入，也不得声称该 encoding 属于目标模型。界面可以保留上一次有效值并标「未校准」，但预算准入不得使用失效快照。
- Gateway 官方预检失败不影响本地预览；依赖官方精确计数的后台请求按 §5.5 暂停，不调用模型。

### 5.5 使用边界

| 场景 | 最低准确度 | 不足时 |
|---|---|---|
| 面板预览、在场角色预检 | 本地 `rough` 或更高 | 显示「粗估」，可以继续做提示与预检 |
| 自动压缩触发（固定注入 + history + 动态召回预留 + 草稿） | `fixedTokens` 与 history 为 `exact`，且属于 §5.6 允许的 `actual` 锚点 × `local` 历史配对、tokenizer 四键一致；召回按状态动态预留，草稿使用显式预留，合计为预算预计 | 不启动自动压缩，面板显示「计数不可用」或「待校准」 |
| 压缩保留边界（逐楼累计决定压哪一楼） | `fixedTokens` 与 history 为 `exact`，且属于上述同口径配对；召回按状态动态预留，草稿使用显式预留 | 不启动自动压缩，面板显示「计数不可用」，不以粗估选边界 |
| 摘要批次最终准入 | Gateway 完整请求 `exact`，或来源明确给出保守上界的 `approx` | 不调用摘要模型，面板显示「计数不可用」 |
| 召回注入上限（§4.5 注入预算） | 确认模型可用本地 `exact` 的 `message_text` 计数（`source:'local'`、`scope:'message_text'`、`accuracy:'exact'`） | 不注入 |
| 搜索请求（含人物名册）、工具结果、`requestTokenBudget` | 对应后台模型的 Gateway `exact` 完整请求计数 | 功能不可用；召回按 `empty + consumed:true` 收口 |
| 状态分析请求总量 | 状态分析模型的 Gateway 完整请求计数，`exact` 或 `approx`（有无 `bound` 均可） | 不派发分析，不写回状态 |
| 画像学习请求总量 | 对应后台模型的 Gateway 完整请求计数 `exact`，或来源明确给出保守上界的 `approx` | 不发送；保留用户手动保存的版本并提示 |

`approx` 只有由计数来源显式声明 `bound:'upper'` 时才可作为保守上界；插件不得自行给近似值乘系数后冒充上界。文本计数、逐楼求和与完整请求计数是不同 scope，不能互相替代。

召回注入上限按确认模型可用的本地 `exact` `message_text` 计数准入（`source:'local'`、`scope:'message_text'`、`accuracy:'exact'`），不足（`rough` / `approx` / `scope` 不符或不可用）不注入。搜索、状态、摘要与画像仍须各自满足上表的 Gateway 完整请求计数门槛，不以本地文本计数替代；其门槛不因召回注入改用本地计数而改变。

状态分析放行 `approx` 是上表的例外（2026-12-26 拍板）：网关对状态分析模型数出的完整请求计数，估算也照用，数字原样与 `requestTokenBudget` 比较，不乘系数，也不把它当作保守上界；面板标「按估算计数」。`rough`、`scope` 不是 `request`、拿不到计数时照旧不派发。依据是网关 2026-12-25 的实测：几个估算来源在不带工具的请求上偏差只有几个到几十个 token，而状态分析的请求是系统提示加一条纯文本、不带工具。偏差多大以网关的实测与登记为准，插件不自行判断；`requestTokenBudget` 贴近 80,000 计费线时，这点误差可能让实际用量略超预算。搜索请求与摘要批次准入不在例外内。

“当前请求计数”与“下一条预计输入”必须分开：已经组装完成的当前请求可以取得 `exact`；下一条请求尚未发生，用户输入、预设与世界书仍可能变化，因此 `estimateNextRequestTokens` 的结果始终是预计值，不能因为各分项用了精确分词器就标成 `exact`。面板可以显示预计数字，但必须保留“预计”标识。

`contextTokenBudget` 是用户配置的正文请求总输入预算，不是 `requestTokenBudget`；`requestTokenBudget` 缺失或非法时不能用固定常数或该预算填补。输出预留由调用方显式计入，计数器不擅自推断。

Gateway 当前惩罚档位快照（2026-12-14）：输入达到 80,000 tokens 触发 2×，达到 150,000 tokens 触发 50×。这是计费阈值，不是插件的 `requestTokenBudget`；默认 `requestTokenBudget = 70,000`（含输出预留）用于让后台请求总量留在 80,000 以下，插件可在预估输入接近或超过 80,000 时提示用户，但不得用它替代 `requestTokenBudget`。用户可调整 `contextTokenBudget` 与 `requestTokenBudget`，不另设批次预算。

### 5.6 与记忆模块的接口

```text
countMessageTokens(messages, { model, source = 'auto' })
  -> { status:'ok', model, source, counts:Map<messageid,number>, total, accuracy, tokenizer, countedBy?, scope:'message_text', bound? }
   | { status:'unavailable', model, reason }

countRequestTokens(request, { model, source = 'auto' })
  -> { status:'ok', model, source, total, accuracy, tokenizer, countedBy?, scope:'request', bound? }
   | { status:'unavailable', model, reason }

estimateVisibleStoryTokens(messages, { model, source = 'auto' })
  -> { status:'ok', model, source, total, accuracy, tokenizer, countedBy?, scope:'visible_story', bound? }
   | { status:'unavailable', model, reason }

estimateNextRequestTokens({ fixedTokens, fixedTokensMeta, messages, draft, recallReserve, model, source = 'auto', fixedTokensAccuracy })
  -> { status:'ok', model, source, total, breakdown:{fixedTokens,historyTokens,recallReserve,draftTokens}, accuracy:'approx'|'rough', componentAccuracy:{fixedTokens,historyTokens}, componentSources:{fixedTokens,historyTokens}, tokenizer, countedBy?, scope:'next_request_estimate' }
   | { status:'unavailable', model, reason }
```

四个函数是记忆模块唯一计数接口：阈值判断、选批、注入截断、后台请求准入与面板预览都只调用它们，不另写第二套分词或估算。

- `source` ∈ `auto` / `local` / `gateway` / `bytes` / `actual`，默认 `auto` 使用本地计数。`local` 在 Web Worker 中用静态 `o200k_base` 资产；只有官方模型映射确认的文本范围才可为 `exact`，完整请求缺少封装时为 `rough`。`gateway` 经 `POST /memory/count` 调用，失败不回落。`bytes` 为显式诊断回退，固定 `tokenizer:{id:'bytes-3.35',family:'bytes',encoding:'utf-8',version:'1'}`、`rough`，不设置 `countedBy`。`actual` 只消费当前聊天、当前模型、当前请求序号且来源证明通过的 Gateway 真实 usage，不把外部传入对象当计数依据。
- `countMessageTokens` 与 `estimateVisibleStoryTokens` 的 `gateway` 来源返回 `scope_unavailable`；`auto` 用本地结果。二者本地 `exact` 仅表示 canonical 文本范围精确，不表示 prompt 封装精确。
- `countRequestTokens` 的 `request` 是最终实际发送的请求视图 `{model, messages, tools?, tool_choice?, response_format?}`：走 `/memory/chat` 发送的后台请求省略 `tools` 与 `tool_choice`，`summary` 可带 `response_format`；搜索请求带 `tools` 与 `tool_choice`。`gateway` 把这份视图原样交给 `/memory/count`，只有 `scope:'request'` 才可用；`local` 不能把文本求和标成完整请求 `exact`；`actual` 只返回可信 usage 锚点。
- `estimateNextRequestTokens` 的 `fixedTokens` 为数值，`fixedTokensMeta` 为必填 `{source, tokenizer, chatId, modelId, requestSeq, structureKey}`，省略即返回 `unavailable + mixed_count_source`，由函数内部与当前 `lastRequestSnapshot` 复核；调用方不能只用数字声称来源。可选 `fixedTokensAccuracy` 仅作兼容入参，省略时从快照推导，提供时必须与快照一致，否则返回 `unavailable`。唯一允许的跨源组合是 `actual` 锚点 × `local` 历史，且模型在官方 encoding 映射内、`apercus.tokenizer` 四键与本地资产一致、聊天/模型/请求序号均匹配；此时结果 `source:'actual'`，`componentSources` 分别记录 fixed/history。其他异源、异 tokenizer 或快照不匹配返回 `unavailable + mixed_count_source`；Gateway 未返回 tokenizer 或模型未映射时可显示 `rough` 预览，但不得放行自动压缩。`draft` 为空时 `draftTokens` 固定 512，否则用同一本地来源计数；`historyTokens` 取 `estimateVisibleStoryTokens(messages, {model, source})` 的 `total`，后者不可用时整个调用返回 `unavailable`。`componentAccuracy` 为 `{fixedTokens, historyTokens}`；两项都是 `exact` 时总体 `accuracy` 为 `approx`（下一请求尚未发生），任一项为 `rough` 时总体为 `rough`。混合结果不设置 `countedBy`。

- `status:'unavailable'` 是正常失败结果，不抛异常、不返回 0；调用方不得继续做依赖该计数的预算准入。`reason` 只存稳定类别，不存上游正文。
- `model` 必须是本次实际目标模型 id；测试可强制指定来源。
- `messages` 是只读数据视图，至少含 `messageid`、`text`、`is_system`、`extra[Symbol.for('ignore')]`。真正空文本可返回 `total:0`；非空文本的 0 计数按失败处理。
- `request` 是最终实际发送的请求视图，包含系统提示、消息、工具定义与工具历史；不能用正文拼接字符串代替上游的真实请求封装。返回的 `total` 只是请求输入 token，输出预留由调用方另行相加后与 `requestTokenBudget` 比较。
- `lastRequestSnapshot` 只保存在内存中，记录 `chatId/modelId/catalogRevision/epoch/requestSeq/structureKey/source/tokenizer`、真实 usage 与 fixed/history/recall 分项，不保存请求正文。`estimateNextRequestTokens` 只复用身份全部匹配的快照；结构变化后保留真实 usage 为锚点，用锚点后的本地增量更新。
- `tokenizer` 至少含 `id`、`family`、`encoding`、`version`；版本未知时不缓存计数。成功结果统一返回 `source`；`countedBy?` 只在 Gateway 提供时透传实际计数机制，不与 `source` 同义。`accuracy` 为 `exact` / `approx` / `rough`，面板必须原样显示；`bound:'upper'` 只允许来源明确声明保守上界时出现。
- `estimateNextRequestTokens` 的总体 `accuracy` 只能是 `approx` 或 `rough`；`componentAccuracy` 单独记录 fixed 与 history 的准确度。自动压缩只在两项均为 `exact`、属于 §5.6 允许的 `actual` × `local` 配对且 tokenizer 四键一致时使用合计做预算判断。
- 记忆模块据此做阈值判断、选批和注入截断，不自行实现第二套分词。

### 5.7 缓存、实时锚定与失效

- 组件级缓存复用 `ui/token/count-cache.mjs` 的 2000 条 FIFO/hash 缓存，不另建第二套组件缓存。消息键为 `encoding + textHash + scope`，固定组件键为配置结构 hash；模型/tokenizer 变化时整表清空，不把模型与准确度重复塞进键。
- canonical 文本只做 §5.1 规定的标签剥离，不做会改变 token 的空白、Unicode 或大小写归一化。缓存只保存计数与元数据，不保存正文；只放内存，不写 `chat_metadata`、`localStorage` 或 `sessionStorage`。
- 不建通用 dirty 依赖图。结构变化只递增 epoch/revision，约 600ms 防抖后重建上下文；未变组件靠 hash 命中缓存，宏、世界书递归或工具变化随本次重建重新计算。打字直接忽略；失焦、发送与结构变化才更新。切聊天、换模型、换 tokenizer、目录变化或扩展重载时整表清空。
- 插件不跨请求缓存完整请求计数。Gateway 可能更换上游、改写模型名或引擎请求；完整请求预检由 Gateway 每次返回，是否缓存由 Gateway 自己决定。
- `lastRequestSnapshot` 只保存当前聊天、当前模型的最后一轮真实 usage 与分项，不保存请求正文；包含 `chatId/modelId/catalogRevision/epoch/requestSeq/structureKey/source/tokenizer`。任一身份字段或请求序号不匹配都不得复用。
- 上下文组装器的 framing 预留默认 `{base:3, perMessage:4}`，准确度固定 `rough`，只是插件本地预览假设；调用方可传入已实测的 framing 覆盖，但覆盖值同样不得标成 `exact`。该预留不替代 Gateway 完整请求计数或真实 usage。
- `last-request.mjs` 只负责快照身份校验与 `fixedTokens` 推导；`usage-anchor.mjs` 只负责把四函数得到的真实锚点与本地增量按 0.3–3.0 比例组合，不自行分词、不形成第二套计数接口。`estimateNextRequestTokens` 返回未校准的预计分项；面板与预算展示使用 usage-anchor 组合后的值，并保留「预计」标识。自动压缩只使用 §5.6 允许的 `actual` × `local` 配对，比例越界或身份不匹配时回到未校准值。
- 结构变化先更新本地预览。约 600ms 防抖后可发起官方预览校准；同一时刻最多一个在途请求，最小间隔 3–5 秒，按 seq/hash 丢弃过期响应，429 退避，其他失败保留本地值并标「未校准」。后台摘要、搜索、状态、画像的发送前准入不走这种合并/节流，仍各自请求 Gateway 完整计数。
- ST 1.19.1 dry-run 可取得预设/世界书组装后的消息，但不含输入框新消息、工具注册与全部来源改写；其结果只用于预览校准，不写入真实 usage 锚点。真实发送以 `CHAT_COMPLETION_SETTINGS_READY` 的最终请求视图和主响应 `apercus` 为准。
- 在场角色由纯脚本按名册的正式名与别称在用户发送消息时扫描并即时挂载，swipe / continue / regenerate 在生成开始前补扫；单楼计数可以复用缓存，两者不混为一谈。

### 5.8 外部依赖与主请求观察

分工边界：插件负责可靠的本地文本/组件计数与实时预览；Gateway 负责按实际协议面调用官方计数接口、托管固定 revision 的官方 tokenizer/chat template，并在成功主响应中返回可信真实 usage。插件不直连厂商，不接收厂商 key，也不把网关整套计数与密钥能力搬进浏览器。请求实际走 `chat` 时必须按 Chat Completions 的最终请求计数；`responses` 未启用前不宣称其计数能力可用。

Gateway 预检计数端点 `POST /v1/chat/completions/count`（Gateway `docs/api/api.md` data §8，v2.05 新增、v2.06 / v2.07 修订）接受与 chat 相同的请求视图（含 `tools` / `tool_choice` / `response_format`），按最终外发请求计数，不发送模型请求。插件经自己的 `POST /memory/count` 调用它；当前只接受 `scope:'request'`，未知 scope 按不可用处理。携带工具声明时与 chat 共用工具准入，模型没有登记计数来源时返回不可用。

Gateway v2.08 在成功且 usage 可信的现有 chat 响应中增加保留命名空间 `apercus`，v2.09 进一步冻结流式防绕过与违例压缩拒绝：非流式写 JSON 顶层；流式暂缓上游 `[DONE]`，trusted 成功时写带 `choices:[]` 的最终 SSE `data:` 帧后再下发 `[DONE]`，非 trusted 成功只下发 `[DONE]`；失败、取消、缺失或不可信 usage 不写 `apercus`。字段以 Gateway 契约为准，插件只接受 `source:'actual'`、`accuracy:'exact'`、`scope:'request'` 且完整校验通过的元数据。

ST 1.17.0 / 1.19.1 不通过事件、context 或 chat metadata 向扩展暴露 usage，因此插件增加只读 `fetch` 观察器。安装时捕获原始 `fetch` 引用，插件自己的召回搜索与后台请求使用该原引用，不经过观察器。观察器在用户可见主生成（`GENERATION_STARTED` 的第一个实参 `type` ∈ `normal` / `continue` / `regenerate` / `swipe`，且第三个实参 `dryRun === false`；排除 `quiet`、`impersonate` 与 dry-run）后武装并记录该 `type`。任何非白名单或 dry-run 的 `GENERATION_STARTED` 立即清除许可。第一个 `CHAT_COMPLETION_SETTINGS_READY` 的 `generate_data.type` 必须在同一白名单内且等于武装类型，并满足 `custom`、`custom_url:'https://api.apercus.ai/v1'` 与当前 chat/model/epoch 匹配，才分配唯一 `requestSeq`；否则立即清除许可。许可只对紧随其后的一个目标 POST 生效，匹配 method、URL 与 `JSON.stringify(generate_data)` 的请求体指纹（只保存哈希与长度，不保存正文）；任一不匹配立即清除，不重试猜测。只克隆已配对请求的响应，只接受 `apercus.model === generate_data.model` 且完整校验通过的元数据；`requestSeq` 是观察器内部序号，由一次性 fetch 配对绑定到内存 capture，并用于 `lastRequestSnapshot` / `fixedTokensMeta` 的身份匹配，不是 Gateway `apercus` 字段，响应不携带也不要求回传。不读裸 `usage`。SSE 只在成功到达 `[DONE]` 或 EOF 后接受最终 `apercus`，多个 `apercus` 帧、重复键或歧义帧整次放弃。第三方 Custom 源、其他扩展、召回搜索与 dry-run 全部不克隆、不解析。原响应立即交给 ST，异常全部吞掉，不修改请求/响应，不保存正文。

持久化边界：ST 1.19.1 的 `saveMetadata` / `saveChat` 不绑定目标角色 / 群聊、整份内存状态覆盖（按当前选中的单聊 / 群聊与内存中的整份 chat / `chat_metadata` 保存，`saveMetadata()` 无目标参数，没有按目标校验），不能用于插件写 `apercus_memory` / `apercus_state`；记忆 metadata 统一经 `POST /memory/metadata`（`api.md` plugin-3.7）写当前 `req.user.directories` 下的聊天 JSONL 首行，见 §2.2。本入口只约束这两个命名空间的写回；隐藏与标签剥离仍可经 ST 保存消息。`chat_metadata.integrity` 只是乐观冲突标记，不能防 ST 的 `force:true`、空 slug、关闭 `backups.chat.checkIntegrity`、ST 自身检查与写入之间的竞态、跨标签页，或 ST 用内存中整份 `chat_metadata` 保存覆盖；插件只保证自身请求按 root 串行与冲突拒绝，不宣称绝对 CAS。引导规则：磁盘 `integrity` 缺失 / 空时仅当 `initialize:true`、`expectedIntegrity` 为非空字符串，且目标 header 中 `apercus_memory` 与 `apercus_state` 均缺失或为空对象（`{}`）时允许引导（任一非空或不是缺失 / 空对象 → 409 `metadata_conflict`，禁止覆盖既有无 slug 命名空间），服务端仍生成并写回新 UUID；服务端不能验证该 slug 的内存 provenance，依赖 ST 用户边界内受信的严格同源已认证调用方遵守写者规则。引导成功后磁盘已有新 slug，后续携带旧内存 slug 的并发写按 409 `metadata_conflict` 处理。写者规则（客户端规则，服务端不验证 provenance）：本聊天尚无本路由返回 slug 时恒发 `initialize:true`（磁盘非空时仍严格比较，不会绕过）；已有本路由返回 slug 后发 `initialize:false`。写者的 `expectedIntegrity` + `patch` 同快照捕获、`target` + 聊天加载 epoch 捕获与 200 后原子应用内存、409 仅重载仍匹配的当前聊天见 §2.2 与 `api.md` plugin-3.7；空文件 / 损坏 header / 非对象 `chat_metadata` 按 `metadata_write_failed` 失败，目标指纹变化按 `metadata_conflict` 处理。

网关计数契约以 Gateway 仓库为准，本仓库不定义端点或字段。上下文上限使用插件公共设置 `requestTokenBudget`，不读取 ST 上下文设置，也不要求 Gateway 新增模型窗口字段。插件不记录原始请求正文，不读取或持久化原始 key。

`requestTokenBudget` 是插件自己的用户可配上限，不是模型真实窗口。设置过高时上游可能拒绝请求，插件按普通请求失败处理，不伪造成功，也不静默修改 ST 或 Gateway 配置。

正式后台准入只接受 Gateway 提供的官方完整请求计数或固定 revision 的官方开放权重计数；逐楼与可见故事使用插件本地计数。检索用途授权未落地前，依赖它的能力不得假装可用。`requestTokenBudget` 上限读取失败时，硬预算功能保持不可用，不能用固定常数或 `contextTokenBudget` 填补。

摘要请求还依赖上游的结构化输出能力：支持 `response_format: json_schema`（或等价函数调用约束）时按 `SUMMARY_EVENT_SCHEMA` 约束；不支持时退化为 prompt 内嵌 schema + 本地校验 + 一次重试。该能力未确认前不得假定结构化输出可用。

### 5.9 验证

- 每家厂商至少一组 fixture：模型 id、预期 family / encoding、允许来源、准确度与硬预算是否放行。
- 覆盖 P0 / P1：只有本次 `/models` 返回的 id 才启用；目录移除模型后立即降级为不可用。
- 覆盖 Spark-X2.5 / X2.6 共享文本 tokenizer 但 chat template 不同，闭源 SparkDesk / 4.0 不得套用开放权重 tokenizer。
- 覆盖 OpenAI Responses、Anthropic Messages、Google `countTokens` 的完整请求 fixture，确认 system、messages、tools 与消息封装都计入。
- 覆盖官方开放权重 fixture：tokenizer、chat template、special tokens 与配置来自同一 Hugging Face revision；revision 缺失、checkpoint 不匹配或 template 缺失时不得标 `exact`。
- 覆盖本地 tokenizer 静态资产与许可证、官方模型映射、Worker 初始化失败、encoding 级 `exact` 不得冒充完整请求 `exact`、未知模型只可用本地资产出 `rough` 预览而不得标 `exact`。
- 覆盖组件缓存命中与 revision 失效、宏/世界书/工具变化后的重建、切聊天/模型/tokenizer 清空、打字不触发计数。
- 覆盖真实 usage 锚点、锚点后增量、0.3–3.0 校准边界、delta 非正、过期响应、混合来源拒绝与 429 退避。
- 覆盖 `fetch` 观察器来源门控：Apercus 主请求才克隆；method/URL/请求体指纹、chat/model/epoch 任一不匹配即放弃，观察器内部 `requestSeq` 用于与同次 fetch 的 capture 配对，并用于 `lastRequestSnapshot` / `fixedTokensMeta` 身份匹配；主线武装后并发 `generateRawData`/quiet 请求、非白名单 `GENERATION_STARTED` 或类型不一致的 `SETTINGS_READY` 必须清除许可；第三方 Custom、其他扩展、quiet、召回搜索与 dry-run 不克隆/不解析；只接受 `apercus`，裸 `usage`、多个 `apercus` 帧、重复键与歧义 SSE 不影响原响应。
- 覆盖 Gateway JSON/SSE `apercus`：trusted 成功才写、流式最终帧在 `[DONE]` 前、失败/取消/缺失/untrusted 不写、上游同名键剥离或覆盖。
- 覆盖 ST dry-run 预览边界：不含输入框新消息与完整工具/来源改写，不得写成真实 usage。
- 覆盖未知模型可用本地资产出 `rough` 预览，但不得标 `exact`、不得进入预算准入；OpenAI-compatible 第三方模型同样不得套用 OpenAI 的精确声明。
- 覆盖官方接口返回 estimate、超时、失败、多模态请求计数不可用，以及 tokenizer 版本未知、缓存命中与失效。
- 覆盖 `rough` 可以提示但不能通过硬预算门槛；搜索在缺少精确计数时按 `empty + consumed:true` 收口。
- 覆盖 `/memory/metadata` 严格请求：缺键 / 多余键、类型、4 MiB 上限、任意层级 `__proto__` 键拒绝但允许 `ext.constructor` / `ext.prototype` 等普通键、`patch` 至少一键且值为对象、整命名空间替换不递归 merge、单聊 / 群聊 target 形状、`avatarUrl` 必须以 `.png` 结尾、标识符 canonical 校验（点段、路径分隔符、控制字符、Windows 保留字符 / 设备名 / 尾部点空格）、symlink / reparse 与真实路径越界。
- 覆盖目标文件读写：single 去末尾 `.png`、group 路径、目标不存在 404、空文件 / 损坏 header / 非对象 `chat_metadata` 500 `metadata_write_failed` fail-closed、只解析首行 header 并保留 BOM / 原换行风格 / 后续消息字节；解析与重建依据的完整字节、`dev/ino/size/mtime/内容指纹` 必须来自同一次读取或同一 fd 快照，不得读取后重新捕获写前指纹，读取期间发现变化直接 409 `metadata_conflict`。
- 覆盖 integrity 与持久化：非空严格相等、磁盘 `integrity` 缺失 / 空时仅 `initialize:true`、非空 `expectedIntegrity` 且目标 header 中 `apercus_memory` 与 `apercus_state` 均缺失或为空对象时允许引导（服务端仍生成并写回新 UUID，不写回旧内存值，`initialize:true` 不绕过非空磁盘值严格比较，引导成功后携带旧内存 slug 的并发写 409；任一命名空间非空或不是缺失 / 空对象 409 `metadata_conflict`，禁止覆盖既有无 slug 命名空间；服务端不验证内存 provenance，信任边界为 ST 用户边界内受信的严格同源已认证调用方）、写者对本聊天尚无本路由返回 slug 时恒发 `initialize:true`（磁盘非空时仍严格比较，不会绕过）、已有本路由返回 slug 后发 `initialize:false`、每次成功生成新 UUID 写头并只在成功响应返回新 slug、错误与日志不回显路径 / patch / 旧新 slug / 聊天内容、不一致 409、`expectedIntegrity` 与 `patch` 同一命名空间快照捕获、刷新 token 或重读命名空间后必须重算 `patch` 否则按 409 处理、按 root 串行、整文件字节与 `dev` / `ino` / `size` / `mtime` / 内容指纹来自同一次读取或同一 fd 快照、同目录随机 `O_EXCL` 临时文件、写完复核目标指纹再原子 rename、写入复核目标指纹变化 409 `metadata_conflict`、任何失败保留原文件并清理临时文件、500 `metadata_write_failed`、独立限流 60 次/分/root。
- 覆盖隐藏与 Entry 写回顺序：先经 `/memory/metadata` 持久化 `status:'ok'`、`sources[].hiddenByMemory:false` 的 Entry，第一步失败不隐藏；成功后才调用 `hideChatMessageRange`，隐藏并读回成功后再写 `hiddenByMemory:true`；最后一步失败保留 `hiddenByMemory:false` 供可见性扫描修复；任何失败不得留下无 Entry 的隐藏楼；自动压缩、存量回填与手动重摘同序，手动重摘旧 Entry 清理也不得留下无 Entry 的隐藏楼。
- 覆盖写者与残留边界：写者发起时捕获 `target` 与聊天加载 epoch；仅 200 且当前 `target` / epoch 仍匹配时原子更新 ST 内存中本次 `patch` 对应的 `apercus_memory` / `apercus_state` 命名空间（一个或两个）与 `chat_metadata.integrity`，否则丢弃响应；任何失败不改内存；所有记忆 metadata 写者经 `/memory/metadata`，409 丢弃本次写并仅在仍匹配时重载当前聊天、不自动重试，画像仍写 `extension_settings`；ST `saveMetadata` / `saveChat` 不绑定目标角色 / 群聊、整份内存状态覆盖；本路由只约束 `apercus_memory` / `apercus_state` 写回，隐藏与标签剥离仍可经 ST 保存消息；integrity 不防 `force` / 空 slug / 关闭检查 / ST 检查写入竞态 / 跨标签页，不把插件串行与冲突拒绝写成绝对 CAS。
- 测试只使用 stub / fixture，不代表真实 Pass、真实 Gateway 或真实 ST 验收。

### 5.10 调用与成本边界

- 压缩：每批 1 次摘要请求；失败自动重试 1 次，单批最多 2 次。每轮最多 5 批，即每轮最多 10 次请求；到上限仍高于阈值时暂停，下一次触发继续。批次数由 token 预算决定，不设固定楼数。
- 实体：`entities` 与综合短摘要 `s` 在同一次请求里写出，不单独调用；实体索引随下一批压缩请求带回模型。
- 召回：每次 recall 最多 3 轮生成请求、5 次工具调用，不重试；最坏 3 次请求。每轮输入含系统提示、人物名册、3 条消息快照、工具定义与本轮已回传的工具结果，都计入 `requestTokenBudget`。
- 状态：按 `analysisInterval` 每 N 楼（条消息）在生成结束后派发 1 次分析请求，一次请求读取新增楼层、名册与状态块，不按角色拆分；每个窗口只发 1 次（只有模型输出不合格时自动重发 1 次；请求失败不重发，停下等用户手动重试，见 `long-term-state.md` §4）；手动触发同样一次一个窗口。在场角色在用户发送消息时由名册名字扫描并即时挂载，swipe / continue / regenerate 在生成开始前补扫。画像学习不自动触发，只在用户对某份画像点“应用并学习”时发 1 次。
- 检索依赖网关工具调用权益、`requestTokenBudget` 上限与精确请求计数（§4.2、§5.5）；任一缺失时按 `empty` 并置 `consumed:true`，不派单、不降级为全量摘要注入，也不伪造成功。
- 超预算或额度不足：压缩暂停并保留失败；召回 `empty`；状态不写回。
- 面板显示调用次数、组件分项、tokenizer、本地预览/官方预检/实际 usage 状态与准确度；不新增自动扩容或隐性重试。结构校准按 §5.7 合并并限频，逐键与逐条消息不访问 Gateway。

### 5.11 提示词缓存与摘要复用

- Gateway 当前没有 LLM 响应缓存、本地前缀缓存或 token 计数缓存；只透传上游 prompt caching 相关字段并记录 `cached_tokens`。本模块不新增 Gateway 摘要响应缓存，避免旧摘要、跨聊天污染和隐私扩散。
- 摘要结果复用依赖 Entry 的 `sources + hash`：来源未变时不再调用模型；来源变化时标 `stale` 并重摘。这是“避免调用”，不是提示词缓存。
- 摘要请求使用自身固定的 system prompt、schema 与工具顺序，不要求与主对话共享前缀，也不单列缓存模块或额外复用任务；上游能命中多少算多少，不为追缓存改变摘要任务。
- 上游提示词缓存按稳定前缀命中。摘要请求固定按「摘要 system prompt → 内嵌 schema（仅不支持结构化输出时）→ 稳定说明」排列；批次 id、时间、聊天 id、来源坐标、实体索引和批次正文等变量放在后面，动态内容不得插入稳定前缀。
- 同一聊天、同一摘要模型和同一任务尽量保持模型参数、工具定义及顺序稳定；供应商支持 `prompt_cache_key` 时使用稳定键，不按批次随机变化。
- 实体索引会随批次变化，因此放在稳定前缀之后、批次正文之前；它只影响其后缀的命中，不能污染 system/schema 前缀。
- 压缩结果回填主对话不可避免会改变主对话前缀；这是正常成本，不为了追缓存而保留已经压缩的旧正文。摘要请求自身仍可通过稳定前缀获得缓存折扣。

## 6. 助手工具契约（V1）

以下工具归记忆检索数据面，助手只按 `memory-assistant.md` 的权限与确认流程调用；所有写工具都要用户先在对话里明确同意。

| 工具 | 类型 | 说明 |
|---|---|---|
| `memory_search` | 读 | 与召回搜索 `read_summaries` 同一套检索逻辑：关键词从摘要里匹配，不调模型。不带条件即列出全部摘要；`scope` 另列 `excluded` 墓碑与未解决 `failures`。包含 `stale` / `orphan` 并返回 `status`，供助手检查失效摘要；命中的摘要直接带回对应原文楼层 |
| `memory_get` | 读 | 按 `id` 返回完整 Entry；可编辑字段以 `memory_patch` 的入参 schema 为准，不重复附带结构定义 |
| `memory_patch` | 写 | 两种用法，分开调用：改一条摘要的 `s`、`entities`（必须带 `expected_rev`，系统字段只读）；或编辑人物名册（`characters` 操作数组，操作与 LLM 报的名册改动同一套，见下） |
| `memory_resummarize` | 写 | 按 `batchId` 重做一个压缩区间。请求形式与首次压缩相同（同一 system prompt、schema、实体索引与摘要画像），只把输入换成该区间的楼层 |
| `config_get` / `config_patch` | 读 / 写 | 摘要配置的读写（`scope:summary`）；入参与返回见 `memory-assistant.md` §3.2 |

读工具与写工具 `memory_patch`、`memory_resummarize` 的入参与返回：

| 工具 | 入参 | 返回 |
|---|---|---|
| `memory_search` | 全部可选：`scope`（`entry` 默认 / `excluded` / `failure`）、`status`（`ok` / `stale` / `orphan`）、`entity`（实体名或别名，先经人物名册展开为该角色的全部叫法再匹配）、`q`（多词关键词数组）与 `q_mode`（`any` / `all`），同 `read_summaries`，纯文本匹配，不调模型、`from` / `to`（楼层范围）、`cursor`、`limit`（默认 20，上限 50）。除 `scope` 外的筛选只对摘要生效 | 摘要：`{items:[{id,batchId,s,entities,status,rev,messageids,sources:[{messageid,role,text}]}],next?}`，`sources` 是该摘要对应的原文楼层，插件藏的、用户手动藏的都读，楼层已删除的不带正文，正文有字数上限、超出标 `truncated`；`excluded`：`{items:[{messageid,hash,batchId,at}],next?}`；`failures`：`{items:[{id,at,kind,messageids,hashes}],next?}` |
| `memory_get` | `{id}` | 完整 Entry |
| `memory_patch` | 改摘要：`{id, patch:{s?, entities?}, expected_rev}`，`patch` 只接受可编辑字段 `s`、`entities`。改名册：`{characters:[…]}`，元素为 `{op:'new', name, aliases?}` / `{op:'alias', name, alias}` / `{op:'merge', from, into}`，与 LLM 报的名册改动同一 schema（见 `long-term-state.md` §4）；名册没有修订号，这一用法不带 `expected_rev`。一次调用只用一种用法 | 改摘要：该 Entry 的新 `rev`；`expected_rev` 对不上整次拒绝、不写入。改名册：应用后的名册（每个角色的正式名、别称与是否「始终注入」，不返回内部 `id`）；合并只改名册，被并入角色的状态块按摘要侧报合并的规则留给下一次状态分析。校验不过返回字段级错误，整次不写入 |
| `memory_resummarize` | `{batchId}` | 返回新 Entry 的 id 列表。执行前重新核对该区间全部来源的坐标与 hash，任一变化或该批次条目集变化，整次拒绝并回报 |

坐标失配的 `stale` Entry 在手动重摘前也必须先按 §3.5 重新定位来源：每个来源在当前 `chat[]` 中唯一命中 `hash/role` 才更新坐标并读取，缺失或多义时整次拒绝，不读旧坐标、不写半成品；`memory_resummarize` 按 `batchId` 取来源的规则不豁免这一步。

Entry 的编辑面只含 `s`、`entities`。`id`、`batchId`、`sources`、`messageid`、`hash`、`hiddenByMemory`、`rev`、`role`、`status` 都是系统字段，只对字段级工具只读；重摘、删楼回滚由插件改写。

## 7. 边界

- 摘要、画像与原文可能含隐私；摘要只在检索/助手请求或召回原文放不下时按事件降级注入中出现，不作为常驻上下文。
- 隐藏原文只进助手工具结果或命中后的注入，不另存、不跨聊天；召回搜索模型只读摘要（含内联 `entities`）。
- 插件不改聊天文字（剥离召回标签除外）、不自动重编号、不把用户删掉的正文恢复出来。
- 与 ST 自带 Summarize 二选一；检测到同时开启只提示，不自动修改对方设置。
- 记忆 metadata 只经 `POST /memory/metadata`（plugin-3.7）写当前用户聊天文件；`chat_metadata.integrity` 不是安全边界或绝对 CAS，残留绕过面见 §5.8。
- Gateway 相关能力以 Gateway 仓库批准契约为准；本仓库不单方面新增字段、错误码或权限。

## 8. 实现归属与验证

- UI 侧负责标签捕获与剥离、`setExtensionPrompt` 注入、ST 事件监听、摘要面板与手动操作。
- 服务端侧负责凭据、固定上游与 secret 边界；网关字段不得扩散到 UI 或文档；记忆 metadata 的服务端持久化（当前用户聊天 JSONL 首行，按 root 串行、临时文件与原子 rename）只由 `POST /memory/metadata` 负责，客户端写者写 `apercus_memory` / `apercus_state` 时统一走该入口，不用 ST `saveMetadata` / `saveChat`；隐藏与标签剥离仍可经 ST 保存消息。
- 纯函数、validator 与状态机用 `node --test` + fixture 验证；Gateway 计数契约 stub、准确度、降级与插件缓存按 §5.9 覆盖。调度测试覆盖 95% 预计总输入触发、`compressionTargetTokens` 目标、512 单位四舍五入整楼保留、预算护栏自动少留楼、最新 1 楼保护、单楼超预算跳过与 5 批上限；召回预算测试覆盖 `ready` 按计划量预留、`searching` / `empty` 预留 0、第 4 个起的命中事件只注入摘要、剩余空间不足时按“原文 → 整事件摘要 → 丢弃”降级。新增 `ui/token/`、`ui/memory/` 时同步扩展 `npm run check`。
- 分词器是调度、选批、注入上限与硬窗口功能的前置闸门：Gateway 计数契约、准确度、降级、缓存与请求计数测试未通过前，相关功能保持不可用，不用粗估冒充精确计数放行。
- 测试不接真实 ST/网关；实现批需同步 AGENTS.md 的硬边界：两个 `chat_metadata` 命名空间经 `POST /memory/metadata` 唯一入口写入、`extension_settings` 画像不入该路由与四类模型调用。
- 验收门控：三篇文档的状态从「设计稿，未实现」改为「可用」前，必须在本地实机 ST 上跑通冒烟，并写下实际加载的版本号；未实测的版本不得写进文档或面板（AGENTS.md 第 8 条）。`node --test` 与 `npm run check` 通过只是前置，不等于验收。
- 冒烟范围：标签捕获与剥离（含切换、删除、回退 swipe 后不回灌）；压缩触发、批次收口与隐藏；删楼回滚与解隐；原生取消隐藏后的 `stale` 标记；召回的实体筛选、注入与清除；长期状态注入；摘要面板的手动操作；记忆 metadata 写回（含 409 冲突丢弃并重载、过期 target / epoch 响应丢弃与失败不改内存）。
- 所需模型的精确分词、检索授权或 `requestTokenBudget` 上限未就绪时，对应能力在面板显示为不可用；依赖它们的功能不标「可用」，召回按 `empty + consumed:true` 收口。
