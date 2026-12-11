# 插件 API 契约变更记录

> 非契约。本文只记录 `docs/api/api.md` 的变更；契约正文以 `api.md` 为准。新版本行追加在表尾。

| 版本 | 日期 | 变更 | 备注 |
|---|---|---|---|
| v0.1 | 2026-12-10 | 首版契约：登记 #3 的 12 条插件内部路由，含鉴权与同源、写副作用、限流、插件侧错误码；并入 #4 的记忆接口摘要（设计稿，未实现；具体字段待拍板） | #5 |
| v0.2 | 2026-12-11 | 同步已合入的 #3 实现：移除 logout-in-flight 待实现注记；补 `login_invalid_pending`、Custom URL 写入前置与 422、查询面 logout 冲突；区分 `auth_generation` 与内部 epoch；固定登录失效 message；补全账户摘要字段与 `last_updated` 语义；补 `apercus_memory` 存储行与模型上下文窗口启用门槛；memory 工具返回形状改为引用 #4 设计稿；补 approved 凭据被丢弃时的远端撤销及 `remote_revoked` 判定；补信封读取失败时 `remote_revoked:false`；区分网关面与 `/plan` 成功响应超限错误码；`write_retry.attempt` 修正为 0–3；补 `custom_url` 的 `oai_settings` 读取路径与查询面 401 凭据匹配前置 | 核对基准：#3 `d7862f2`（合入后）、#4 `b93bd0f`（合入后）；#5 |
