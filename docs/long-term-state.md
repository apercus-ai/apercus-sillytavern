# 长期状态与画像 — 框架设计

**状态：设计稿，未实现。** 本文只定义长期状态与用户画像的框架、数据和协议，不含实现代码。
**待拍板：** 具体的数据结构、字段与工具定义（标题带「待拍板」的小节）尚未定稿，最终决策与设计由同伴负责，拍板前不得据此实现；§9 的取舍同样待拍板。
**范围：** 角色长期字段、在场判定、动态注入、分析调度、手动编辑与画像学习。摘要与召回见 `memory-retrieval.md`，助手见 `memory-assistant.md`。

## 1. 目标

为在场角色维护关系、约定、规则、人物弧光和一句话变化原因（带起因楼层）；只注入当前可见场景相关的角色状态。用户画像记录用户希望模型如何总结与互动的偏好，供摘要生成、状态/画像分析和助手请求使用。

长期状态与摘要是两条独立维护系统：摘要不维护长期字段，长期状态也不读取摘要。状态分析在压缩前触发，输入为当前可见的全部楼层；在场角色在用户发送消息时由纯脚本扫描并即时挂载，swipe / continue / regenerate 在生成开始前补扫。不按固定楼数轮询，不维护分析 cursor。

## 2. 状态数据模型（待拍板）

### 2.1 存储

```text
chat_metadata.apercus_state = {
  schema: 1,
  epoch: number,              // 异步结果护栏；切聊/加载、角色改名、分析输入来源失配时 +1
  blocks: { "<avatar>": StateBlock },
  recentDiffs: [ { at, npc, changes: [ { path, before, after } ] } ],
  previous: { "<avatar>": StateBlock } | null,
  history: [ { at, npc, kind, from, to } ],
  config: StateConfig
}
```

- 键是角色头像文件名；`CHARACTER_RENAMED` 触发时在内存会话中记录旧→新头像映射，并迁移当前聊天的 `blocks`、`previous`、`recentDiffs` 及历史记录中的角色键，再递增 `apercus_state.epoch`，在途分析结果按旧 epoch 丢弃。ST 随后可能连续重载当前聊天（更新过往聊天时尤甚），故事件内写盘可能被丢弃：每次 `CHAT_LOADED` / `CHAT_CHANGED` 先执行下一条打开聊天归一化，再仅在映射仍挂起时重放，最后才做来源核对；第一次重放后立即用当时当前聊天的保存能力非防抖持久化迁移后的 `chat_metadata.apercus_state`，持久化成功即从会话挂起映射中移除该旧→新关系，失败才保留给后续加载重试。
- `epoch` 在聊天切换/加载、角色改名与分析输入来源失配时递增，在途分析结果按旧 epoch 丢弃。单聊/群聊重生成、toolcall 占位清理与用户删除不维护分析进度；只影响本次分析输入的来源核对。
- 每次 `CHAT_LOADED` / `CHAT_CHANGED` 都在来源核对前执行打开聊天归一化（不只限于其它已关闭的聊天）：按可见消息的 `original_avatar` 归一旧键。单聊消息没有 `original_avatar`，若当前头像键不存在且旧键只剩唯一一个，按改名残留迁移该唯一键；有多个旧键或无法确定时提示用户迁移或丢弃（口径待拍板），不猜。页面重载丢失会话映射后也走这条恢复规则。
- `recentDiffs` 最多 3 条，只存手动「应用」时的状态字段改前/改后值。
- `history` 最多 20 条，只记状态变化元数据：`kind` 是写入来源（`apply` / `assistant` / `analyze`），`from` / `to` 是写前 / 写后的 `rev`；纯「保存」不写这两类记录。
- `previous` 只保留打开本次编辑时的一版快照，用于撤销与 diff。

