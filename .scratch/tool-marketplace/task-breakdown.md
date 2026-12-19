# 工具导入导出、Git 工具广场与统一动作总线：任务拆分

根据[实施规格](spec.md)与[访谈记录](interview.md)拆分的 9 项工单均已实施，当前状态为 `ready-for-human`。可在[实施与验证记录](implementation.md)中查看各工单对应的代码、实际测试、安装包与尚未验证的环境。

## 拆分原则

- **垂直切片交付**：每项任务交付一条可演示、可验证的完整端到端行为（含数据模型/协议、主进程边界、渲染界面或 CLI 脚本及对应测试），不按“纯建表 / 纯主进程 / 纯前端 / 统一补测试”横向切分。
- **最小贯通优先（Tracer Bullet）**：任务 01 率先打通 `.cwbtool` 本地导入、SQLite v14 落盘、`workbench-tool://` 严格断网沙箱与 `window.cwbTool` SDK v1，固定公共契约，再沿依赖展开导出、广场、动作总线、无头执行和备份恢复。
- **仅列直接前置依赖**：`Blocked by:` 只列直接前置任务，不重复展开传递依赖。任务 01 完成后，02、03、05 可并行推进；02、04、06 完成后，07、08 可并行推进。
- **守住安全与既有基线**：不碰真实用户资料目录，测试统一使用临时 `CLEVER_WORKBENCH_DATA_DIR`；保留工作区已有未提交改动；明文凭据按 ADR 0004 永不进入普通动作总线、快照或日志。

## 依赖关系图

```text
01 本地导入外部工具包与断网沙箱运行
 ├──▶ 02 首页收藏联动、彻底卸载与单包/合集包导出导入
 ├──▶ 03 工具广场仓库协议、维护脚手架与官方样例工具
 │     └──▶ 04 工具广场视图、多 Git 源管理与混合拉取安装升级
 └──▶ 05 主进程统一动作总线、内置工具动作与带参界面打开
       └──▶ 06 外部工具无头沙箱执行、主体分域动作与写操作确认
             ├──▶ 07 样例工具跨工具/主体互调联动与内置导出包动作对齐（并依赖 02、04）
             └──▶ 08 完整加密备份、跨代次恢复与 v13 迁移兼容（并依赖 02、04）
                   └──▶ 09 架构决策、领域文档同步与安装版全链路验收（并依赖 07）
```

## 编号任务清单

1. **[01: 本地导入外部工具包与断网沙箱运行](issues/01-external-tool-import-and-sandbox.md)**
   - **前置**：无，可首先开始
   - **交付**：侧栏更名“工具”，支持本地导入单个 `.cwbtool` 并经确认弹窗立即安装，在 `workbench-tool://` 严格断网沙箱与 `window.cwbTool` SDK v1 中运行；同步建立 SQLite v14 表结构与代次隔离目录。
   - **覆盖用户故事**：1（部分）、4（单包）、5、14、15、22（部分）。

2. **[02: 首页收藏联动、彻底卸载与单包/合集包导出导入](issues/02-favorites-uninstall-and-package-export.md)**
   - **前置**：[01](issues/01-external-tool-import-and-sandbox.md)
   - **交付**：外部工具接入首页常用与彻底卸载（含先导出备份入口）；支持导出已安装外部工具与 5 个内置纯前端工具为 `.cwbtool`，以及多选批量导出/导入 `.cwbtools` 合集包（内置项自动跳过）。
   - **覆盖用户故事**：2、3、4（合集包）、6、7。

3. **[03: 工具广场仓库协议、维护脚手架与官方样例工具](issues/03-marketplace-repo-tooling-and-samples.md)**
   - **前置**：[01](issues/01-external-tool-import-and-sandbox.md)
   - **交付**：建立仓库内 `marketplace/` 官方目录、`marketplace:build` / `marketplace:check` 打包与索引生成脚本，并交付 2 个可运行的纯前端样例工具（`jwt-codec`、`regex-tester`，含 `dist/actions.js` 与 `registry.json`）。
   - **覆盖用户故事**：13、15。

4. **[04: 工具广场视图、多 Git 源管理与混合拉取安装升级](issues/04-git-marketplace-sources-and-install.md)**
   - **前置**：[03](issues/03-marketplace-repo-tooling-and-samples.md)
   - **交付**：工具页新增“我的工具 / 工具广场”切换与“管理源”弹窗，预置官方源并支持多自定义源；实现 HTTPS 直连（含加密 Token / 凭据助手、重定向剥离授权）与本机 `git` CLI 混合拉取、离线缓存浏览及一键安装与原地升级。
   - **覆盖用户故事**：1、8、9、10、11、12、22（部分）。

