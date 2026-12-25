# 模型表现接入执行计划（插件侧）

**状态：** 本文件是 P1 设计阶段的执行计划与历史基线（P1 阶段为 `docs/api/api.md` v0.3 `model-health-0`、`docs/api/api-changelog.md` v0.3、设计稿与执行计划）；正式契约以 [docs/api/api.md](api/api.md) 当前版本为准（P1.5 契约转正后为 v0.4 `plugin-2.5 GET /model-health`）。P1.5 契约转正走独立 docs PR，P2 服务端与 P3 UI 由同一个实现 PR 交付（#13，已合入），实现状态见下表。

**基线：** 后续实现以最新 `upstream/main` 为起点（2026-12-16 核对：`8e9cd6b`，含 #6 悬浮窗与 #8 TagCodec）。动手前重读目标文件，以文件内容为准。

**设计：** [model-health.md](model-health.md)；**契约：** [docs/api/api.md](api/api.md)。

## 0. 阶段与顺序

| 阶段 | 分支 | 内容 | 状态 |
|---|---|---|---|
| P1 契约设计 | `docs/model-health-contract` | `docs/api/api.md` v0.3 头部 + `model-health-0` 设计稿摘要；changelog v0.3；设计稿与执行计划 | 设计稿（P1 历史基线） |
| P1.5 契约转正 | 独立 docs PR（P1 合入后基于最新 `upstream/main`） | 仅 `docs/api/api.md` v0.4 与 `api-changelog.md` v0.4，把设计稿转正为 `plugin-2.5` 并登记计数与行为清单 | 独立 docs PR（转正为 v0.4 `plugin-2.5`）；不与 P1/实现混入 |
| P2 服务端 | `feat/model-health`（P1.5 合入后基于 `upstream/main`） | `gateway-client.js` 严格投影、`core.js` handler/路由、mock、测试 | 已实现（PR #13）；隔离 mock 冒烟见 README「本地 mock 联调」；真实网关验收因网关端点尚未挂载而阻塞 |
| P3 UI | 同 P2 | `logic.mjs` `modelHealthView`、`index.js` 下拉后缀/折叠块/刷新/原地改字/代际清理、`style.css`、测试 | 已实现（PR #13）；隔离 mock 冒烟见 README「本地 mock 联调」；真实网关验收因网关端点尚未挂载而阻塞 |

顺序：P1 合入 → P1.5 独立 docs PR 合入 → P2+P3 同一个实现 PR。**不要混 docs 契约变更与实现进同一个 PR**（`AGENTS.md`：契约变更走独立 docs PR，合入后再改实现与测试）；P1.5 把 `model-health-0` 转正为正式路由节并登记计数，实现 PR 只改代码/测试/mock 与非契约说明文档。

依赖与现状：

- Gateway 契约 v1.94 / openapi 0.11.158 已合入 `apercus-ai/apercusgateway` main（PR #752，APE-146）：`GET /api/plugin/me/model-health` 与门户、个人健康入口同源、同快照、同形状，零查询参数，无 404（契约语义）。
- **运行时状态（2026-12-16 核对）：** Gateway main 的 `internal/server/contract_test.go` 仍把该新端点列入 APE-146 的 `contractDebt`，注明实现批挂载后摘牌；合同合入不等于运行时已交付。同日匿名只读探测该路径返回 404 `not_found`，既有 `/api/plugin/me/models` 返回预期 401 `unauthorized`。网关交付债由 Gateway 仓库实现批处理，插件 P1.5 不替网关摘牌；真实验收须待实现挂载并在批准环境进行。
- PR #6 已合入 main（`8e9cd6b`）：`renderModels()` 调用 `renderModelsPanel()` 后调用 `syncPopoverModels()`。P3 必须基于该版本实现：健康原地改字后调用 `syncPopoverModels()`，并验证悬浮窗标签同步、选中值不变且下拉选项未被重建。现有 `syncPopoverModels()` 的签名包含 `textContent`，标签变化会触发 `clear()` + 重建（可能关闭已打开的下拉），P3 需补 `value`/`disabled` 一致时仅原地更新 `textContent` 的路径。