### 2.2 核心字段

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["rev", "why", "whyFrom", "rel", "commit", "rule", "arc"],
  "properties": {
    "rev": {"type": "integer", "minimum": 1, "readOnly": true},
    "why": {"type": "string", "minLength": 1, "maxLength": 80},
    "whyFrom": {"type": "array", "maxItems": 2, "items": {"type": "integer", "minimum": 1}},
    "rel": {
      "anyOf": [
        {"type": "null"},
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["kind", "since"],
          "properties": {
            "kind": {"type": "string", "maxLength": 20},
            "since": {"type": "integer", "minimum": 1},
            "note": {"type": "string", "maxLength": 40}
          }
        }
      ]
    },
    "commit": {
      "type": "array",
      "maxItems": 12,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "by", "text", "status", "since"],
        "properties": {
          "id": {"type": "string", "pattern": "^A[0-9]+$"},
          "by": {"enum": ["npc", "user", "both"]},
          "text": {"type": "string", "maxLength": 60},
          "status": {"enum": ["open", "done", "broken"]},
          "since": {"type": "integer", "minimum": 1},
          "due": {"type": "string", "maxLength": 40}
        }
      }
    },
    "rule": {
      "type": "array",
      "maxItems": 6,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "text", "since"],
        "properties": {
          "id": {"type": "string", "pattern": "^R[0-9]+$"},
          "text": {"type": "string", "maxLength": 60},
          "since": {"type": "integer", "minimum": 1}
        }
      }
    },
    "arc": {
      "type": "object",
      "additionalProperties": false,
      "required": ["stage"],
      "properties": {
        "stage": {"type": "string", "maxLength": 15},
        "moments": {
          "type": "array",
          "maxItems": 5,
          "items": {"type": "string", "maxLength": 60}
        }
      }
    },
    "ext": {
      "type": "object",
      "additionalProperties": {
        "type": "object",
        "additionalProperties": false,
        "required": ["value"],
        "properties": {
          "value": {"type": "string", "maxLength": 120},
          "since": {"type": "integer", "minimum": 1},
          "note": {"type": "string", "maxLength": 80}
        }
      }
    }
  }
}
```

- `rel:null` 表示关系未知，渲染时省略关系段；已知关系必须给出 `kind` 与 `since`。
- `why` 是这次核心变化的一句话原因，不替代 `arc.stage`，也不记录第二份剧情摘要。
- `whyFrom` 是引起这次核心变化的来源楼层，最多 2 个，与 `since` 同为 1 起序号；只用于面板按楼层反查摘要事件（减 1 得到 messageid），不参与注入过滤，分析请求也不读摘要。
- `arc.stage` 是角色当前所处的阶段；`arc.moments` 是把角色推到这个阶段的关键时刻，按时间先后排列，每条一句话，写“发生了什么 → 改变了什么”。
- 无核心变化时保留旧 block、旧 why 和旧 rev，不写回。
- `since` 与 `whyFrom` 使用 1 起消息序号，即 `messageid + 1`；摘要工具使用 0 起 messageid，不能混用。分析请求内一律 0 起：输入 baseline 的 `since` / `whyFrom` 先 −1，模型输出 0 起，插件写回时对所有 `since` / `whyFrom` 统一 +1；保留项不得把 1 起值原样带回。
- `rev` 由插件写回时递增；分析模型输出 schema 为 §2.2 去掉 `rev` 与 `ext`，且 `since` / `whyFrom` 的 `minimum` 改为 0。校验按模型输出的 0 起坐标执行，+1 只在写回存储时发生。
- 助手可按 schema 修改核心字段的值，增删 `commit` / `rule` 条目、`arc.moments` 与 `ext` 字段；不能增删核心字段本身。

### 2.3 配置（`STATE_CONFIG_SCHEMA`）

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["rev", "enabled", "maxCommit", "maxRule", "maxInjectChars"],
  "properties": {
    "rev": {"type": "integer", "minimum": 1, "readOnly": true},
    "enabled": {"type": "boolean", "default": true},
    "maxCommit": {"type": "integer", "minimum": 0, "maximum": 12, "default": 12},
    "maxRule": {"type": "integer", "minimum": 0, "maximum": 6, "default": 6},
    "maxInjectChars": {"type": "integer", "minimum": 256, "maximum": 20000, "default": 2000}
  }
}
```

`maxCommit` 不得超过核心 schema 的 12，`maxRule` 不得超过 6。`maxCommit` / `maxRule` 是写入硬上限：分析输出 schema 的 `maxItems` 取配置值，分析写回超过时按最早整条丢弃，助手 `state_patch` 超过则整次拒绝；注入也按该值。状态模块不读取摘要配置，也不使用定期楼数、分析窗口或在场 token 窗口配置。

`rev` 初始为 1，由插件在每次写回配置时递增；设置面板与 `plugin_config` 共用这一条写入路径，`plugin_config` 写入必须带 `expected_rev`，`rev` 本身不可改。

## 3. 在场判定与动态注入

### 3.1 在场

