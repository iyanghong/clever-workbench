# 05: 主进程统一动作总线、内置工具动作与带参界面打开

**What to build:** 在主进程建立面向后续 Agents/MCP 的统一动作总线（`ActionRegistry` & `ActionBroker`），注册 5 个内置纯前端工具的无头计算与带参 `open` 动作，并打通外部工具通过 `window.cwbTool.actions` 与 `launch` 调用内置工具动作及带参跳转。

**Blocked by:** 01

**Status:** ready-for-human

- [x] 设计并实现主进程 `ActionRegistry` 与 `ActionBroker`：
  - 统一命名空间 `host.<domain>.<action>` 与 `tool.<toolId>.<action>`，每条动作声明 `id`、`provider`（`host` | `builtin-tool` | `external-tool`）、`providerId`、`title`、`description`、`mode`（`headless` | `ui`）、`effect`（`read` | `write`）、`requiredPermission`、`inputSchema`、`outputSchema`（标准 JSON Schema 子集，直接对齐 LLM Tool Calling 与 MCP）。
  - 抽象调用方身份 `caller: { kind: 'host' | 'builtin-tool' | 'external-tool' | 'agent', id, chain }`，支持为未来 Agent 配置独立策略；类型层预留 `events` 契约但不启动后台事件触发器。
  - 实现统一仲裁防护：JSON Schema 入参校验（payload 上限 2 MB）、`store.generation`/`restoring`/`updateFrozen` 检查、最大调用深度 `maxDepth = 4`、同动作环路拦截与全调用链防借壳提权校验框架。
- [x] 为现有 5 个内置纯前端工具注册首批动作（无头计算直接复用 `tools/*/logic.ts`）：
  - `tool.config-diff.compare`（`headless`）与 `tool.config-diff.open`（`ui`，支持 `left`/`right`/`mode`）
  - `tool.data-format.process`（`headless`）与 `tool.data-format.open`（`ui`，支持 `input`/`operation`）
  - `tool.table-data.convert`（`headless`）与 `tool.table-data.open`（`ui`）
  - `tool.text-transform.transform`（`headless`）与 `tool.text-transform.open`（`ui`）
  - `tool.time-cron.inspect`（`headless`）与 `tool.time-cron.open`（`ui`）
- [x] 打通 `mode: 'ui'` 带参打开链路：主进程验证权限与参数后通知主窗口通过既有 `navigate` 跳转（确保切页前等待编辑器 `flush`）；5 个内置工具页面接收初始参数并预填表单，外部工具容器通过 `window.cwbTool.launch.get()` / `onLaunch(cb)` 接收初始参数。
- [x] 在 `window.cwbTool` SDK v1 与 `window.desktop.toolSdk` 中接入 `actions.list(filter?)`（只返回当前工具权限范围内的可用动作与 Schema）与 `actions.invoke(actionId, input)`；工具安装、升级或卸载时动态刷新 `ActionRegistry`。
- [x] 补齐 Vitest 与 Playwright Electron 验证：验证 5 个内置工具无头动作契约、入参校验、权限匹配（`tools:invoke` / `tool:<id>:*` / `tool:<id>:<action>`）、超深度与环路拒绝；在 Electron 中验证沙箱外部工具无头调用 `tool.data-format.process` 及一键带参跳转打开 `tool.config-diff.open` 并预填输入，且切页前保存链路保持有效。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：16、19（部分）。

测试边界：Vitest 覆盖 `ActionRegistry`/`ActionBroker` 契约、权限规则、深度/环路限制与内置 5 工具无头动作；Playwright Electron 验证真实沙箱外部工具跨工具无头调用与带参 UI 打开。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待前置任务 01 完成后实施。
- 2026-12-19 实施完成。已接入内置十个动作、统一仲裁、权限过滤与保存后跳转。已验证五项计算、五项预填打开和环路、深度、数据与授权限制。详见[实施与验证记录](../implementation.md)。