## 1. P1.5 契约转正（独立 docs PR，实现前合入；不改变 P1 已定的字段/错误集）

1. 把 `model-health-0` 设计稿节替换为 `plugin-2.5 GET /model-health` 正式路由节（挪到 `plugin-2.4` 之后、`plugin-3` 之前），节内注明实现随后续实现 PR 交付。
2. `plugin-0` 总表加行。
3. `general-2`：查询面路由计数（四条→五条）、登录凭据枚举、401 副作用（与 `/models` 同组，401 凭据不匹配回 409 `not_connected`）。
4. `general-3`：`binding_changed` 清单；`409 not_connected` 行把 `/model-health` 加入 401 凭据不匹配分支清单。
5. `plugin-2` 开头 `auth_generation` 枚举。
6. `plugin-4` 限流行：加 `/model-health`，并把“四条合计 60 次/分”改为“五条合计 60 次/分”。
7. `docs/api/api.md` 头部版本 v0.3→v0.4、计数 12→13、去掉设计稿注记；`docs/api/api-changelog.md` 表尾加 v0.4 行。正式节写明请求无查询参数、成功形状、六键规则、条数上限、错误集与多余字段丢弃。

## 2. P2 服务端（含 mock 与测试）

1. `server/gateway-client.js`
   - 常量区加 `MODEL_HEALTH_PATH = '/api/plugin/me/model-health'` 与错误码/文案常量。
   - 新增 `fetchModelHealth`：`queryGet` + 严格投影（照 `fetchModels`）；六个必填键逐一校验，缺键或对应值形态不合约整包拒绝，网关多余字段忽略丢弃（不因多余键拒绝）；`name` 非空、≤512、不含控制字符；`success_rate` 为 null 或 `/^(0\.\d{2}|1\.00)$/`；`sample_count` 非负安全整数；`ttft_ms_p50` 为 null 或非负安全整数（对应 Gateway `*int`），`tps_p50` 为 null 或有限非负数（对应 Gateway `*float64`）；`last_observed_at` 为 null 或非空、可解析时间字符串且 ≤64 字符；条数上限复用 `MAX_QUERY_MODELS`（500）；导出 `fetchModelHealth`。
2. `server/core.js`
   - 按 `makeQueryHandler` 加 `const modelHealthHandler = makeQueryHandler(...)`；响应自动带可选 `auth_generation`。
   - handlers 对象登记 `modelHealth: modelHealthHandler`；`registerRoutes` 加 `router.get('/model-health', handlers.modelHealth)`。该路由不解析查询参数、无 422 面。
3. `tools/mock-gateway/server.mjs`
   - `/api/plugin/*` 分支加 `/me/model-health`，样例包含 `success_rate: null` 与 `ttft_ms_p50: null` / `tps_p50: null`（键必须在、值可为 null；投影不接受缺键），并带 `success_buckets` / `status` 等多余字段验证投影丢弃。
   - `tools/mock-gateway/README.md` 覆盖清单同步。
4. 测试（并入既有文件，不新增测试文件）
   - `test/server-core.test.js`：路由表 12→13、handlers 数组、GET/POST 映射；补齐既有 `accountSummary` 登记。
   - `test/gateway-client.query.test.js`：`fetchModelHealth` 块覆盖合法/null 值、多余字段丢弃、缺键/非法形状、401、非 200、坏 JSON、网络错误、条数上限；显式覆盖 `ttft_ms_p50` 非整数（如 `185.5`）与超安全整数拒绝、`tps_p50` 小数合法；共享 512 KiB 有界读取测试直接调用 `fetchModelHealth` 并验证取消超限正文流。
   - `test/server-b3.test.js`：`auth_generation`、401 失效清理与共享限频行为按现有模式补（插件路由不解析查询参数，无 422 面）。
