# 04: 工具广场视图、多 Git 源管理与混合拉取安装升级

**What to build:** 在工具页交付“我的工具 / 工具广场”切换与多 Git 源管理能力，实现免装 Git 的 HTTPS 直连与本机 `git` CLI 混合拉取、私有源 Token 加密保护、离线缓存浏览以及一键安装与原地升级。

**Blocked by:** 03

**Status:** ready-for-human

- [x] 预置默认官方工具源（指向 `https://github.com/iyanghong/clever-workbench`，分支 `master`，子目录 `marketplace`，允许用户停用或修改），支持新增、编辑、启停用、删除与测试连接多个自定义 Git 源（可配置分支/标签、子目录、`transport: auto | https | git-cli`、`authMode: none | token | git-credential`）。
- [x] 将 `tool_source_secrets` 接入 `Vault`（[electron/vault.ts](../../../electron/vault.ts)）：使用统一资料密钥与 `seal`/`unseal` 认证加密（AAD 绑定 `tool-source:<sourceId>`），同步接入 `validateVault(db)` 与主密码启停/更改流程；渲染层仅获知 `hasToken: boolean`，永不回显明文、不进快照与日志；设主密码且锁定时编辑或使用加密 Token 源先引导解锁。
- [x] 实现主进程混合 Git 拉取器：
  - **HTTPS 直连**：通过 Electron `net.fetch`（沿用手动单跳重定向校验模式）支持 GitHub/GitLab/Gitea/通用 raw 读取 `registry.json` 与相对路径 `.cwbtool` 及合规 `https://` 外链，免装本机 Git；`token` 仅向同源主机发送，跨域重定向严格剥离授权头；`git-credential` 按需非交互复用本机 Git 凭据助手且不落明文。
  - **本机 `git` CLI**：对 SSH（`git@...`、`ssh://...`）或 `git-cli` 源在受管缓存目录执行参数化非交互浅克隆（优先 `--depth 1` + sparse-checkout，回退普通浅克隆；设置 `GIT_TERMINAL_PROMPT=0` 等与超时，严禁 shell 拼接）；未安装 Git 时仅该源清晰报错，不影响 HTTPS 源与本地导入。
- [x] 实现广场同步、离线缓存与安装/升级校验：
  - 仅在新增/保存源、测试连接或手动点击“刷新”时联网，不后台轮询；校验通过的 `registry.json` 缓存至 `tool_sources.cachedRegistryJson`，断网时可继续浏览上次同步列表并提示离线。
  - 安装/升级下载完成后强制核对字节数、SHA-256，并核对包内 `manifest.json`（`id`/`version`/`sdkVersion`/`permissions`/`actions`）与索引记录一致，不一致即拒绝并清理暂存；升级保留该工具既有 `tool_kv` 偏好并记录来源 `sourceId`/`sourceName`。
- [x] 升级 `ToolsPage` 界面与“管理源”弹窗（复用 `Dialog.tsx`，遵守 `no-drag`/Esc/焦点返回/窄窗口/外观设置）：
  - 顶部增加“我的工具 / 工具广场”切换；广场视图提供源筛选、“刷新”（显示上次同步时间）、“管理源”、关键词与标签筛选。
  - 卡片展示图标、名称、版本、作者、简介、标签、来源、动作数量及状态按钮（安装 / 更新到 vX.Y.Z / 已安装 / 已内置 / 需升级工作台），安装/升级前弹出确认框展示权限与变更摘要；“我的工具”卡片同步显示有更新标识。
- [x] 补齐 Vitest 与 Playwright Electron 验证：用本地回环 HTTP 源（公开 + Token + 跨域重定向防泄密）与本地 bare Git 仓库（`git-cli`）端到端验证刷新、安装、更新保留偏好、缺 Git 报错、离线缓存浏览及主密码锁定状态下 Token 保护边界。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：1、8、9、10、11、12、22（部分）。

测试边界：使用本地 HTTP 测试服务和临时 bare Git 仓库，不向真实远端仓库写入或依赖公网波动；复用 `tests/vault.test.ts` 模式校验加密与锁定边界，Electron E2E 覆盖广场完整交互与刷新/升级行为。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待前置任务 03 完成后实施。
- 2026-12-19 实施完成。多源与 Token 保护已实现。经本机回环 HTTP、重定向及 bare Git 仓库验证安装、更新和缓存。初次验收使用 main，发布前确认官方仓库仅在 master 维护工具目录，预置源已同步改为 master。详见[实施与验证记录](../implementation.md)。
