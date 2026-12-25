# 模型表现接入（插件侧设计稿）

**状态：P1 设计稿（历史阶段记录）。** 本稿只描述 P1 阶段的设计决策与交互口径（实现状态见本段）；正式契约以 [docs/api/api.md](api/api.md) 当前版本为准（P1 基线为 v0.3 `model-health-0` 设计稿，P1.5 契约转正后为 v0.4 `plugin-2.5 GET /model-health`），服务端与 UI 实现已由 #13 交付（合入主线 `dc24b84`）。本稿不是 API 契约：插件路由、字段与错误码以 [docs/api/api.md](api/api.md) 为准；网关端点以 Gateway 仓库 `docs/api/api.md` 为准，本仓不重新定义。逐文件执行步骤见 [model-health-execution-plan.md](model-health-execution-plan.md)。

## 1. 目标与范围

在 SillyTavern 插件里展示各模型“当前表现”：模型下拉的选项后缀 + 模型区默认折叠的“模型表现”块。数据来自网关插件查询面端点 `GET /api/plugin/me/model-health`（Gateway v1.94 契约已合入），与门户“模型表现”页同源、同快照、同形状。

- 不走“用 `/api/plugin/me/key` 取回用户 key 再调 `/api/user/model-health`”的捷径。
- 不改网关门户、个人两个既有健康入口的行为。
- 不新增限流桶、配置项、迁移；不做周期刷新、不探活。
- 不画 48 格桶色条，不透传 `success_buckets`。

## 2. 透传字段与投影

只透传 6 个字段：`name`、`success_rate`、`sample_count`、`ttft_ms_p50`、`tps_p50`、`last_observed_at`。`protocol_faces`、`status`、`observed_at`、`reason`、`window_seconds` 等其余字段丢弃：

- `status` 口径（未舍入成功率 ≥95% 为 healthy）不搬进插件；UI 直接展示成功率数值，null 显示“未知”，避免两处口径。
- 窗口由网关契约固定 24 小时，UI 文案直接写“近 24 小时”，代码里留 `ponytail:` 注释：契约改窗口时再透传 `window_seconds`。

投影按条目六键严格校验：六个必填键任一缺失或对应值形态不合约整包拒绝（502 `upstream_invalid_response`）；网关多余字段忽略丢弃，不因多余键拒绝；响应体超客户端 512 KiB 上限映射 502 `upstream_unavailable`：

| 字段 | 规则 |
|---|---|
| `name` | 非空、≤512、不含控制字符的字符串 |
| `success_rate` | null 或 `0.00`–`1.00` 的两位小数字符串（`/^(0\.\d{2}|1\.00)$/`） |
| `sample_count` | 非负安全整数 |
| `ttft_ms_p50` | null 或非负安全整数（整数毫秒） |
| `tps_p50` | null 或有限非负数（tok/s） |
| `last_observed_at` | null 或非空、可解析时间字符串且 ≤64 字符 |

条目上限 500，复用 `MAX_QUERY_MODELS`。

## 3. 插件路由与鉴权（P1 阶段不登记路由）

正式路由契约由独立 P1.5 docs PR 在 `docs/api/api.md` v0.4 中将 `model-health-0` 转正为 `plugin-2.5 GET /model-health`，并更新计数与行为清单；本设计稿是 P1 阶段记录，不登记为 HTTP 路由，也不改动计数。契约转正后由实现 PR 交付实现（#13，已合入）：

- 无输入参数；不解析查询参数，无 422 面。
- 走现有 `makeQueryHandler` 骨架：Host 闸 → `queryAuth`（同源软闸、登录凭据、`binding_changed`、409 `not_connected` 等）→ 共享限流令牌 → 取数 → 200（响应自动带可选 `auth_generation`）。
- 401 失效清理与 `binding_changed` 分支与 `/models` 同组；错误集 401 / 403 / 409 / 429 / 502。
- 共享既有查询面限流桶，不新增桶、不新增请求预算。

## 4. UI 设计

同一份数据、同一次请求，两处展示。

### 4.1 模型下拉选项后缀

- 标签沿用现有括号标注，括号内按“当前模型 / 未适配协议面 / 成功率”三段以 ` · ` 连接，例：`step-5（当前模型 · 99%）`、`step-5（未适配协议面 · 88%）`、`step-5（未知）`；无前两段标注时 `step-5（99%）`。
- 现有“当前模型”/“未适配协议面”标注始终保留；健康数据未加载或失败时只去掉成功率段，不得丢掉现有标注。
- 成功率段仅在 `state.modelHealth` 成功加载后出现：条目存在时 `success_rate` 为 null 显示“未知”，有值显示整数百分比；条目缺失按 null 处理同样显示“未知”。首次加载在途时无成功率段；刷新在途保留当前已加载值。
- 成功率字符串解析避免浮点：`0.98`→98%、`0.90`→90%、`1.00`→100%、`0.00`→0%；网关固定两位小数，百分比恒为整数；null → “未知”。
- 标签函数读 `state.modelHealth` 与当前标注，所以任何 `renderModels` 重建（含 status 周期刷新）都会带上已加载的成功率段与现有标注。

### 4.2 “模型表现”块