在场角色由纯脚本关键词索引判定，不调用模型，不使用 token 窗口。索引来源为角色头像、显示名与 Vespera 在状态/画像结构中定义的别称字段；扫描当前聊天中全部可见楼层，命中任一名称或别称，或该角色是可见消息的发言者，即视为在场。群聊使用消息的 `original_avatar`；单聊消息没有该字段时回退到当前角色头像。`CHARACTER_RENAMED` 后若消息仍带旧 `original_avatar`，按事件提供的 old→new 映射归一；映射只在当前会话保留，不持久化。无法归属角色的消息不参与状态注入。`extra[Symbol.for('ignore')]` 是 `Symbol.for('ignore')` 运行时标记，JSON 持久化会丢失，不得作为持久化可见性字段。

关键词匹配必须按脚本规则做边界处理：拉丁字母按词边界，CJK 按连续子串；命中后去重，不做模糊拼写或模型推断。别称字段的具体结构由 Vespera 定，脚本只读该字段；字段未定前只用头像与显示名，不猜别名。

在场刷新时机：用户消息发送时（`MESSAGE_SENT`）扫描并即时挂载，确保用户刚发的内容也进入判定；`swipe` / `continue` / `regenerate` 在 `GENERATION_STARTED` 后、请求拼装前补扫；`CHAT_LOADED` / `CHAT_CHANGED` 先清空等待下一次扫描。扫描只做字符串匹配，不调用模型、不发网络请求；聊天特别大时使用增量索引或按消息 hash 缓存，避免每次全量重扫。

刷新结果是当前会话内存中的 `presentAvatars`，只用于本轮注入，不写入 `chat_metadata`。挂载前先清除旧的 `apercus_state_*` 注入，再仅为 `presentAvatars` 设置状态块；用户新消息提到新角色时在同一轮补挂。

`quiet` / `impersonate` / dry run 不挂状态块；正常生成前若发现残留，先清除再按当前 `presentAvatars` 重建。

### 3.2 注入

每个在场角色一条扩展注入，key 为 `apercus_state_<avatar>`，位置 `IN_CHAT`、role `system`、depth 4，排在 recall 块之后；注入只按刷新后的 `presentAvatars` 挂载或清除，不在 filter 内重新扫描。角色离开场景时清除对应注入，重新出现时自动恢复。`CHAT_CHANGED` / 重载会清空 ST 的 `extension_prompts`（`clearChat`），状态块与 recall 注入需在下一次请求拼装前重设。

渲染顺序：

1. `变化原因：{why}`
2. 关系
3. 约定
4. 规则
5. 人物弧光（阶段与关键时刻）
6. `ext`

过滤规则：

- `since` 只记录状态建立时的来源楼层，不用于注入过滤；避免删楼后旧坐标误过滤。在场角色的状态块按预算完整注入，面板仍显示全部来源。
- 单角色块受 `maxInjectChars` 限制；超限时先省略 `ext`，仍超限再按 `arc.moments`、`commit`、`rule` 的顺序从最早整条删除；`why`、`rel` 与在场判定不省略，不注入半条约定或规则。
- 状态块是背景长期状态，当前可见剧情优先；若两者冲突，以当前剧情为准，注入内容不得让模型忽略最新剧情。
- 状态块内容必须对用户完全可见可改，不得注入未展示内容。

## 4. 分析流程

- 每个角色独立维护 block 与 busy 状态，不维护 cursor。
- 触发方式：压缩触发时先快照当前可见的全部楼层并派发状态分析，再执行压缩；压缩不等待状态分析完成。也可手动触发。状态分析失败不阻塞压缩，但面板必须提示状态可能过期；两条流程互不写对方的数据。
- 自动输入：该角色当前 block（不含 `ext`），加当前可见的全部楼层，按时间从旧到新排列。不额外裁剪，不读取摘要，也不维护“上次分析到哪”的进度。手动触发时同样分析当前可见的全部楼层。
- 每条消息最多 800 字，并带 `messageid`。状态分析请求总量（block、画像基线、当前可见楼层、系统提示与输出预留）不得超过记忆模块公共设置 `requestTokenBudget`；超出时按不可用处理，不临时裁楼、不拆批。该值是用户在插件中配置的请求预算，不是模型真实窗口，也不要求 Gateway 或 ST 新增字段。`requestTokenBudget` 缺失或非法时按不可用处理。请求计数按 `memory-retrieval.md` §5.5 准入，计数不可用或请求失败时不派发、不写回。
- 画像 `text` 作为独立偏好基线下发，不与剧情消息混合，不作为剧情事实。首次分析以空 baseline 为输入，base rev=0，模型必须输出完整核心字段（`why` 不得为空）；写回前若仍无 block 才创建 rev=1 的初始 block，若期间已有 block（用户手动创建）则丢弃本次结果。首窗无核心变化、模型无法给出完整核心字段时按 `invalid_output` 处理，不建 block。
- 输出：核心字段覆盖式更新；`ext` 不被自动分析覆盖。`arc.moments` 由模型带着旧节点一起输出，超过 5 条时插件保留最近的 5 条。写回前把校验后的输出（`since` / `whyFrom` 还原为 1 起）与旧 block（去掉 `rev`）做结构化深比较；完全相等才按无变化处理，否则写回并 `rev` +1。
- 成功后有核心变化写回新 block、递增 rev、生成 `why` 与 `whyFrom`；无变化不写 block、不递增 rev。`since` 记录建立时的楼层，不因后续删楼重写；分析输入来源失配导致结果丢弃时，不改写旧 block 的 `whyFrom`。
- 分析开始时记录 base rev（首次分析为 0）、发起时的 `epoch` 与本次输入楼层的 `messageid + hash/role/npc` 快照；快照只保存在本次请求的内存中，不持久化。写回前在锁内复核 rev、epoch 未变，且输入楼层每楼仍在原坐标匹配该快照，任一变化就丢弃本次结果、不覆盖。这同时覆盖删除、插入、swipe/continue 改写与用户编辑；「用户正在编辑」指面板存在未保存修改，编辑期间不自动写回。
- 失败或用户正在编辑导致未写回时只回报，不阻塞压缩，也不存在 cursor 需要推进。失败不自动补跑旧输入，下一次压缩前重新分析当前可见全部楼层；用户需要时手动重试。