5. **[05: 主进程统一动作总线、内置工具动作与带参界面打开](issues/05-action-bus-and-builtin-actions.md)**
   - **前置**：[01](issues/01-external-tool-import-and-sandbox.md)
   - **交付**：实现主进程 `ActionRegistry` / `ActionBroker`（JSON Schema 契约面向 Agents/MCP、深度/环路/防借壳提权框架）；注册 5 个内置效率工具的无头计算与带参 `open` 动作，并向 SDK v1 开放 `actions.list/invoke` 与 `launch`。
   - **覆盖用户故事**：16、19（部分）。

6. **[06: 外部工具无头沙箱执行、主体分域动作与写操作确认](issues/06-external-headless-sandbox-and-host-actions.md)**
   - **前置**：[05](issues/05-action-bus-and-builtin-actions.md)
   - **交付**：实现主进程隐藏 Chromium 沙箱无头执行器（断网运行 `dist/actions.js`、10 秒超时强杀、无 Node `vm`）；注册主体首批非秘密读/导航动作（严守 ADR 0004 凭据红线）与需弹窗确认的写动作（创建任务、创建文档，展示完整调用链）。
   - **覆盖用户故事**：17、18、19。

7. **[07: 样例工具跨工具/主体互调联动与内置导出包动作对齐](issues/07-sample-tools-interop-and-builtin-export-actions.md)**
   - **前置**：[02](issues/02-favorites-uninstall-and-package-export.md)、[04](issues/04-git-marketplace-sources-and-install.md)、[06](issues/06-external-headless-sandbox-and-host-actions.md)
   - **交付**：在 `jwt-codec` 与 `regex-tester` 中落地真实的跨工具带参跳转与主体文档创建联动并重建 `marketplace/` 索引；补齐 5 个内置纯前端导出包的 `actions.js` 与动作清单对齐，完成广场安装到互调的端到端验证。
   - **覆盖用户故事**：13、16、17、19。

8. **[08: 完整加密备份、跨代次恢复与 v13 迁移兼容](issues/08-encrypted-backup-restore-and-migration.md)**
   - **前置**：[02](issues/02-favorites-uninstall-and-package-export.md)、[04](issues/04-git-marketplace-sources-and-install.md)、[06](issues/06-external-headless-sandbox-and-host-actions.md)
   - **交付**：将 `tool-packages/*.cwbtool`、已安装工具偏好、广场源配置与加密 `tool_source_secrets` 纳入完整加密备份与跨代次原子恢复；验证带主密码与无主密码迁移、离线立即可用及历史 v13 备份平滑升级至 v14。
   - **覆盖用户故事**：20、21。

9. **[09: 架构决策、领域文档同步与安装版全链路验收](issues/09-docs-adr-and-final-acceptance.md)**
   - **前置**：[07](issues/07-sample-tools-interop-and-builtin-export-actions.md)、[08](issues/08-encrypted-backup-restore-and-migration.md)
   - **交付**：落盘 ADR 0018 并同步更新 `CONTEXT.md`、`docs/tools.md`、`docs/usage.md`、`AGENTS.md`；在开发态与 macOS 打包安装版（`CWB_TEST_EXECUTABLE`）完成外观、窄窗口、弹窗原生关闭、包体积评估及全量既有功能零回归验收，产出实测记录。
   - **覆盖用户故事**：21、22 及 1–22 组合验收。

## 用户故事覆盖核对

| 用户故事 | 承接任务 |
| --- | --- |
| 1（侧栏更名与视图切换） | 01、04 |
| 2、3（单包与合集包导出导入） | 02 |
| 4（内置 ID 保护与混合合集跳过） | 01、02 |
| 5（安装/导入确认弹窗与免重启生效） | 01、04 |
| 6、7（首页收藏与彻底卸载） | 02 |
| 8–12（官方源、多源、混合 Git 拉取、离线缓存、升级） | 04 |
| 13（广场脚手架与官方样例） | 03、07 |
| 14、15（断网沙箱与 SDK v1 主题/能力） | 01、03 |
| 16（跨工具互调与带参打开） | 05、07 |
| 17、18（主体分域动作、写确认、防提权与凭据红线） | 06、07 |
| 19（统一 JSON Schema 总线与无头执行面向 Agents） | 05、06、07 |
| 20（完整加密备份与跨设备离线恢复） | 08 |
| 21（历史 v13 备份兼容与既有功能零回归） | 08、09 |
| 22（外观、窄窗口、键盘与弹窗原生规范） | 01、04、09 |
