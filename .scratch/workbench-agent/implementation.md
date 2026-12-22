# 工作台对话式 Agent：实施与验证记录

日期：2026-12-23
对应规格：[spec.md](spec.md)
任务拆分：[task-breakdown.md](task-breakdown.md)
架构决策：[ADR 0019](../../docs/adr/0019-conversational-agent-architecture.md)

## 1. 交付概览（工单 01–09）

已按垂直切片完成全部 9 项工单的核心实现、两轴代码审查（Standards + Spec）及全部审查问题修复，未触碰或覆盖工作区既有的未提交改动。

### 数据层与持久化
- **主库升级（SQLite `schemaVersion` 14 → 15）**：新增 `model_providers`、`model_provider_secrets`、`agent_settings`、`agent_secrets` 四张表（[electron/agent/migration.ts](../../electron/agent/migration.ts)、[electron/store.ts](../../electron/store.ts)），并接入完整加密备份结构校验（`validateAgentTables`）与旧版高版本拒绝保护。
- **Vault 加密与完整备份**：统一 `auxSecretTables` 描述表（[electron/vault.ts](../../electron/vault.ts)），覆盖 `tool_source_secrets`、`model_provider_secrets`、`agent_secrets` 的独立 AAD 加密、`validateVault`、`reencryptSecrets`（主密码启用/轮换/停用）与 `verifyVaultIntegrity`（备份预检逐条解密验证）；API Key 永不回传渲染层或写入快照/日志。
- **代次隔离本机数据库**：在 `<当前资料代次目录>/agent-local.sqlite`（[electron/agent/local-db.ts](../../electron/agent/local-db.ts)）独立保存**对话会话**与混合**知识索引**（分块表 + SQLite FTS5 `trigram` 虚拟表 + Float32 BLOB 向量，零原生 C++ 依赖），不进入可迁移完整加密备份，随 `CURRENT` 恢复自动隔离。

### 主进程 Agent 共享内核（面向内置面板与二期本机 MCP）
- **多协议模型传输（[electron/agent/providers.ts](../../electron/agent/providers.ts)）**：支持 OpenAI 兼容（`/chat/completions` 与 `/responses` 流式 SSE + Tool Calling + `/embeddings`）、Anthropic Messages（流式 SSE + Tool Use）与本机 Ollama（`/api/chat` NDJSON + `/api/embed`）；强制 HTTPS 或本机回环 HTTP、禁止 URL 凭据、`redirect: 'error'`、`credentials: 'omit'`、响应体积上限、即时中止与错误信息脱敏；远端 `https://` 地址统一执行云端外发告知确认（含远端 Ollama）。
- **授权策略与排除管理（[electron/agent/policy.ts](../../electron/agent/policy.ts)）**：提供能力分类开关、新安装外部工具默认关闭的逐工具白名单（按稳定工具 ID，卸载自动清理）、敏感系统与技术文档排除列表、解耦的 Embedding 服务/模型选择及按 `agentId` 区分策略的扩展口；校验修改 Embedding `baseUrl` 时不回退携带旧 Vault 密钥。
- **动作总线全链校权与高级台账权限（[electron/marketplace/actions.ts](../../electron/marketplace/actions.ts)、[electron/marketplace/host-actions.ts](../../electron/marketplace/host-actions.ts)、[electron/marketplace/action-ui.ts](../../electron/marketplace/action-ui.ts)）**：
  - 调用链任一节点含 `agent` 身份时，沿完整 `parents + caller` 链强制同时校验 Agent 策略与沿途外部工具权限，杜绝多跳借壳提权；保持 `zip-text` 不暴露无头控制器。
  - 新增 Agent 专用权限 `host:ledger:detail`（与外部工具 `host:ledger:read` 严格隔离，输出非凭据台账详情与账号 `username`/`notes`/`secretKinds`，永不读取 Vault 密文）及 `host:knowledge:read`（隔离外部工具 `host:search:read`）。
  - 新增 `host.documents.outline`（跳过围栏代码块内 `#` 注释）、`host.documents.read-section`（本地图片占位跳过）、`host.guidance.list` / `host.guidance.get`、`host.knowledge.search`；全链路读取与 `host.search.query` 统一执行敏感排除与能力域过滤。
  - 写动作人工审批期间暂停/延后 10 秒无头沙箱计时器（`suspendTimeout`），避免审批等待导致外部写工具或链式创建超时。
