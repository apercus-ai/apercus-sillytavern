# 模型表现接入（插件侧设计稿）

**状态：契约设计稿已入库（`docs/api/api.md` v0.3 `model-health-0`），实现未开始。** 本稿记录插件侧设计决策与交互口径，不是 API 契约：插件路由、字段与错误码以 [docs/api/api.md](api/api.md) 为准；网关端点以 Gateway 仓库 `docs/api/api.md` 为准，本仓不重新定义。逐文件执行步骤见 [model-health-execution-plan.md](model-health-execution-plan.md)。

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

投影按条目六键严格校验，缺键或未知形态整包拒绝（502 `upstream_invalid_response`）；响应体超客户端 512 KiB 上限映射 502 `upstream_unavailable`：

| 字段 | 规则 |
|---|---|
| `name` | 字符串 |
| `success_rate` | null 或 `0.00`–`1.00` 的两位小数字符串（`/^(0\.\d{2}|1\.00)$/`） |
| `sample_count` | 非负安全整数 |
| `ttft_ms_p50` / `tps_p50` | null 或非负数 |
| `last_observed_at` | null 或时间字符串 |

条目上限 500，复用 `MAX_QUERY_MODELS`。

## 3. 插件路由与鉴权（实现批登记）

插件查询面新增一个只读转发接口（实现批挂载为 `/model-health`，并在 `docs/api/api.md` 转正为正式路由、更新计数与清单；设计阶段不登记为 HTTP 路由）：

- 无输入参数；不解析查询参数，无 422 面。
- 走现有 `makeQueryHandler` 骨架：Host 闸 → `queryAuth`（同源软闸、登录凭据、`binding_changed`、409 `not_connected` 等）→ 共享限流令牌 → 取数 → 200（响应自动带可选 `auth_generation`）。
- 401 失效清理与 `binding_changed` 分支与 `/models` 同组；错误集 401 / 403 / 409 / 429 / 502。
- 共享既有查询面限流桶，不新增桶、不新增请求预算。

## 4. UI 设计

同一份数据、同一次请求，两处展示。

### 4.1 模型下拉选项后缀

- 标签沿用现有括号标注，括号内按“当前模型 / 未适配协议面 / 成功率”三段以 ` · ` 连接，例：`step-5（当前模型 · 99%）`、`step-5（未适配协议面 · 88%）`、`step-5（未知）`；无前两段标注时 `step-5（99%）`。
- 成功率字符串解析避免浮点：`0.98`→98%、`0.90`→90%、`1.00`→100%、`0.00`→0%；网关固定两位小数，百分比恒为整数；null → “未知”。
- 标签函数读 `state.modelHealth`，所以任何 `renderModels` 重建（含 status 周期刷新）都带后缀。

### 4.2 “模型表现”块

- 模型区 `<details class="ag-model-health">`，位于 `modelsList` 之后、`modelsNote` 之前，默认折叠；原生元素，不写 JS 折叠逻辑。
- summary 标题“模型表现（N）”（N 为条目数）；右侧刷新按钮调用 `refreshModelHealth()`：只发健康请求（不重拉目录），同时刷新块内行与下拉百分比，不改变展开状态（`stopPropagation`），在途禁用。
- 块内纯文字行：模型名、成功率、样本数、首字 P50、速度 P50、最近观测（`MM-DD HH:MM`，UTC）；空值“—”；无状态点；全部 `textContent`。
- 底部说明：“全站近 24 小时的观测，不代表下一次调用。”

### 4.3 取数、原地改字与代际

- `refreshModels` 并行发模型与健康两个请求；模型列表先渲染纯名称，健康到达后原地改选项标签文字，不重建下拉、不改选中值、不关下拉。
- 原地更新遍历 `els.modelsSelect.children`，按 `value` 找 `<option>`，只改 `textContent`。PR #6（`feat/float-popover-main`）若已合入并把 `renderModels` 拆成 `renderModelsPanel()` + `syncPopoverModels()`，原地改字后补调 `syncPopoverModels()`。
- 健康取数抽成 `refreshModelHealth()`，刷新按钮与 `refreshModels` 共用：自身在途去重；两道代际守卫——请求前记 `state.authGeneration`，响应后再用 `queryGenerationStale` 比对 `auth_generation`；旧世代响应提前 return，不回写 pending。
- `state` 增加 `modelHealth` / `modelHealthError` / `modelHealthPending`；`clearAuthorizedCaches` 与 `summaryGenerationChanged` 内联清理两处都清理并复位。登出或重绑清空已渲染行，`<details>` 打开也不留旧行。

### 4.4 错误与降级

- 未授权/错误/无目录时清空或隐藏健康块；选项保持纯模型名。
- 健康失败：选项保持纯名称，块内显示“表现数据暂不可用”，不编造数字。
- 登录失效走现有 `isLoginInvalidResult` / `reportLoginInvalid` 引导重新授权。
- 不做周期刷新。

## 5. 已知上限

- 网关每条带 48 格 `success_buckets`，估算 2–3 KB/条；插件客户端响应体上限 512 KiB，可见模型超过约 170 个时整包被拒，UI 显示“暂不可用”。当前目录 34 个模型，远在上限内。代码留 `ponytail:` 注释写明上限与升级路径（网关给插件面出精简形状）。
- 实机验收时量真实目录的响应体大小；测试通过不等于实机验收。

## 6. 验证

`node --test`、`npm run check`；不新增测试文件，`package.json` 测试清单不动。实机需网关部署后对真实网关走一遍。
