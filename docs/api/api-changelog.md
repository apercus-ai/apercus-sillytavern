# 插件 API 契约变更记录

> 非契约。本文只记录 `docs/api/api.md` 的变更；契约正文以 `api.md` 为准。新版本行追加在表尾。

| 版本 | 日期 | 变更 | 备注 |
|---|---|---|---|
| v0.1 | 2026-12-10 | 首版契约：登记 #3 的 12 条插件内部路由，含鉴权与同源、写副作用、限流、插件侧错误码；并入 #4 的记忆接口摘要（设计稿，未实现；具体字段待拍板） | #5 |
| v0.2 | 2026-12-13 | 同步已合入的 #3 实现：移除 logout-in-flight 待实现注记；补 `login_invalid_pending`、Custom URL 写入前置与 422、查询面 logout 冲突；区分 `auth_generation` 与内部 epoch；固定登录失效 message；补全账户摘要字段与 `last_updated` 语义；补 `apercus_memory` 存储行与模型上下文窗口启用门槛；memory 工具返回形状改为引用 #4 设计稿；补 approved 凭据被丢弃时的远端撤销及 `remote_revoked` 判定；补信封读取失败时 `remote_revoked:false`；区分网关面与 `/plan` 成功响应超限错误码；`write_retry.attempt` 修正为 0–3；补 `custom_url` 的 `oai_settings` 读取路径与查询面 401 凭据匹配前置；按复核限定 `binding_changed` 于查询面并补写面 `not_connected` 冲突；补 `/connect/status` 终态与 `connect_pending`、非确认失效分支的固定文案、账户摘要 403/503 白名单、`summary_config_patch` 的 `snapshot_token`、部署前置与 `/apply-model` fail-open；补 `remote_revoked` 的 401 已撤销分支；补信封损坏/读失败时的退出恢复说明；补 `/connect/status` 的 `Sec-Fetch-Site` 归一、`switchSource` 语义与 `/login` 未来同源要求 | 核对基准：#3 `d7862f2`（合入后）、#4 `b93bd0f`（合入后）；#5 |
| v0.3 | 2026-12-15 | 新增设计稿摘要 `model-health-0`（模型表现摘要，设计稿、未实现）：只读转发接口的输出形状与严格投影（`name` 非空、≤512、不含控制字符，`success_rate` null 或两位小数串，`sample_count` 非负安全整数，`ttft_ms_p50` 非负安全整数、`tps_p50` 有限非负数或各自的 null，`last_observed_at` null 或可解析时间字符串且 ≤64 字符，条数 ≤500，未知形态整包 502，多余字段忽略丢弃、不因多余键拒绝，超限 `upstream_unavailable`）、沿用查询面鉴权/同源软闸/401 清理/限流机制与错误集 401/403/409/429/502；数据源引用 Gateway 契约 `GET /api/plugin/me/model-health`，不在本仓重新定义；零路由登记，既有路由、计数与行为清单不变；头部版本 v0.2→v0.3，路由与计数留待后续独立 P1.5 契约转正 docs PR 登记；同批入库插件侧设计稿与执行计划（`docs/model-health.md`、`docs/model-health-execution-plan.md`） | 网关侧核对基准：Gateway `docs/api/api.md` v1.94（已合入，PR #752） |
