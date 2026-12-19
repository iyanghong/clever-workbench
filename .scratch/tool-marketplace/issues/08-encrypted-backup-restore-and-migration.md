# 08: 完整加密备份、跨代次恢复与 v13 迁移兼容

**What to build:** 将已安装外部工具规范包、工具偏好、广场源配置与加密私有源 Token 完整纳入工作台加密备份与原子恢复流程，确保跨设备离线恢复立即可用，同时保持历史 v13 备份平滑迁移。

**Blocked by:** 02、04、06

**Status:** ready-for-human

- [x] 扩展 [electron/backup.ts](../../../electron/backup.ts) 备份格式与清单校验：
  - `safeEntry` 放行 `tool-packages/<64位十六进制sha256>.cwbtool`，拒绝其他任意目录或越界文件名。
  - 备份清单 `manifest.json` 补充 `installedTools` 计数，并记录所有 `tool-packages/*.cwbtool` 的 `size` 与 `sha256`。
  - 创建备份时打包当前资料代次中全部被 `installed_tools` 引用的规范 `.cwbtool` 文件，同时按既有 ADR 0011 规则用独立备份密码重加密保护包含 `tool_source_secrets` 在内的资料密钥。
- [x] 扩展恢复预检与跨代次原子切换：
  - 恢复预检校验数据库完整性、`validateVault`（含 `tool_source_secrets`）、以及每条 `installed_tools.packageHash` 在备份中均有对应 `.cwbtool` 且哈希、清单均合法。
  - 准备新资料代次目录时解压校验所有 `.cwbtool` 重建 `<nextGeneration>/tool-runtime/<toolId>/`，再随 `CURRENT` 原子切换生效；工具安装、导入、同步或无头动作进行中时阻止恢复切换，恢复完成后销毁旧代次无头沙箱 Runner 并刷新 `ActionRegistry`。
- [x] 验证跨版本兼容：
  - 历史 `schemaVersion = 13` 备份（不含 `tool-packages/` 和新增四表）可正常预检、恢复并自动迁移至 v14（默认官方源自动初始化，外部工具为空）。
  - 更高版本（如模拟 v15）或缺失/损坏 `tool-packages/*.cwbtool` 的备份被预检明确拒绝，原有资料库与已安装工具保持完整不受影响。
- [x] 补齐 Vitest 与 Playwright Electron 验证：
  - 覆盖**无主密码（系统保护）**与**启用主密码**两种模式：安装外部工具、写入 `tool_kv`、设为首页常用、配置带加密 Token 的私有源后创建完整加密备份，在全新隔离资料目录恢复（模拟换机），断言断网即可直接运行已恢复外部工具、`tool_kv` 与首页收藏完整保留、私有源 Token 可解密复用且从未明文落盘或暴露给渲染层。
  - 复用并确保 `tests/restore.test.ts`、`tests/encrypted-backup.test.ts`、`tests/automatic-backup.test.ts`、`tests/e2e/backup.spec.ts` 全部通过。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：20、21。

测试边界：Vitest 覆盖备份/恢复契约、损坏包回滚、v13 迁移与双保护模式；Playwright Electron 验证真实 UI 备份与恢复后外部工具立即可用、无头动作与收藏生效。全程使用隔离资料目录。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待前置任务 02、04、06 完成后实施。
- 2026-12-19 实施完成。两种保护模式均完成跨资料目录恢复。已验证 v13 历史备份迁移、损坏及过新资料拒绝、旧会话失效、私有源 Token 复用和主密码轮换。详见[实施与验证记录](../implementation.md)。