- **混合知识索引与后台 worker（[electron/agent/rag-core.ts](../../electron/agent/rag-core.ts)、[electron/agent/rag-worker.ts](../../electron/agent/rag-worker.ts)、[electron/agent/rag.ts](../../electron/agent/rag.ts)、[scripts/build-electron.mjs](../../scripts/build-electron.mjs)）**：防抖增量构建（文档/台账/任务/操作指引），独立 worker 打包为 `dist-electron/agent-rag-worker.cjs`；排除对象立即删除对应分块与向量且绝不发送给 Embedding；支持中文无空格自然句 FTS5 召回 + 内存 Float32 余弦相似度 RRF 融合排序、未配置/暂停自动降级为关键词检索、换模型/维度清理重建及退出/切代次干净中止。
- **编排循环与顶层门面（[electron/agent/orchestrator.ts](../../electron/agent/orchestrator.ts)、[electron/agent/service.ts](../../electron/agent/service.ts)）**：
  - 阈值自适应工具发现（工具动作 > 25 自动切换摘要目录 + `agent.actions.discover`/`invoke`）、默认 12 步上限暂停与 `continueTurn`、只读并发 + 写审批串行互斥、`AsyncLocalStorage` 精准绑定并发工具调用 ID、资料代次锁定防切代次串写。
  - 内置聊天 Agent 触发的所有 `effect: 'write'` 动作路由至会话内待确认卡片（无强制超时），`mode: 'ui'` 动作转为非抢占式可点击卡片；外部工具自主调用与二期非聊天 Agent 继续路由至全局阻塞确认弹窗。
  - 两级长对话上下文控制（早期大工具结果自动折叠且本地保留全文 + 逼近窗口预算自动摘要压缩，按用户消息边界对齐并确保 Anthropic 角色严格交替）。
  - 主进程 IPC 入口全部接入 `secureHandler`、运行时参数校验、恢复/更新冻结保护、Vault 锁定中止（`onVaultLocked`）与关闭前中止（`abortAll`）。

### 渲染界面与文档
- **全局右侧对话面板（[src/features/agent/AgentPanel.tsx](../../src/features/agent/AgentPanel.tsx)、[src/features/agent/agent.css](../../src/features/agent/agent.css)）**：接入 [src/App.tsx](../../src/App.tsx) 与 [src/styles.css](../../src/styles.css)，支持工具栏按钮与 `Cmd/Ctrl+Shift+A` 展开/收起、Esc 关闭与焦点返回、宽屏并排与窄窗口全宽、实时**当前页面对象**轻量上下文胶囊（自动过滤排除对象）、流式 Markdown 展示、可折叠工具轨迹、会话内审批卡片与点击前先 `flush` 的非抢占式 UI 卡片、Vault 锁定解锁引导、会话搜索/重命名/清空及模型快捷切换。
- **设置页与就近排除开关（[src/features/agent/AgentSettings.tsx](../../src/features/agent/AgentSettings.tsx)、[src/features/agent/AgentExclusionToggle.tsx](../../src/features/agent/AgentExclusionToggle.tsx)）**：在设置页新增“工作台 Agent”分区（模型服务管理与连接测试、Agent 授权策略、解耦 Embedding 与索引管理、敏感排除总览），并在台账系统与技术文档详情区提供就近排除开关；全面遵循外观变量、`-webkit-app-region: no-drag` 与深浅色/高对比度/减少透明度/减少动态效果设置。
- **架构与项目文档**：新增 [docs/adr/0019-conversational-agent-architecture.md](../../docs/adr/0019-conversational-agent-architecture.md)，同步更新 [CONTEXT.md](../../CONTEXT.md)、[docs/usage.md](../../docs/usage.md)、[docs/tools.md](../../docs/tools.md) 与 [AGENTS.md](../../AGENTS.md)。

## 2. 代码审查与修复摘要

