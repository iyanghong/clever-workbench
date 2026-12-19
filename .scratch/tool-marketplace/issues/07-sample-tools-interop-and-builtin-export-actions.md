# 07: 样例工具跨工具/主体互调联动与内置导出包动作对齐

**What to build:** 在官方 `marketplace/` 的两款样例工具中落盘真实的跨工具跳转与主体文档创建联动，对齐 5 个内置纯前端导出包的无头动作与清单声明，并跑通“广场安装 → 无头执行 → 跨工具/主体互调”端到端闭环。

**Blocked by:** 02、04、06

**Status:** ready-for-human

- [x] 完善 `marketplace/tools/jwt-codec/` 跨工具与主体联动能力并补齐权限声明（`tool:data-format:open`、`tool:config-diff:open`、`host:documents:write`）：
  - 在解析 JWT 后提供“在数据格式助手中打开 Payload”（调用 `tool.data-format.open`）、“在配置对比中对比两份 Payload”（调用 `tool.config-diff.open`）及“保存排查笔记到技术文档”（调用 `host.documents.create`，触发工作台确认框）。
- [x] 完善 `marketplace/tools/regex-tester/` 跨工具联动能力并补齐权限声明（`tool:text-transform:open`、`tool:table-data:open`）：
  - 提供将提取匹配结果一键发送到“批量文本处理”或“表格数据转换”界面的操作。
- [x] 对齐任务 02 中 5 个内置纯前端工具的导出 `.cwbtool` 构建产物：为每个导出包同步打包其 `dist/actions.js` 及 `manifest.json` 的 `actions` 声明，使导出的工具包与内置版本在动作契约上保持一致。
- [x] 重新执行 `npm run marketplace:build` 与 `npm run marketplace:check`，更新 `marketplace/packages/*.cwbtool` 与 `marketplace/registry.json`（确认索引 `actions` 与 `permissions` 摘要与包内清单完全一致）。
- [x] 在真实 Electron 中完成完整端到端验证：从本地测试源（指向本仓库 `marketplace/` 的本地 HTTP/Git 夹具）安装 `jwt-codec` 与 `regex-tester` → 关闭工具页后通过动作总线无头调用 `tool.jwt-codec.decode-jwt` 与 `tool.regex-tester.match` → 打开 `jwt-codec` 验证一键跳转 `data-format`/`config-diff` 预填内容及调用 `host.documents.create` 确认建档成功。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：13、16、17、19。

测试边界：Playwright Electron 使用隔离资料目录和本地广场源，覆盖真实安装、无头调用、带参 UI 跳转与写确认建档完整用户路径。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待前置任务 02、04、06 完成后实施。
- 2026-12-19 实施完成。从本地 Git 安装两款样例后删除仓库，离线调用、传参及建档验证通过。五个内置导出包均验证了动作契约、独立运行与内置 ID 保护。详见[实施与验证记录](../implementation.md)。
