# 模型表现接入执行计划（插件侧）

**状态：** P1 契约设计稿已在本 PR 完成（`docs/api/api.md` v0.3 `model-health-0` + `docs/api/api-changelog.md` v0.3）；P2 服务端与 P3 UI 待实现，同一个实现 PR 交付。

**基线：** `upstream/main` `5bfd17b`（本 PR 合入后以新 main 重读）。以下行号基于 `5bfd17b`，动手前重读目标文件；行号漂移以文件内容为准。

**设计：** [model-health.md](model-health.md)；**契约：** [docs/api/api.md](api/api.md)。

## 0. 阶段与顺序

| 阶段 | 分支 | 内容 | 状态 |
|---|---|---|---|
| P1 契约 | `docs/model-health-contract`（本 PR） | `docs/api/api.md` v0.3 头部 + `model-health-0` 设计稿摘要；changelog v0.3 | 待合入 |
| P2 服务端 | `feat/model-health`（P1 合入后基于 `upstream/main`） | `gateway-client.js` 严格投影、`core.js` handler/路由、mock、测试、文档转正 | 待实现 |
| P3 UI | 同 P2 | `logic.mjs` `modelHealthView`、`index.js` 下拉后缀/折叠块/刷新/原地改字/代际清理、`style.css`、测试 | 待实现 |

顺序：P1 合入 → P2+P3 同一个实现 PR。**不要混 docs 契约变更与实现进同一个 PR**（`AGENTS.md`：契约变更走独立 docs PR，合入后再改实现与测试）；实现批把 `model-health-0` 转正为正式路由节并登记计数。

依赖与现状：

- Gateway 契约 v1.94 / openapi 0.11.158 已合入 `apercus-ai/apercusgateway` main（PR #752，APE-146）：`GET /api/plugin/me/model-health` 与门户、个人健康入口同源、同快照、同形状，零查询参数，无 404。
- Gateway 运行期实现状态以网关仓 main 为准；插件单测/集成测试使用本地 mock gateway，不依赖运行中网关。实机联调前确认网关运行期实现已上线。
- PR #6（`feat/float-popover-main`，悬浮窗）当前开放；若在 P3 前合入并把 `renderModels` 拆成 `renderModelsPanel()` + `syncPopoverModels()`，原地改字后补调 `syncPopoverModels()`。

## 1. P2 服务端（含 mock 与文档转正）

1. `server/gateway-client.js`
   - 常量区加 `MODEL_HEALTH_PATH = '/api/plugin/me/model-health'`（:25-31）与错误码/文案常量。
   - 新增 `fetchModelHealth`：`queryGet` + 严格投影（照 `fetchModels` :606-638）；6 键严格校验，缺键/未知形态整包拒绝；`success_rate` 为 null 或 `/^(0\.\d{2}|1\.00)$/`；`sample_count` 非负安全整数；两个 P50 为 null 或非负数；`last_observed_at` 为 null 或时间字符串；条数上限复用 `MAX_QUERY_MODELS`（500）；在 :712-722 导出。
2. `server/core.js`
   - 按 `makeQueryHandler`（:1505-1565）加 `const modelHealthHandler = makeQueryHandler(...)`；响应自动带可选 `auth_generation`。
   - handlers 对象登记 `modelHealth: modelHealthHandler`；`registerRoutes`（:3092-3103）加 `router.get('/model-health', handlers.modelHealth)`。该路由不解析查询参数、无 422 面。
3. `tools/mock-gateway/server.mjs`
   - `/api/plugin/*` 分支加 `/me/model-health`，样例包含 `success_rate: null` 与 `ttft_ms_p50: null` / `tps_p50: null`（键必须在、值可为 null；投影不接受缺键）。
   - `tools/mock-gateway/README.md` 覆盖清单同步。
4. 测试（并入既有文件，不新增测试文件）
   - `test/server-core.test.js`：路由表 12→13（:641-652）、handlers 数组（:658-659）、GET/POST 映射（:663-664）。
   - `test/gateway-client.query.test.js`：`fetchModelHealth` 块（照 summary 块 :369-461），覆盖合法/401/非 200/坏形状/过大条数。
   - `test/server-b3.test.js`：401 失效与限频行为按现有模式补（插件路由不解析查询参数，无 422 面）。
5. 文档转正（同一实现 PR；对应网关 `contractDebt` 摘牌，不改变 P1 已定的字段/错误集）
   - 把 `model-health-0` 设计稿节替换为 `plugin-2.5 GET /model-health` 正式路由节（挪到 `plugin-2.4` 之后、`plugin-3` 之前）。
   - `plugin-0` 总表加行。
   - `general-2`：查询面路由计数（:31 四条→五条）、登录凭据枚举（:33）、401 副作用（:48，与 `/models` 同组，401 不匹配回 409 `not_connected`）。
   - `general-3`：`binding_changed` 清单（:63）、`auth_generation` 枚举（:177）。
   - `plugin-4` 限流行（:268）加 `/model-health`。
   - `docs/api/api.md` 头部版本 v0.3→v0.4、计数 12→13、去掉设计稿注记；`docs/api/api-changelog.md` 表尾加 v0.4 行（同步已实现：路由登记与计数 12→13）。
   - `AGENTS.md:22` 七端点→九端点（原句停在旧七端点，未随 `/me/usage` 计入；以网关 connect-0.5 八→九为准）。
   - `README.md`：路由清单（:26-30）加 `GET /model-health`、能力表（:12-17）加“模型表现”行（状态写“已实现（单元/集成测试，未实机验收）”、说明标与门户同源且需网关 v1.94+）、网关路径列表（:86）两处都加 `/me/model-health`。
   - 若维护者要求登记也走独立 docs PR，则拆出紧跟实现的 docs 同步（v0.2 先例），不并进功能 PR。

