# 三协议发送：真实 SillyTavern 门控记录

状态：**未执行**（占位文件，2026-12-25 创建）。在隔离 SillyTavern 测试实例完成真实门控前，`VERIFIED_FACES` 保持为空，`RESPONSES_MOUNTED` 保持关闭，`anthropic` / `responses` 在 UI 与服务端均不可用；不得在未实测前填写通过记录或宣称支持。

## 门控结果

| face | 状态 | SillyTavern 版本 | 网关挂载确认 | 证据/备注 |
|---|---|---|---|---|
| `anthropic` | 未执行 | — | — | 无 |
| `responses` | 未执行 | — | 未挂载 | 无 |

执行约定见 `docs/three-protocol-send.md`（真实 ST 门控执行约定）。门控通过后逐 face 记录实际核对版本、测试实例、步骤与结果，再按流程把该 face 加入编译期 `VERIFIED_FACES`。
