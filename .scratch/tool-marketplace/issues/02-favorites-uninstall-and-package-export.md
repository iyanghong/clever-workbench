# 02: 首页收藏联动、彻底卸载与单包/合集包导出导入

**What to build:** 让已安装外部工具无缝接入工作台首页常用与彻底卸载流程，并支持导出单个纯前端工具（含内置 5 个效率工具与已安装外部工具）为 `.cwbtool` 以及多选批量导出/导入 `.cwbtools` 合集包。

**Blocked by:** 01

**Status:** ready-for-human

- [x] 扩展首页常用校验与展示（`electron/store.ts`、`src/features/home/HomePage.tsx`、`FavoriteButton.tsx`）：`favorites()` 与 `favorite.set` 同时识别内置 `toolCatalog` 与已安装 `installed_tools`，首页卡片正确展示外部工具标题、图标并可一键打开及统一排序。
- [x] 实现外部工具卸载流程：工具卡片更多菜单提供“卸载”（内置 6 工具均不提供卸载）；弹出复用 `Dialog.tsx` 的确认框，明确提示将移出首页收藏并清空工具偏好，并提供“先导出备份”快捷动作；确认后在同一事务中删除 `installed_tools`、`tool_kv` 及对应首页收藏项，提交后清理运行目录与无引用 `.cwbtool` 文件。
- [x] 新增构建步骤，为现有 5 个内置纯前端工具（`config-diff`、`data-format`、`table-data`、`text-transform`、`time-cron`）生成标准自包含 `.cwbtool` 离线包（复用其既有 `renderer/index.tsx` 与 `logic.ts`，适配 `window.cwbTool.clipboard` 与 `--cwb-*` 主题变量），随构建与安装包落盘至受控内置资源目录；记录打包产物对包体体积的实际增量。
- [x] 实现单工具导出：工具卡片菜单对 5 个内置纯前端工具与全部已安装外部工具开放“导出为 `.cwbtool`”（`zip-text` 明确不可导出）；外部工具直接输出其规范包文件，内置纯前端工具输出预构建标准包，经系统保存对话框原子写入目标路径。
- [x] 实现 `.cwbtools` 合集包格式（`bundle.json` + `packages/<id>-<version>.cwbtool`，最多 50 项、压缩包总上限 200 MB）：
  - “我的工具”提供“批量导出”多选模式，支持勾选任意可导出工具一键导出 `.cwbtools`。
  - “导入工具”自动识别 `.cwbtool` 与 `.cwbtools`；合集包先校验清单、全部子包路径安全与 SHA-256，展示逐项预览（新增安装 / 升级 / 重装 / 降级 / 已内置跳过 / 校验失败），由用户勾选确认后逐项原子安装并汇报每项结果（内置 ID 自动跳过不阻断其余外部工具）。
- [x] 补齐 Vitest 与 Playwright Electron 验证：验证内置 5 工具导出产物可导入并校验合法、已安装外部工具导出再导入到另一隔离资料库离线运行正常、混合合集包导入自动跳过内置项、外部工具加首页常用后卸载彻底清理（含收藏/偏好/文件）及既有首页与 `zip-text` 测试零回归。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：2、3、4（合集包）、6、7。

测试边界：复用并扩展 `tests/home.test.ts`、`tests/tool-registry.test.ts`、`tests/e2e/home.spec.ts`、`tests/e2e/tools.spec.ts` 与 `tests/e2e/productivity-tools.spec.ts`，使用隔离资料目录验证收藏、卸载与导出导入全流程。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待前置任务 01 完成后实施。
- 2026-12-19 实施完成。完成首页常用、彻底卸载、五个内置离线副本与单包及合集导入导出。实际验证混合合集跳过内置项、另一资料库离线导入和偏好隔离。详见[实施与验证记录](../implementation.md)。