完成实现后并行执行了 **Standards** 与 **Spec** 两轴审查，并对发现的全部阻塞与重要问题完成修复和补测：
- **权限与安全隔离**：为 `host.knowledge.search` 设立 Agent 专用权限 `host:knowledge:read`；加固 `ActionBroker.authorized` 多跳调用链全链校验；`resolveEmbedding` 变更 `baseUrl` 时禁用已保存密钥回退；统一 `isRemoteEndpointUrl` 使远端 `https://` Ollama 同样必须确认云端外发告知；`verifyVaultIntegrity` 覆盖 `model_provider_secrets` 与 `agent_secrets` 密文验签；Vault 锁定实时中止进行中对话与连接测试，渲染层补齐 `vault.ensureUnlocked()` 与锁定时清空草稿密钥。
- **编排与生命周期健壮性**：写动作审批期间通过 `suspendTimeout` 暂停/延后 10 秒无头超时；使用 `AsyncLocalStorage` + 串行审批互斥锁消除并发工具调用 ID 竞态；锁定单轮 `generation` 防止切换资料代次串写；在主进程补齐应用关闭、备份/恢复与更新冻结保护及 IPC 参数校验；修正 Level-2 压缩与 `continueTurn` 对 Anthropic 角色严格交替的兼容；修正 `stopTurn` 干净终止不追加错误文本；支持 OpenAI `/responses` SSE 协议。
- **知识索引与界面细节**：禁止 `KnowledgeIndex.search` 在主线程同步重切分或绕过暂停/清空状态；排除对象立即删除既有分块与向量；增强中文无空格自然句 FTS5 召回；文档大纲跳过围栏代码块内 `#`；订阅 `ui.onChanged` 使 Agent 创建文档/任务触发增量刷新；彻底删除文档时同步清理排除 ID；迁移全局 `.workspace-body` 至 `src/styles.css`，补齐设计令牌、Esc 焦点返回、窄窗口 UI 卡片自动收起面板、删除/清空确认与异步错误捕获。

## 3. 已执行验证结果

| 检查项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查与工具自动发现 | `npm run typecheck` | 通过（0 错误，含 `tools:generate`） |
| 操作指引一致性检查 | `npm run guidance:check` | 通过（退出码 0，可用指引 50 项、版本记录 16 项；既有历史人工核对警告为非阻断） |
| 工具广场索引与产物校验 | `npm run marketplace:check` | 通过（退出码 0） |
| 全量 Vitest 单元与集成回归 | `npm test` | **57/57 测试文件通过（362 passed, 3 skipped, 0 failed）**，其中新增 4 个 Agent 套件共 19 项用例全部通过（[agent-providers.test.ts](../../tests/agent-providers.test.ts)、[agent-orchestrator.test.ts](../../tests/agent-orchestrator.test.ts)、[agent-knowledge.test.ts](../../tests/agent-knowledge.test.ts)、[agent-backup.test.ts](../../tests/agent-backup.test.ts)） |
| 生产构建（渲染层 + 主进程 + Worker） | `npm run build` | 通过（退出码 0，产出 `dist/`、`dist-electron/main.cjs`、`dist-electron/preload.cjs`、`dist-electron/agent-rag-worker.cjs` 等） |

## 4. 未验证范围与剩余限制

1. **Docker 虚拟桌面 Electron Playwright E2E 未执行**：当前环境 `docker info` 不可用，已编写并通过类型检查的桌面回归脚本 [tests/e2e/workbench-agent.spec.ts](../../tests/e2e/workbench-agent.spec.ts) 未在本机运行。遵循 `AGENTS.md` §8 规范，未擅自改用占用前台桌面的 `npm run test:e2e:desktop`。可在 Docker 就绪后执行：
   ```bash
   npm run test:e2e -- tests/e2e/workbench-agent.spec.ts
   ```
2. **真实公网云端模型服务与真机打包验收**：本轮测试使用本地回环模拟 HTTP 服务端与注入传输覆盖 OpenAI（Chat Completions / Responses）、Anthropic Messages 与 Ollama 协议分支；真实云端 API 网关（如 OpenAI、Anthropic、第三方兼容中转）联调、真实本机 Ollama 大模型联调，以及 macOS / Windows 安装包运行与原生窗口拖拽区鼠标实测需在目标环境或 CI 中补充验收。
3. **二期本机 MCP Server**：按规格与 ADR 0019，本轮仅完成主进程共享内核解耦与非聊天 Agent 回退全局确认弹窗路径预留，本机 MCP 传输壳将在二期独立交付。