5. 实现后非契约文档（同一实现 PR，不修改已合入的 API 字段/错误集/行为清单）
   - `AGENTS.md` 固定目标行：`/api/plugin/*` 查询面七端点→九端点（原句停在旧七端点，未随 `/me/usage` 计入；以网关 connect-0.5 八→九为准）。
   - `README.md`：路由清单加 `GET /model-health`、能力表加“模型表现”行（说明与门户同源、需网关 v1.94+、验收状态如实标注）、网关路径列表两处加 `/me/model-health`。
   - 更新 `docs/model-health.md` 与 `docs/model-health-execution-plan.md` 的实现状态与阶段口径（标明 P1/P1.5 为历史基线、正式契约以当前 `docs/api/api.md` 为准；注明隔离 mock 冒烟与真实网关验收阻塞，不把 mock 写成真实验收）。若需修改 `docs/api/api.md` 中的实现状态注记，按独立极小 docs PR 处理。

## 3. P3 UI

1. `ui/logic.mjs`
   - 加 `modelHealthView` 纯函数：校验插件路由响应并映射成行视图，照 `parseAccountSummaryEnvelope` 的返回约定（`{ok:false, reason}` / `{ok:true, value}` 冻结）。不拆成解析器与格式化器两个函数。`ttft_ms_p50` 为 null 或非负安全整数，`tps_p50` 为 null 或有限非负数；`last_observed_at` 与服务端同口径校验（非空、≤64、`Date.parse` 非 NaN），格式化用 UTC getters。
   - 成功率格式化用字符串解析（避免浮点）：`0.98`→98%、`0.90`→90%、`1.00`→100%、`0.00`→0%，null→“未知”；两位小数保证百分比恒为整数。
2. `ui/index.js`
   - 选项标签抽公共函数：括号内按“当前模型 / 未适配协议面 / 成功率”三段以 ` · ` 连接；保留现有当前模型/未适配协议面标注，成功率段取 `state.modelHealth` 且仅在健康数据成功加载后出现（条目缺失按 null 处理显示“未知”；健康失败只去掉成功率段）。任何 `renderModels` 调用（含 status 周期刷新）都复用同一标签函数。
   - 健康到达后原地更新：遍历 `els.modelsSelect.children`（集成测试桩无 `options` collection，现有代码同用 children），按 `value` 找条目，只改 `textContent`，不动选中值、不重建、不关下拉。模型成功与健康成功都调用同一健康块/标签渲染函数并读取缓存状态；首次并行加载若健康先到、`state.models` 尚未加载，只缓存 `state.modelHealth`，待 `/models` 成功设置 `state.models` 后由 `renderModels` 按缓存补画块与成功率段。PR #6 已合入 main（`8e9cd6b`），原地改字后调用其 `syncPopoverModels()` 同步悬浮窗标签与选中值；同时调整 `syncPopoverModels()`：两处选项 `value`/`disabled` 序列一致、仅 `textContent` 变化时逐项原地更新 `textContent`，不 `clear()`/重建（其余情况保留重建），确保已打开的悬浮窗下拉不被关闭。
   - 模型区加 `<details class="ag-model-health">`（`modelsList` 之后、额度区 `quotaTitle` 之前），默认折叠；summary 标题“模型表现（N）”（N 为条目数）；右侧刷新按钮调用 `refreshModelHealth()`：只发健康请求（不重拉目录），只刷新块内行与下拉百分比；在途禁用；事件处理同时调用 `preventDefault()` 与 `stopPropagation()` 防折叠。块内行与底部说明见设计稿 §4.2；`success_rate` 为 null 时样本数仍展示网关原值但不作当前证据；全部用 `textContent`。
   - 健康取数抽成 `refreshModelHealth()`（刷新按钮与 `refreshModels` 共用）：自身在途去重；两道代际守卫分开处理——请求前记 `state.authGeneration`，响应回来若本地世代已变直接 `return`（清理已复位 pending），不回写状态/pending；本地世代未变但 `queryGenerationStale(result.json)` 为真时，复位 pending、清空 `modelHealth`/`modelHealthError`、按现有标注（不带成功率段）重绘选项并清空/隐藏健康块、`void refreshStatus()`（照 `/models` 的 stale 分支）。`refreshModels` 在已授权通过早检查后并行发模型与健康两个请求。
   - `state` 字面量加 `modelHealth` / `modelHealthError` / `modelHealthPending`；`clearAuthorizedCaches` 和 `summaryGenerationChanged` 内联清理**两处都**加三字段清理与复位；旧世代响应在守卫处提前 `return`，不回写 pending。
   - `renderModels` 的所有早返回（未授权/错误/无目录与空目录）统一清空或隐藏健康块；模型成功路径与健康响应/原地更新都先检查同一可见性谓词（已授权、`state.models` 已加载、无 `state.modelsError`、`items.length > 0`），不满足时只清空/隐藏（健康先到时只缓存 `state.modelHealth`，待模型成功后由 `renderModels` 按缓存补画），不画行或成功率段；登录失效走 `isLoginInvalidResult` / `reportLoginInvalid`；失败时清空健康缓存，选项去掉成功率段并保留当前模型/未适配协议面标注、块内显示“表现数据暂不可用”，不编造数字；不做周期刷新。
   - 两处 `ponytail:` 注释：`window_seconds` 契约改窗口时再透传；512 KiB 上限与升级路径。