## 5. 校验与手动编辑

### 5.1 校验

所有写入复用同一 validator：字段类型、长度、数组上限、id 模式、`since` / `whyFrom` 坐标、`rev` 与 `ext` 结构。助手写入额外检查 `expected_rev`，冲突时整次拒绝。

### 5.2 三个按钮

| 操作 | 行为 |
|---|---|
| 保存 | 写回 block、递增 rev、更新注入；不写 recentDiffs/history，不调用 AI |
| 应用 | 与 previous 比较，写回 block、递增 rev、更新注入；diff 写 recentDiffs/history；异步触发画像学习；无 diff 不记录、不调用模型 |
| 撤销 | 恢复 previous、递增 rev、更新注入；不写记录、不触发画像分析 |

手动编辑是基线能力，不依赖助手。自动更新不得静默覆盖用户修改。

## 6. 用户画像

### 6.1 存储（`PROFILE_SCHEMA`，待拍板）

```text
extension_settings.apercus_state_profile = {
  schema: 1,
  text: string,
  guidance: string,
  entries: [ { id, kind, text, at, source } ],
  locked: boolean,
  shallowCount: number,
  updatedAt: number
}
```

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["schema", "text", "guidance", "entries", "locked", "shallowCount", "updatedAt"],
  "properties": {
    "schema": {"const": 1},
    "text": {"type": "string", "maxLength": 12000},
    "guidance": {"type": "string", "maxLength": 12000},
    "entries": {
      "type": "array",
      "maxItems": 40,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["id", "kind", "text", "at", "source"],
        "properties": {
          "id": {"type": "string", "maxLength": 64},
          "kind": {"type": "string", "maxLength": 32},
          "text": {"type": "string", "maxLength": 200},
          "at": {"type": "integer", "minimum": 0},
          "source": {"type": "string", "maxLength": 32}
        }
      }
    },
    "locked": {"type": "boolean"},
    "shallowCount": {"type": "integer", "minimum": 0, "maximum": 3},
    "updatedAt": {"type": "integer", "minimum": 0}
  }
}
```

- `text` 是 memory.md 性质的可编辑全文，不开放任意文件路径。
- `guidance` 是手动/助手确认的指导基线，自动维护不覆盖。
- 画像跨聊天共享，由 ST `/api/settings/save` 写入当前用户 `settings.json`；插件不直接写 localStorage/sessionStorage。
- `updatedAt = max(Date.now(), 旧值 + 1)`，保证同一毫秒连续写入也不同。
- `entries[].id` 生成后稳定，助手按 id 定点修改，不靠数组下标。
- 去重使用规范化后的二元组 Dice，阈值 0.8；超过 40 条删最旧。
- `text` 的渲染格式唯一：`guidance` 原文在前，空行后按 `entries` 的 `at` 升序（同 `at` 按 `id`）逐条一行，固定 `[kind]` 前缀；直接改 `text` 时 `guidance := 新 text`；超过 `text` 的 maxLength 时先丢最旧 entries。

### 6.2 学习流程

**浅度**：手动「应用」时运行。

- 输入：本次表单与 previous 的字段级 diff，不带整块、不带剧情。
- 输出：最多 2 条 preference、1 条 mistake，每条不超过 80 字。
- 合并进 entries 并重新渲染 text。浅度失败不递增 shallowCount，下一次「应用」重试；深度失败后在下一次「应用」或手动触发时重试。

**深度**：累计 3 次浅度或用户手动触发。

- 输入：最近 3 条 recentDiffs、当前画像、history 元数据摘要。
- 输出：preferences / mistakes / guidance 各最多 3 条。
- 前两类自动合并；guidance 只作为建议展示，不直接覆盖基线。
- 深度成功后 `shallowCount` 重置为 0；失败保持 3，后续只重试深度，不再浅度递增。

### 6.3 锁定与恢复

- 用户或助手直接修改 `text` 时，同时写 `guidance` 并置 `locked:true`，停止自动维护。
- 锁定后以 `text` 为准，entries 只作历史线索；助手要改 entries 必须先恢复自动维护。
- 未锁定时，助手改 entry 后按 `guidance + entries` 重新渲染 text。
- 「恢复自动维护」确认后，以当前 guidance 与现有 entries 为基线重新渲染 `text`，清空 shallowCount，解除锁定；entries 不随恢复清空。
- 锁定画像不跑自动浅度/深度分析。
- 自动浅度/深度写回前复核发起时的 `updatedAt` 与 `locked`；期间被锁定、直接改 `text` 或 `updatedAt` 变化则丢弃结果，不覆盖。

### 6.4 使用边界

- 画像 `text` 进下一次摘要生成、状态/画像分析调用与助手请求，不进剧情聊天请求。
- 摘要生成只把画像当偏好基线，不当剧情事实。
- 画像只保存上述字段，不写 key、登录凭据或上游错误正文。

## 7. 助手工具契约（待拍板）

| 工具 | 类型 | 说明 |
|---|---|---|
| `state_get` | 读 | 返回 schema、角色 block 与渲染文本 |
| `state_patch` | 写 | 按 schema 改核心字段、commit/rule 条目与 ext；带 `expected_rev` |
| `state_validate` | 读 | 只校验不写，错误定位到字段 |
| `state_analyze` | 写 | 触发一次分析，只改核心字段，不动 ext |
| `profile_get` | 读 | 返回完整 PROFILE 对象（含 `updatedAt`）、locked 与 `PROFILE_SCHEMA` |
| `profile_patch` | 写 | 改 text/guidance 或按 entry_id 增删改条目；带 `expected_updatedAt` |
| `profile_resume_auto` | 写（确认） | 以 guidance 与现有 entries 为基线重渲染 text、清空 shallowCount、解除锁定；带 `expected_updatedAt` |
| `profile_reset` | 写（确认） | 清空 text/guidance/entries 与 shallowCount，恢复自动维护；带 `expected_updatedAt` |

## 8. 失败与边界

- 状态分析失败不写回、不阻塞压缩；自动更新不得覆盖用户正在编辑的内容。
- 画像分析失败不影响状态主流程；深度失败保持 shallowCount=3。
- 状态块每轮按在场过滤注入，内容对用户可见可改。
- 助手不读凭据、不写浏览器 storage、不触碰非本插件数据；所有写入可见、可撤销。
- Gateway MCP 与用途授权以 Gateway 仓库 `docs/api/api.md` 为准，本仓库不单方面新增。

## 9. 参考对照：LittleWhiteBox（待拍板）

§2 里的弧光和起因楼层参考了 LittleWhiteBox 仓库 HEAD `3.4.2`（2026-12-14 核对；本机安装版本未核对）的大总结与角色记忆文件（`modules/story-summary`）。长期状态保持精简，只记关系、约定、规则、弧光和变化原因；字段名、上限和取舍都由同伴拍板。

| 方向 | LittleWhiteBox 的做法 | 本文对应 |
|---|---|---|
| 弧光 | 大总结存当前阶段（15 字内）、进度（0–100）和关键时刻列表；角色记忆文件写“阶段 + 节点（发生了什么 → 改变了什么）” | `arc.stage` + `arc.moments`（§2.2）；进度没有客观口径，不采用 |
| 起因 | 关系记“最近一次改变它的事件”；事件带不超过两个直接起因 | `why` + `whyFrom`（§2.2） |
| 硬事实与当前处境 | 自动维护角色现在的身份、位置、伤势、持有物、持续限制，以及“现在的处境与想要什么” | 不采用：这类现状不由长期状态自动维护 |
