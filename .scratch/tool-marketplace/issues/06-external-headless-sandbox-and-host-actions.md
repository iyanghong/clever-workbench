# 06: 外部工具无头沙箱执行、主体分域动作与写操作确认

**What to build:** 为外部工具交付独立隐藏 Chromium 沙箱无头执行器（使未打开界面的外部工具也能被其他工具或未来 Agent 安全调用），并注册工作台主体首批非秘密只读/导航动作与带完整调用链确认的主体写动作。

**Blocked by:** 05

**Status:** ready-for-human

- [x] 实现主进程外部工具无头沙箱执行器（严禁使用 Node `vm` 或在主进程执行外部代码）：
  - 懒启动独立隐藏 Chromium 沙箱 Runner 窗口（`show: false, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true`），在其中按需以隔离 `<iframe sandbox="allow-scripts" src="workbench-tool://<toolId>/__cwb_actions_host__.html">` 加载并调用目标工具的 `dist/actions.js`（同样受 `workbench-tool://<toolId>` 严格断网 CSP `connect-src 'none'` 约束）。
  - 为 `dist/actions.js` 处理器提供受控 `ctx`（`ctx.invoke`、`ctx.storage`、`ctx.tool`），嵌套调用携带完整 `callerChain` 与递增 `depth` 返回主进程 `ActionBroker`。
  - 强制单次执行超时（默认 10 秒），超时或异常立即销毁隔离执行上下文，确保死循环脚本不阻塞主进程与主界面；工具卸载、升级、应用退出及 `store.generation` 切换时自动清理全部无头上下文。
- [x] 注册工作台主体首批只读与导航动作（严格遵守 ADR 0004，严禁返回任何密码、Token、私钥或私有源 Token 明文）：
  - `host.search.query`（`host:search:read`，复用 `searchWorkspace`）
  - `host.tasks.list`（`host:tasks:read`，返回未删除任务摘要，支持状态/系统/关键词筛选与条数上限）
  - `host.documents.list` / `host.documents.get`（`host:documents:read`，仅未删除文档）
  - `host.ledger.systems` / `host.ledger.system-summary`（`host:ledger:read`，返回非秘密系统/环境/服务/节点/资源/入口/账号角色结构）
  - `host.ui.navigate`（`host:ui:navigate`，受控导航至指定模块或对象，走既有保存协调）
- [x] 注册工作台主体首批写动作并落地实时确认机制：
  - `host.tasks.create`（`host:tasks:write`）与 `host.documents.create`（`host:documents:write`），复用 `Store` / `Documents` 校验与事务，写入成功后通知主窗口刷新数据。
  - 当外部工具（或由外部工具发起的调用链）调用 `effect: 'write'` 主体动作时，主进程向主窗口发起确认请求，弹出复用 `Dialog.tsx` 的确认框清晰展示**完整调用链**（如 `工具 A → 工具 B → 创建技术文档`）与参数摘要；用户拒绝则返回取消错误且不落库，确认后在当前 `store.generation` 下执行落库。
- [x] 完成全调用链防借壳提权（Confused Deputy）校验：若调用链终点涉及主体读/写动作或文件/剪贴板能力，链上每一个外部工具都必须持有该权限，缺权即拒绝。
- [x] 补齐 Vitest 与真实 Electron Playwright 验证：
  - 在不打开外部工具页面时，通过动作总线直接调用外部工具无头动作返回正确结果。
  - 死循环无头脚本在超时后自动终止且主窗口保持响应；无头脚本尝试外网 `fetch` 被 CSP 拦截。
  - 验证 `host.search.query`、`host.tasks.list`、`host.ledger.system-summary` 返回结果绝不含已写入测试账密/Token/私钥明文。
  - 验证低权限工具 A 经高权限工具 B 企图读取主体或调用 `host.tasks.create` 被拒绝；合法工具调用 `host.documents.create` 弹出含调用链的确认框，点拒绝无写入、点确认后文档列表即时出现新文档。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：17、18、19。

测试边界：Vitest 覆盖主体动作无凭据契约与防借壳提权逻辑；Playwright Electron 真实验证隐藏 Chromium 沙箱无头执行、死循环超时恢复、断网 CSP 拦截及写动作确认弹窗交互。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待前置任务 05 完成后实施。
- 2026-12-19 实施完成。已接入隔离无头执行与九个主体动作。已验证网络限制、超时回收、跨工具授权、非秘密字段范围和写入前的逐次确认。详见[实施与验证记录](../implementation.md)。
