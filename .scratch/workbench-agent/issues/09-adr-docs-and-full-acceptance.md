# 09: 架构决策（ADR 0019）、文档同步与全链路桌面验收

**What to build:** 正式落盘 ADR 0019 与配套项目文档，补齐面向二期本机 MCP 复用的架构说明，完成端到端桌面回归与外观/窄窗口/零回归验收，产出清晰的实施与验证记录。

**Blocked by:** 05: 对话内写动作审批卡片与非抢占式 UI 动作卡片, 07: 长对话两级上下文裁剪与会话管理完善, 08: 完整加密备份、跨代次恢复隔离与 v14 迁移兼容

**Status:** ready-for-human

- [x] 新增架构决策记录 `docs/adr/0019-conversational-agent-architecture.md`，清晰记录统一动作总线边界与高级台账权限分层、云端优先模型与 ADR 0017 的分界、主库便携配置与代次本机缓存分层、以及内置优先并预留二期本机 MCP 共享内核的架构权衡。
- [x] 同步更新 `CONTEXT.md`、`docs/usage.md`、`docs/tools.md` 与 `AGENTS.md`（不覆盖工作区既有无关未提交改动），补充工作台 Agent 配置、授权、混合检索、审批卡片与二期 MCP 复用契约说明。
- [x] 补齐覆盖全链路场景的 Playwright Electron 桌面回归用例（通过本地回环模拟 LLM/Embedding 服务走通配置、对话、工具调用、敏感排除、内嵌审批、UI 卡片、外观深浅色/高对比度/窄窗口/Esc/焦点与备份恢复）。
- [x] 执行类型检查、生产构建、工具发现与广场校验、全量 Vitest 与可执行范围内的桌面验证，在 `.scratch/workbench-agent/implementation.md` 如实记录实际改动、测试结果、未验证范围（如 Docker/真实云端联调/跨平台安装版）与剩余限制。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)，覆盖用户故事 34、35 及 1–35 组合验收。

## Comments

- 2026-12-22：依据规格通过 `$to-tickets` 创建。
- 2026-12-23：已完成 ADR 0019、文档同步、Playwright 桌面回归脚本编写与全量无界面验收（57/57 Vitest 通过、`typecheck`、`guidance:check`、`marketplace:check`、`build` 全绿），并如实记录 Docker E2E 与真实云端联调未验证范围于 [implementation.md](../implementation.md)。
