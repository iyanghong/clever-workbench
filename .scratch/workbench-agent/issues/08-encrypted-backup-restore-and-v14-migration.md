# 08: 完整加密备份、跨代次恢复隔离与 v14 迁移兼容

**What to build:** 完整打通**工作台 Agent**相关数据在完整加密备份与跨代次恢复中的分层契约：便携配置与 Vault 加密 API Key 随加密备份跨设备迁移，**对话会话**与**知识索引**绝不进入备份并在切代次后彻底隔离，历史 v14 备份平滑升级至 v15。

**Blocked by:** 06: 解耦 Embedding 配置与混合知识索引（RAG + 关键词降级）

**Status:** ready-for-human

- [x] 将主库中的**模型服务**配置、Vault 加密 API Key 表与**Agent 授权策略**（含外部工具白名单与敏感排除清单）纳入完整加密备份校验、清单检查、主密码启停/变更重加密与独立备份密码跨设备恢复流程。
- [x] 严格验证独立代次本机数据库中的**对话会话**与**知识索引**绝不打包进完整加密备份归档；恢复备份切换 `CURRENT` 资料代次时，旧代次活跃流式请求与后台索引 worker 立即中止，新代次启动干净的空会话库与按需重建的知识索引，新旧代次绝不串数据。
- [x] 验证既有 v14 完整加密备份在带主密码与无主密码两种模式下均可平滑恢复并自动迁移至 v15；验证旧版校验逻辑遇到 v15 数据库明确拒绝不降级；备份/恢复进行中时阻止修改模型服务或写入 Agent 授权策略。
- [ ] 补齐覆盖完整加密备份、跨代次恢复、主密码旋转与历史 v14 迁移的 Vitest 与 Electron E2E 回归用例。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)，覆盖用户故事 3、4、32、33。

## Comments

- 2026-12-22：依据规格通过 `$to-tickets` 创建。
- 2026-12-23：已完成完整加密备份、Vault 密文验签（`model_provider_secrets` 与 `agent_secrets`）、代次隔离、忙碌保护与 v13/v14→v15 迁移并通过 Vitest 验收（`tests/agent-backup.test.ts` 4/4、`tests/tool-backup.test.ts` 7/7 通过）；Docker 不可用导致 Electron E2E 运行暂未完成，故末项留待 Docker 环境实测，详情见 [implementation.md](../implementation.md)。
