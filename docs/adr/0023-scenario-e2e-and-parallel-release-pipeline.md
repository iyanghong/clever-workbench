# 按核心业务场景组织 E2E 测试并拆阶段并行执行发布流水线

状态：已接受（维护者于 2026-12-24 确认）。

随着功能迭代，Playwright 桌面端 E2E 累积到 55 个按历史开发批次拆分的 spec（201 个用例、近 200 次 Electron 冷启动），在单 worker 下跑完一次安装版验收需要 27.6 分钟；同时 `release.yml` 将跨平台单测、打包与全量串行 E2E 全部塞入单个 `build-macos` 任务，导致任意单测偶发失败都要重跑 30 分钟以上的完整构建，且 `desktop.yml` 在每次 `master` 推送时抢占 macOS runner。我们决定将 E2E 收敛为 11 个按领域模块划分的场景化 spec、拆分发布流水线的构建与并行验证阶段，并调整日常桌面回归触发时机。

## 决策内容

1. **E2E 按 11 个核心业务场景组织并按边界复用实例**：
   - 将原 55 个 spec 归并为 `workbench-shell`、`ledger-workspace`、`ledger-import`、`tasks-and-review`、`knowledge-notes`、`knowledge-library`、`workbench-agent`、`tools-and-marketplace`、`vault-and-backup`、`guidance`、`update` 共 11 个场景文件。
   - 历史 UI 改版验收用例去重并入对应业务场景；同场景内常规交互通过 `sharedDesktopTests` 复用单个 Electron 实例，仅涉及重启持久化、主密码与钥匙串、完整备份恢复、更新事务及首次版本指引的用例保持独立冷启动。
   - `tests/e2e/launch.ts` 在常规测试启动前预写 `guidance/state.json`，消除每次冷启后跳过版本指引所需的额外 IPC 与整页重载；单分片内保持 `workers: 1`，防止系统剪贴板与原生窗口焦点串扰。
2. **演进 ADR 0014 的操作指引验证边界**：
   - 保留 [ADR 0014](0014-bundle-operation-guides-with-releases.md) 关于离线分发、版本绑定与非阻断警告的全部产品决策，将 8 个零散指引 E2E（45 个用例）收缩为 1 个 `guidance.spec.ts`，专注验证离线抽屉、安全跳转、跨版本合并、输入/更新避让、备份恢复不回退本机记录及坏条目降级。
   - 逐条指引的目录完整性、引用路径与发布绑定继续由 Vitest（`tests/guidance-catalog.test.ts`、`tests/release-guidance.test.ts`）和 `scripts/check-operation-guidance.mjs` 守门，不再用 E2E 重复重演全部业务界面。
3. **发布流水线拆分为三阶段并行且失败仅重跑受损阶段**：
   - **阶段 1 并行**：`unit-tests`（`ubuntu-latest` 跑跨平台 Vitest 与指引检查，放宽 `vitest.config.ts` `maxWorkers`）、`build-macos`（打包 DMG/ZIP、原生签名/传输/asar 校验及 4 个 macOS 原生单测）、`build-windows`（打包 EXE 与静默安装/asar 校验）。
   - **阶段 2 并行**：复用阶段 1 安装包（测试环境设置 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`），`verify-macos` 通过 3 个并行 shard（`--retries=1`）跑完安装版全部 11 个重构后场景 E2E；`verify-windows` 扩展为核心冒烟（`@smoke` 覆盖壳启动、台账、笔记、工具与 ZIP）。
   - **阶段 3 发布**：`publish`（`ubuntu-latest`）汇总双端产物、生成统一 `SHA256SUMS` 并原子发布正式 Release。
   - `scripts/release-tools/local.mjs` 恢复失败发布时改用 `/rerun-failed-jobs`，只重跑失败分片，不重新执行已通过的打包与单测；`desktop.yml` 改为仅 `pull_request` 与 `workflow_dispatch` 触发，避免日常推送与正式发布争抢 macOS runner。

## 考虑过的替代方案

- **只归并文件与共享实例，完整保留 45 个指引 E2E 与全部历史改版用例**：加速幅度有限，且后续每次微调界面仍需维护大量重复的指引界面重演。
- **发布流水线只跑极简 `@release` 子集，将全量回归移出发布门禁**：虽可再缩短约 2 分钟，但场景合并加 3 分片并行后全量 macOS E2E 已可压至 3–4 分钟，不降发布覆盖面更稳妥。
- **在单个 runner 内提高 Playwright `workers > 1`**：容易引起剪贴板清理、原生鼠标事件与钥匙串状态串扰；采用跨 runner 分片并行可在保持隔离的同时获得更高加速比。
- **同步合并 59 个 Vitest 单元测试文件**：Vitest 在移除 `maxWorkers: 2` 上限并迁至 `ubuntu-latest` 并行后已不在发布关键路径上，大拆单测文件收益小且风险高。

## 后果

- 后续新增功能 E2E 应优先加入对应的 11 个场景 spec 并在不污染全局状态时复用 `sharedDesktopTests`，避免再次按开发批次平铺大量零散文件。
- Windows 发布门禁从单一工具冒烟扩展到壳、台账、笔记与工具四类 `@smoke` 场景；改动这四个场景的冒烟用例时须保持 Windows 路径与快捷键兼容。
- `master` 日常推送不再自动触发 `desktop.yml`，完整跨平台打包回归在 PR、手动触发或正式发布时执行。