- 模型区 `<details class="ag-model-health">`，位于 `modelsList` 之后、额度区（`quotaTitle`）之前，默认折叠；原生元素，不写 JS 折叠逻辑。
- summary 标题“模型表现（N）”（N 为条目数）；右侧刷新按钮调用 `refreshModelHealth()`：只发健康请求（不重拉目录），同时刷新块内行与下拉百分比，不改变展开状态（同时调用 `preventDefault()` 与 `stopPropagation()`），在途禁用。
- 块内纯文字行：模型名、成功率、样本数、首字 P50、速度 P50、最近观测（`MM-DD HH:MM`，UTC）；`success_rate` 为 null 显示“未知”，其余可空字段为 null 显示“—”；时间校验与服务端同口径（非空、≤64、`Date.parse` 可解析），展示用 UTC getters 格式化；无状态点；全部 `textContent`。
- `success_rate` 为 null 时，`sample_count` 仍按网关原值展示（过期条目可能是历史快照计数），只作原值展示，不作为当前成功率或可用性证据。这是丢弃 `status`/`reason`/`observed_at` 后接受的折中。
- 底部说明：“全站近 24 小时的观测，不代表下一次调用。”

### 4.3 取数、原地改字与代际

- `refreshModels` 并行发模型与健康两个请求；首次加载且健康尚未返回时模型列表先按现有标注渲染（不带成功率段）；刷新时在途保留已加载成功率。模型成功与健康成功两条路径都调用同一健康块/选项标签渲染函数，并读取当前缓存状态（可见性不满足时只缓存不绘制）：`/models` 先到则健康到达后原地更新选项标签并画行；`/model-health` 先到则先缓存 `state.modelHealth`，待 `/models` 成功设置 `state.models` 后由 `renderModels` 按缓存绘制块与成功率段。健康到达后的原地更新不重建下拉、不改选中值、不关下拉（首次模型渲染除外）。
- 原地更新遍历 `els.modelsSelect.children`，按 `value` 找 `<option>`，只改 `textContent`。PR #6 已合入 main 并把 `renderModels` 拆成 `renderModelsPanel()` + `syncPopoverModels()`；`syncPopoverModels()` 现在按含 `textContent` 的选项签名变化会 `clear()` 重建悬浮窗下拉，P3 需让它在两处选项的 `value`/`disabled` 序列一致、仅标签文字变化时逐项原地改 `textContent`（其余情况保留现有重建逻辑），再同步选中值。健康原地改字后调用它，保证悬浮窗标签同步、选中值不变，且不重建/不关闭已打开的悬浮窗下拉。
- 健康取数抽成 `refreshModelHealth()`，刷新按钮与 `refreshModels` 共用：自身在途去重；两道代际守卫分开处理——请求前记 `state.authGeneration`，响应回来若本地世代已变直接 return（清理已复位 pending），不回写状态/pending；本地世代未变但 `queryGenerationStale(result.json)` 为真（服务端返回另一 `auth_generation`）时，复位 pending、清空 `modelHealth`/`modelHealthError`、按现有标注（不带成功率段）重绘选项并清空/隐藏健康块、`void refreshStatus()`，与 `/models` 的 stale 分支一致。
- `state` 增加 `modelHealth` / `modelHealthError` / `modelHealthPending`；`clearAuthorizedCaches` 与 `summaryGenerationChanged` 内联清理两处都清理并复位。登出或重绑清空已渲染行，`<details>` 打开也不留旧行。

### 4.4 错误与降级

- 未授权/目录错误/目录为空/未加载目录时清空或隐藏健康块；选项不显示成功率段（保留现有当前模型/未适配协议面标注）。
- 健康行与下拉成功率只在可见性成立时渲染：`L.isAuthorized(state.status)`、`state.models` 已加载、无 `state.modelsError`、`state.models.items.length > 0`；`renderModels` 的所有早返回、模型成功路径与健康响应/原地更新应用同一判定，防止并行请求中健康后到把已隐藏的块或百分比重新画出。健康先到而模型未加载时只缓存 `state.modelHealth`，模型成功设置 `state.models` 后由 `renderModels` 按缓存补画块与成功率段。
- 健康失败：清空已缓存健康数据，选项去掉成功率段（保留现有当前模型/未适配协议面标注），块内显示“表现数据暂不可用”，不编造数字。
- 登录失效走现有 `isLoginInvalidResult` / `reportLoginInvalid` 引导重新授权。
- 不做周期刷新。

## 5. 已知上限

- 网关每条带 48 格 `success_buckets`，估算 2–3 KB/条；插件客户端响应体上限 512 KiB，可见模型超过约 170 个时整包被拒，UI 显示“暂不可用”。当前目录规模（本地实测 9 个模型，见 `README.md`）远在上限内。代码留 `ponytail:` 注释写明上限与升级路径（网关给插件面出精简形状）。
- 实机验收时量网关原始 `GET /api/plugin/me/model-health` 响应体大小；不是 `/models` 目录或插件六键投影的大小。测试通过不等于实机验收。

## 6. 验证

本设计稿不承诺实现验收。后续实现 PR 不新增测试文件，`package.json` 测试清单不动，并完成服务端/UI 隔离测试与本地 mock 冒烟。真实网关验收须待 Gateway 运行时交付该端点，并在批准环境验证真实响应体大小及真实换绑下的代际保护；不以 mock 或匿名探测替代。
