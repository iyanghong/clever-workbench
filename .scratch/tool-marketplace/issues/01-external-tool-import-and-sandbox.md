# 01: 本地导入外部工具包与断网沙箱运行

**What to build:** 将侧栏入口更名为“工具”，打通单个 `.cwbtool` 工具包的校验、确认导入、SQLite v14 代次落盘，以及通过 `workbench-tool://` 严格断网沙箱与 `window.cwbTool` SDK v1 立即运行外部工具的完整首条链路。

**Blocked by:** 无，可首先开始

**Status:** ready-for-human

- [x] 定义 `.cwbtool` 共享类型与主进程包校验模块：严格校验标准 ZIP、UTF-8 路径、无绝对路径/路径穿越/符号链接/跨平台大小写重名，强制限制压缩包 ≤ 20 MB、解压 ≤ 50 MB、文件数 ≤ 500；校验 `manifest.json`（`schemaVersion: 1`、`id`、SemVer `version`、`sdkVersion: 1`、`minAppVersion`、`entry`、`actionsEntry`、白名单 `permissions`、合法 `actions` 与静态安全 SVG/图标名）。
- [x] 完成 SQLite `schemaVersion` 13 → 14 迁移与建表（`installed_tools`、`tool_sources`、`tool_source_secrets`、`tool_kv`），同步更新 `schemaTables`；确保 v13 资料库平滑升级（初始化默认官方源配置、外部工具为空），旧版本遇到 v14 资料库明确拒绝不降级。
- [x] 在当前资料代次目录建立 `<generationDir>/tool-packages/<sha256>.cwbtool` 与 `<generationDir>/tool-runtime/<toolId>/` 原子安装/覆盖机制：先在暂存目录校验并解压，成功后再原子切换运行目录并提交事务；失败仅清理本次创建的临时文件，不影响原有版本。
- [x] 强制保护内置工具 ID：单包导入与 `toolCatalog` 同 ID 时明确提示并拒绝覆盖；与已安装外部工具同 ID 时进入升级/重装/降级确认流程，更新后保留该工具既有 `tool_kv` 偏好。
- [x] 注册主进程受控协议 `workbench-tool://<toolId>/<assetPath>`：仅服务当前 `store.generation` 已安装工具运行目录，做 `realpath` 越界与符号链接检查；所有响应下发严格断网 CSP（`default-src 'none'; connect-src 'none'; ...` 限定到 `workbench-tool://<toolId>`）；主窗口 `index.html` 仅补充 `frame-src 'self' workbench-tool:`。
- [x] 实现外部工具沙箱容器 `<iframe sandbox="allow-scripts allow-forms">` 与主进程自动注入的 `__cwb_sdk__.js`（带随机会话令牌的 `MessageChannel`/`postMessage` → `window.desktop.toolSdk` → `secureHandler` + generation 检查），交付 SDK v1 基础能力：
  - `tool` 元信息与 `theme`（同步浅色/深色/高对比度/减少动态效果/减少透明度及 `--cwb-*` 语义 CSS 变量）
  - `clipboard`（校验 `clipboard` 权限，上限 5 MB）
  - `files`（校验 `file-read`/`file-write` 权限，经原生文件对话框单文件读写，上限 10 MB，不暴露完整本机路径）
  - `storage`（校验 `storage` 权限，按 `toolId` 隔离存于 `tool_kv`，单键 ≤ 128 KB，单工具 ≤ 2 MB）
- [x] 更新侧栏模块名称为“工具”，在 `ToolsPage` 提供“导入工具”入口、导入确认弹窗（复用 `Dialog.tsx`，展示名称、ID、版本变化、来源、SHA-256、声明权限、暴露动作摘要及断网沙箱说明）、卡片来源/版本标签、搜索与来源筛选（全部/内置/已安装）及工具详情弹窗；导入后无需重启即可直接打开运行。
- [x] 补齐 Vitest 与真实 Electron Playwright 验证：覆盖合法包导入运行、深浅主题实时同步、SDK 权限放行与拒绝、恶意包尝试访问 `window.desktop`/发起外网 `fetch`/加载外部资源/越权调用/路径穿越/符号链接/内置 ID 覆盖均被拦截，以及导入中阻止恢复切换与退出/刷新零回归。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：1（部分）、4（单包）、5、14、15、22（部分）。

测试边界：Vitest 覆盖包校验、SQLite v14 迁移与权限规则；Playwright Electron（复用 `tests/e2e/launch.ts` 与临时 `CLEVER_WORKBENCH_DATA_DIR`）验证真实 `workbench-tool://` 协议、CSP 断网拦截、iframe 隔离、原生对话框文件读写和交互细节。不得触碰真实用户资料目录。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待按依赖实施。
- 2026-12-19 实施完成。本地安装和覆盖、SQLite v14 迁移、资源隔离、主题、SDK 能力及恶意包拒绝已实现。基线 v13 程序打开迁移后资料时明确拒绝，文件保持原样。详见[实施与验证记录](../implementation.md)。
