# 01: 模型服务管理、Vault 密钥保护与多协议流式通道

**What to build:** 在设置页支持增删改查多个云端或本机**模型服务**（原生支持 OpenAI 兼容、Anthropic Messages 与可选本机 Ollama），完成主库 SQLite v14→v15 迁移与 API Key 的 Vault 加密保护，提供一键连接测试与明确的云端数据外发告知，同时保持台账文件导入原有 ADR 0017 边界不变。

**Blocked by:** 无，可首先开始

**Status:** ready-for-human

- [x] 主数据库升级至 schemaVersion 15，新增模型服务配置表、Vault 加密密钥表与 Agent 全局设置表；v14 资料库平滑迁移并初始化保守默认策略，旧版应用遇到 v15 数据库明确拒绝不降级。
- [x] API Key 通过 Vault 认证加密保存（独立 AAD 绑定服务标识），接入 Vault 完整性校验与主密码启停/变更重加密；开启主密码且锁定时引导先解锁；渲染层仅获知是否已保存密钥，绝不回显明文或写入日志。
- [x] 实现受控多协议流式与 Tool Calling 传输层：原生支持 OpenAI 兼容协议与 Anthropic Messages 协议，并可选复用本机 Ollama；强制 HTTPS 或本机回环 HTTP、禁止 URL 携带凭据、拒绝 HTTP 重定向、限制响应体积、支持即时中止并脱敏错误信息。
- [x] 在设置页提供**模型服务**管理界面（增删改、模型列表、默认对话模型、连通测试、删除确认），首次启用或切换云端服务时展示明确的数据外发告知与确认，不影响既有台账文件导入的分析模型配置。
- [x] 在高层测试接缝（Vitest 注入模拟传输 + 本地回环模拟服务）验证 OpenAI/Anthropic 流式解析、错误脱敏、重定向拒绝、Vault 加密/锁定/改密与 SQLite v14→v15 迁移。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)，覆盖用户故事 1–6。

## Comments

- 2026-12-22：依据规格通过 `$to-tickets` 创建，准备按垂直切片实施。
- 2026-12-23：已完成实现、代码审查修复与 Vitest 验收（`tests/agent-providers.test.ts` 5/5 通过，涵盖 OpenAI Chat Completions & Responses、Anthropic Messages、302 重定向拒绝、实时中止、Vault `rotate`/`disableMaster`、远端 Ollama 外发告知）；详情见 [implementation.md](../implementation.md)。