## 2. P3 UI

1. `ui/logic.mjs`
   - 加 `modelHealthView` 纯函数：校验插件路由响应并映射成行视图，照 `parseAccountSummaryEnvelope`（:1806-1844）的返回约定（`{ok:false, reason}` / `{ok:true, value}` 冻结）。不拆成解析器与格式化器两个函数。
   - 成功率格式化用字符串解析（避免浮点）：`0.98`→98%、`0.90`→90%、`1.00`→100%、`0.00`→0%，null→“未知”；两位小数保证百分比恒为整数。
2. `ui/index.js`
   - 选项标签抽公共函数（现 `renderModels` :2199-2203）：括号内按“当前模型 / 未适配协议面 / 成功率”三段以 ` · ` 连接；成功率段取 `state.modelHealth`，所以所有 `renderModels` 调用（21 个调用点，含 status 周期刷新 :1537）都带后缀。
   - 健康到达后原地更新：遍历 `els.modelsSelect.children`（集成测试桩无 `options` collection，现有代码同用 children），按 `value` 找条目，只改 `textContent`，不动选中值、不重建、不关下拉。PR #6 合入后原地改字后调用其 `syncPopoverModels()`。
   - 模型区加 `<details class="ag-model-health">`（`modelsList` 之后、`modelsNote` 之前），默认折叠；summary 标题“模型表现（N）”+ 刷新按钮：调用 `refreshModelHealth()`，只发健康请求（不重拉目录），只刷新块内行与下拉百分比；在途禁用；`stopPropagation` 防折叠。块内行与底部说明见设计稿 §4.2；全部用 `textContent`。
   - 健康取数抽成 `refreshModelHealth()`（刷新按钮与 `refreshModels` 共用）：自身在途去重、两道代际守卫（请求前记 `state.authGeneration`；响应后再用 `queryGenerationStale` 比对 `auth_generation`）。`refreshModels`（:2101-2156）并行发模型与健康两个请求。
   - `state` 字面量（:48-102）加 `modelHealth` / `modelHealthError` / `modelHealthPending`；`clearAuthorizedCaches`（:1219-1240）和 `summaryGenerationChanged` 内联清理（:1459-1486）**两处都**加三字段清理与复位；旧世代响应在守卫处提前 `return`，不回写 pending。
   - `renderModels` 未授权/错误/无目录早返回（:2165-2181）同时清空或隐藏健康块；登录失效走 `isLoginInvalidResult` / `reportLoginInvalid`；失败时选项保持纯名称、块内显示“表现数据暂不可用”，不编造数字；不做周期刷新。
   - 两处 `ponytail:` 注释：`window_seconds` 契约改窗口时再透传；512 KiB 上限与升级路径。
3. `ui/style.css`：块内纯文字行样式（无状态点）。
4. 测试
   - `test/ui.logic*.test.js`：`modelHealthView` 用例（合法、null、坏形状、条数上限、百分比格式化）。
   - `test/ui.index.integration.test.js`：fetch 分发器（:267-396）加 `/model-health` 分支；**默认 fixture 必须应答**（否则所有走 `refreshModels` 的用例会 unexpected fetch）；更新既有选项文字断言（:1184、:1262-1263、:3378）；新用例：展开/刷新按钮（只发健康请求，`modelsCalls` 不增）/原地改字/失败/登出清空/同用户名重绑/status→invalid/**旧世代健康响应迟到**（照 :3676-3719 的 models stale 用例）。
   - 测试桩：`resetAll`（:511-560）加 `modelHealth`/错误/pending；`loadUiModule` 显式导出表（:481-492）登记新函数；`click()` 桩（:105）传含 `preventDefault` / `stopPropagation` 的事件对象（生产代码不加测试守卫）。
   - 不新增测试文件，`package.json:12` 不动。

## 3. 校验与约束

验证：

```bash
node --test
npm run check
```

约束（见 `AGENTS.md`）：

- 不写 localStorage/sessionStorage；不保存或回显原始 key、Authorization、Cookie 或上游凭据。
- 不新增网关字段/错误码；网关端点以 Gateway 仓库 `docs/api/api.md` 为准；插件契约以本仓 `docs/api/api.md` 为准。
- 固定网关 host 不覆盖；不改现有 SillyTavern 安装、用户配置或其他扩展。
- 测试使用隔离 stub/fixture，通过不等于实机验收；实机需网关部署后量真实目录响应体在 512 KiB 上限内。
