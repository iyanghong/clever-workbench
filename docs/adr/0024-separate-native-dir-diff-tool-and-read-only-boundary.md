# 独立新建只读内置工具「目录对比与 Git」并保持配置对比纯前端可导出

状态：已接受（维护者于 2026-12-25 确认）。

新增本地目录差异对比（含文件内容级 diff）与 Git 目录文件最后提交日期树两项能力时，扫描任意本机目录与调用本机 `git` 必须通过主进程控制器与 worker 执行。若直接改造现有 `config-diff`（配置对比），会使其因依赖主进程能力而退出纯前端离线 `.cwbtool` 导出列表（见 [ADR 0018](0018-sandboxed-external-tools-and-git-marketplace.md)）。我们决定保留 `config-diff` 为纯前端可导出内置工具，独立新建带主进程能力的只读内置工具 `dir-diff`（「目录对比与 Git」），两者共享纯 TypeScript 的差异计算引擎，且首版不向动作总线或工作台 Agent 暴露任意本机目录扫描动作。

## 决策内容

1. **拆分两个稳定工具身份，共享纯前端差异引擎**：
   - 保留 `tools/config-diff/`（`id: 'config-diff'`）无主进程控制器的纯前端边界，继续由 `scripts/build-tool-packages.mjs` 生成离线 `config-diff.cwbtool`，并保持 `tool.config-diff.compare` 与 `tool.config-diff.open` 契约完全兼容（保障广场工具如 `jwt-codec` 的调用）。
   - 新建内置工具 `tools/dir-diff/`（`id: 'dir-diff'`，显示名「目录对比与 Git」），通过 `main/controller.ts` + `main/worker.ts` 承接本机目录遍历、编码解码、内容对比与本机 Git 只读查询，内部以标签页整合「目录对比」与「Git 文件提交树」。
   - 将行级 Myers 差异算法、hunk 上下文分组与行内词级高亮抽离为无 Node/Electron 依赖的纯 TypeScript 共享模块，同时服务 `dir-diff` 与升级后的 `config-diff`（解除原 1,500 行 $O(N \times M)$ 限制）。
2. **对所选本机目录严格只读**：
   - `dir-diff` 仅提供浏览、筛选、排序、复制与另存导出（`.diff`、Markdown、CSV），绝不向被对比或被检查的源目录执行同步、覆盖或写回操作；默认跳过符号链接并校验导出路径不落在工作台数据目录内。
   - 输入目录与扫描结果不自动进入**知识库**（区别于 [ADR 0021](0021-local-folder-multi-format-knowledge-base.md) 的已挂载**知识空间**）；仅将上次选择的目录路径、忽略规则与视图偏好作为普通工具偏好保存并经 `main/preferences.ts` 校验。
3. **暂不向动作总线与工作台 Agent 暴露任意本机目录扫描**：
   - `dir-diff` 首版不声明 `actions.ts`，避免绕过**知识空间**显式授权边界（见 [ADR 0019](0019-conversational-agent-architecture.md) 与 [ADR 0021](0021-local-folder-multi-format-knowledge-base.md)）扩大外部工具或 Agent 读取任意本机文件系统的攻击面；后续确有协作需求时再单独设计路径授权与确认机制。

## 考虑过的替代方案

- **直接改造 `config-diff` 加入主进程控制器，合并为单一工具**：入口数量少一个，但会导致 `config-diff` 失去离线 `.cwbtool` 导出能力、破坏 ADR 0018 既有的五款纯前端效率工具导出契约及现有 E2E 回归，且难以逆转已发布工具 ID 的能力边界。
- **拆分为两个独立新工具（「目录对比」与「Git 文件提交树」）**：用户日常排查代码/部署目录时常同时使用这两项只读检查，拆成两张卡片增加工具目录噪声与重复路径选择；整合在同一工具双标签页内更紧凑。
- **在目录对比中支持单侧文件同步/覆盖写回**：大幅增加误覆盖本机代码的风险与撤销/权限复杂度，偏离工作台快速查找与只读分析的定位。
- **同步向工作台 Agent 暴露只读目录对比/Git 查询动作**：会引入「非知识空间任意本机路径」的新授权维度，当前阶段收益不足以抵消安全与审批复杂度。

## 后果

- 工具目录中同时存在「配置对比」（粘贴文本/JSON/`.env`，纯前端可离线导出）与「目录对比与 Git」（本机目录树对比与 Git 文件提交日期树，需桌面主进程），两者定位清晰互补；[CONTEXT.md](../../CONTEXT.md) 同步更新「内置工具」与「目录对比与 Git」术语。
- `tools/dir-diff/` 属于带控制器的内置工具，构建时不进入 `dist-electron/builtin-tool-packages/`；后续维护应遵守 `config-diff` 共享差异模块零 Node/Electron 依赖的约束，确保离线包构建持续通过。
- 本机偏好随完整加密备份迁移；跨设备恢复后，若记录的上次目录路径在目标设备不存在，界面应温和提示重新选择而非报错阻塞。
