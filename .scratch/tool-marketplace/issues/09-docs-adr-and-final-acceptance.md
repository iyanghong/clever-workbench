# 09: 架构决策、领域文档同步与安装版全链路验收

**What to build:** 落盘架构决策 ADR 0018 并同步更新领域术语与项目文档，在开发态与 macOS 打包安装版完成全链路验收（含外置包安全、外观/窄窗口/原生弹窗关闭、包体评估及既有功能零回归），输出实测记录。

**Blocked by:** 07、08

**Status:** ready-for-human

- [x] 新增架构决策记录 `docs/adr/0018-sandboxed-external-tools-and-git-marketplace.md`，明确记录“内置源码工具 + 运行时断网沙箱外部工具 + 主进程统一动作总线”的双轨边界、安全与凭据红线及面向 Agents 的演进原则。
- [x] 同步更新项目文档（严格保留工作区既有未提交改动，仅增量更新本次范围）：
  - [CONTEXT.md](../../../CONTEXT.md)：补充“内置工具”“外部工具”“工具包”“工具合集包”“工具广场”“工具源”“工作台动作”“动作总线”术语并注明避免混用。
  - [docs/tools.md](../../../docs/tools.md)：补充外部工具包格式（`.cwbtool`/`.cwbtools`）、Git 工具广场仓库格式（`registry.json`）、维护脚本、`window.cwbTool` SDK v1 与动作总线契约文档。
  - [docs/usage.md](../../../docs/usage.md) 与 [AGENTS.md](../../../AGENTS.md)：同步用户操作流程与双轨工具架构规范（消除“不支持运行时外部工具”的过时口径冲突）。
- [x] 执行全量生产构建与测试回归：
  - `npm run tools:generate`、`npm run marketplace:check`、`npm run typecheck`、`npm run build`
  - Vitest 全量相关套件（含既有 `tool-registry`、`productivity-tools`、`zip-tools`、`home`、`vault`、`restore`、`encrypted-backup` 及本次新增全部套件）。
  - Playwright Electron 开发态回归（含本次新增套件及既有 `tools`、`productivity-tools`、`home`、`backup`、`unified-appearance`、`dialog-polish`）。
- [x] 构建 macOS 打包产物（`npm run dist:mac`）并使用 `CWB_TEST_EXECUTABLE` 配合隔离资料目录执行安装版验收：
  - 验证安装版脱离源码目录后，5 个内置纯前端工具的导出 `.cwbtool` 路径与内容有效，实测记录安装包体积增量。
  - 验证安装版下广场安装、离线导入导出、断网沙箱 CSP、隐藏沙箱无头动作、跨工具/主体互调、写动作确认、加密备份恢复全组合流程。
  - 验证浅色/深色/跟随系统、高对比度、减少动态效果、减少透明度同步至沙箱外部工具，以及正常/窄窗口布局、键盘焦点、Esc、焦点返回和弹窗 `no-drag` 原生鼠标关闭。
- [x] 在 `.scratch/tool-marketplace/implementation.md` 记录完整实施与实测报告，明确区分开发运行、macOS 安装版运行、本地 HTTP/Git 夹具验证与未实测项（如 Windows 实机安装版、真实公网 GitHub 私有仓联调）；不擅自创建 Git 提交、推送或正式 Release。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：21、22 及 1–22 组合验收。

测试边界：覆盖 Vitest、开发态 Playwright Electron 与 macOS 安装版（`CWB_TEST_EXECUTABLE`），全部使用隔离 `CLEVER_WORKBENCH_DATA_DIR`；未实测平台或真实远端场景如实记为未验证项，绝不虚报通过。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待前置任务 07、08 完成后实施。
- 2026-12-19 实施完成。已完成 ADR 0018、术语、用户与开发文档、包体积对比及开发态与 macOS arm64 安装版验收。按用户要求将本地回归迁到 Docker 虚拟桌面。最后的弹窗修复和 X11 读取在容器中验证，最终包完成静态校验，未重新启动本机应用。详见[实施与验证记录](../implementation.md)。