3. `ui/style.css`：块内纯文字行样式（无状态点）。
4. 测试
   - `test/ui.logic.b3.test.js`：`modelHealthView` 用例（合法、null、条目缺失、坏形状、条数上限、百分比格式化、时间格式化与无效值；`ttft_ms_p50` 非整数/超安全整数拒绝，`tps_p50` 小数合法）。
   - `test/ui.index.integration.test.js`：fetch 分发器加 `/model-health` 分支；**默认 fixture 必须应答**（否则所有走 `refreshModels` 的用例会 unexpected fetch）；更新既有选项文字断言；新用例：展开/刷新按钮（只发健康请求，`modelsCalls` 不增，`preventDefault`/`stopPropagation` 均调用且 `<details>.open` 在展开与折叠两种状态下点击均不变）/原地改字/健康先到缓存/失败（清成功率段但保留现有标注）/登出清空/同用户名重绑/status→invalid/**旧世代健康响应迟到**（清空健康缓存并触发 `refreshStatus`）；PR #6 已合入，验证原地改字后悬浮窗标签同步、选中值保持且悬浮窗选项节点未被重建（`syncPopoverModels()` 原地改字路径）。
   - 测试桩：`resetAll` 加 `modelHealth`/错误/pending；`loadUiModule` 显式导出表登记新函数；`click()` 桩传含 `preventDefault` / `stopPropagation` 的事件对象（生产代码不加测试守卫）。
   - 不新增测试文件，`package.json` 测试清单不动。

## 4. 校验与约束

验证：

```bash
node --test
npm run check
```

约束（见 `AGENTS.md`）：

- 不写 localStorage/sessionStorage；不保存或回显原始 key、Authorization、Cookie 或上游凭据。
- 不新增网关字段/错误码；网关端点以 Gateway 仓库 `docs/api/api.md` 为准；插件契约以本仓 `docs/api/api.md` 为准。
- 固定网关 host 不覆盖；不改现有 SillyTavern 安装、用户配置或其他扩展。
- 测试使用隔离 stub/fixture，通过不等于实机验收；实机需 Gateway 运行时交付后，在批准环境量网关原始 `GET /api/plugin/me/model-health` 响应体在 512 KiB 上限内，并完成真实换绑下的双重代际验收，不以 `/models` 或插件六键投影替代。
