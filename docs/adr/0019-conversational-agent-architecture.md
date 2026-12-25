# 工作台对话式 Agent：统一动作总线、云端优先模型边界与分层持久化

2026-12-22，已采纳。适用范围包括内置对话式 Agent、多协议模型服务、Agent 授权策略、混合知识索引与二期本机 MCP 共享内核。

## 背景

[ADR 0018](0018-sandboxed-external-tools-and-git-marketplace.md) 建立了内置源码工具、断网沙箱外部工具与主进程统一动作总线，并预留了默认拒绝的 `agent` 身份。技术负责人希望通过自然语言对话把技术文档、技术台账非凭据详情、工作任务、内置操作指引与全部已授权工具串联起来。与此同时，多步工具调用与长文档分析对模型能力要求较高，与台账文件导入处理未脱敏外部交接文件的场景（[ADR 0017](0017-reviewed-local-model-imports-without-source-retention.md)）存在明显差异；第三方外部工具的最小权限边界（ADR 0018）和受保护凭据红线（[ADR 0004](0004-encrypt-secrets-on-demand.md)）也必须继续守住。

## 决策

1. **内置优先，主进程内核与界面解耦。** 首期在应用主壳提供可折叠右侧对话面板（窄窗口切全宽），但主进程将模型传输、动作授权策略、混合检索、编排循环与审批路由封装为独立共享内核。二期可直接在同一主进程内核外薄包本机 MCP Server，复用同一套权限与人工确认规则。
2. **统一复用动作总线，不做沙箱穿透式内部钩子。** 工作台 Agent 只能通过主进程 `ActionBroker` 发现和调用已登记的 `host.*` 与 `tool.<id>.*` 动作；子工具若要暴露更细能力，统一在清单中声明具名动作。`zip-text` 因涉及本机任意文件与归档密码，首期不向 Agent 暴露后台控制器。补齐 `ActionBroker` 校验，只要调用链含 `agent` 身份，整条调用链（包括外部工具转调其他外部工具）均强制核验 `Agent 授权策略`。
3. **三层授权与高级台账权限隔离。** 保留 `host.ledger.system-summary`（`host:ledger:read`）面向第三方外部工具的最小投影不变；新增独立权限 `host:ledger:detail` 供 Agent 读取服务仓库、部署节点地址/端口/字段、资源连接、访问入口 URL、运维清单、文档引用及账号用途/用户名/备注/`secretKinds`，严守 ADR 0004 绝不暴露 Vault 明文凭据。设置页按“能力分类开关 + 新安装外部工具默认关闭的逐工具开关 + 特定系统/技术文档排除名单”控权；排除对象在全部主体查询与知识索引中均不可见。
4. **分级执行与非抢占式人机审批。** 只读主体查询与无头计算在授权后自动执行并在对话中透明展示轨迹；`mode: 'ui'` 动作在内置对话中转为可点击卡片，不自动抢占当前窗口，点击后经保存协调安全跳转；所有由内置 Agent 触发（直接或经工具链转发）的 `effect: 'write'` 动作（含创建任务/文档与外部工具写动作）均在对话流中以待确认卡片逐次人工审批（无固定短超时），外部工具自主写入与二期 MCP 继续使用全局确认弹窗。已授权工具动作超过阈值（默认 25 个）时自动切为按需发现模式，单轮设步数上限（默认 12 步，可点继续）与随时中止，长对话采用“早期大工具输出自动折叠 + 近上限自动摘要压缩”。
5. **云端优先模型与 ADR 0017 显式分界。** 台账文件导入继续遵守 ADR 0017（默认本机分析、逐文件确认外发）。工作台 Agent 原生支持配置多个 OpenAI 兼容与 Anthropic Messages 云端模型服务（可选本机 Ollama），首次启用或切换云端服务时须明确告知并确认普通工作台资料外发边界。API Key 经 Vault AAD 绑定加密存入主库，沿用主密码解锁与独立备份密码迁移边界（[ADR 0010](0010-optional-master-password-for-local-secrets.md)、[ADR 0011](0011-independent-password-for-portable-backups.md)）。
6. **零原生依赖的解耦混合检索（RAG）。** Embedding 配置与对话模型解耦（支持 OpenAI 兼容 `/embeddings` 或本机 Ollama，适应 Anthropic 无向量接口的现状），开启云端索引前须确认外发说明；未配置或暂停时无缝降级为关键词/结构化检索。基于内置 `node:sqlite` 的 FTS5（trigram）与 Float32 二进制向量 BLOB 配合后台 worker 实现增量切片与 RRF 融合排序，保持零原生 C++ 插件打包约束。
7. **便携配置进主库、会话与索引落代次本机库。** 主数据库升至 SQLite v15，保存模型服务（`model_providers`）、Vault 加密密钥（`model_provider_secrets` 与独立自定义 Embedding 密钥 `agent_secrets`）及 Agent 授权策略（`agent_settings`），随完整加密备份跨设备迁移（v14 平滑迁移，旧版拒绝 v15）。对话会话与知识索引属于高体积本机衍生记录，独立存于当前资料代次目录的 `agent-local.sqlite`，随 `CURRENT` 切换自动隔离，默认不打包进完整加密备份，恢复或换向量模型后可按需重建。

## 代价与边界

- 启用云端对话或云端 Embedding 后，未被排除的技术文档、台账非凭据详情与工具结果将发送给用户指定的服务商；用户自行写在文档或备注正文中的敏感文字无法自动脱敏，需要借助敏感对象排除开关或本机 Ollama 自行把控。
- 对话会话与向量索引不随完整加密备份迁移，换机后需按需重新索引并开启新会话，换取可控的备份体积与更少的敏感副本留存。
- 首期写能力仅涵盖新建任务与新建技术文档，不支持编辑或删除已有记录（后续已有文档的受控局部修订、知识沉淀、四层检索与透明工作偏好扩展见 [ADR 0020](0020-workbench-knowledge-base-and-controlled-curation.md)；Tool SDK v2 双向工具联动、台账双轨受控写入、编排与审批升级以及二期**本机 MCP 服务**落地见 [ADR 0022](0022-agent-tool-protocol-v2-and-local-mcp.md)）。

参见[ADR 0020](0020-workbench-knowledge-base-and-controlled-curation.md)、[ADR 0022](0022-agent-tool-protocol-v2-and-local-mcp.md)、[领域术语](../../CONTEXT.md)、[工具接入与动作总线](../tools.md)与[使用说明](../usage.md#工作台-agent)。
