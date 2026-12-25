# Clever Workbench

面向技术负责人的本地个人工作台：查生产账号、记录排障方案、随手记任务并完成。支持长期系统台账和阶段项目管理，工作台资料保存在本机。换机请携带加密备份及单独同步或备份的知识空间文件夹。

目标平台为 Apple Silicon macOS 和 Windows 11 x64。应用使用 Electron、React 和 SQLite；实际打包与平台验收记录见[交付验证](.scratch/desktop-workbench/release-verification.md)。

日常入口包括工作台、台账、任务、知识库、工具和工作回顾。台账可记录 Jenkins、GitLab 等多地址访问入口及多账号，服务器可填写 IP、用途、操作系统、CPU、内存和硬盘；入口与服务器支持系统通用或指定环境。系统可以跨项目迭代，保留历史关联；服务仓库只录一次，各环境独立维护部署、资源和多角色账号。任务与文档共用 Markdown 编辑器，支持即时排版、源码、表格和本地图片。回顾图展示任务开始至完成的日历跨度，未完成任务延伸到当前时间。

## 使用

安装后先从工作台记录任务，或在台账里新增系统。名称即可创建，大部分信息可随后补充。`⌘/Ctrl K` 搜索工作台，`⌘/Ctrl N` 快速新建；从系统、环境或资源进入新建时，会自动带入当前背景。

快速新建在同一弹窗中分为“工作记录”和“台账资料”：前者提供新任务、新文档，后者提供新系统、新访问入口、新账号、新服务器、新资源、新环境和新服务。直接选择所需类型即可继续录入。

编辑内容自动保存在本机，切换页面和退出时会等待未完成的保存及图片导入。任务完成时间默认为当前时间，可在详情中修正开始和完成时间。项目归档不阻止任务查看、完成或重开，归档后系统台账仍可维护。

[知识库](docs/usage.md#知识库)可直接使用本地文件夹。按目录、标签和系统归属管理 Markdown、TXT、代码、PDF、Office 和图片。新空间默认只在本机建立关键词索引。如需让工作台 Agent 读取或调用增强解析服务，可分别授权到指定目录。已落盘原件和相对路径图片不进入 `.cwb`，换机后按提示重新绑定目录。

任务以系统为唯一可选归属。任务支持创建年月或预计完成时间分组、自定义临期提示、多颜色标签及组合筛选。从“台账 → 当前系统更多 → 导出资料”可选择 Markdown、Word、PDF，并勾选是否包含文档、任务；任务按开始日期筛选，默认全部，正文合入台账总览。包含文档时可打包系统所属及直接引用的原文件和图片，跳过的文件列入清单。取消文档时可保存单个总览文件。可按需解锁并导出密码。

[安装与资料保护说明](docs/usage.md)介绍可选主密码、独立备份密码、自动备份、换机恢复和异常处理。

在台账中用[智能导入](docs/usage.md#智能导入与台账校对)整理多份本机文件、知识文档或粘贴文本，支持 Excel、CSV、Word、PDF、PPTX、Markdown、配置文件和图片等。可在右侧让工作台 Agent 合并候选、调整环境或补录遗漏，核对后再确认保存。规则表格也可用“批量录入”离线录入。

智能导入复用工作台 Agent 的模型服务。使用云端服务前需确认本次发送的资料和已有非凭据台账摘要。图片和扫描件无法在上传前自动遮住凭据，发往云端还需二次确认。导入草稿和纠偏对话仅保留在内存中。

“工具”内置 ZIP 文本归档，支持完整文件归档、按 Git 提交筛选文件归档、分片目录还原及剪贴板分片还原，与原独立工具双向互通。点击工具入口的星标可加入首页常用入口。处理期间可切换页面，完成前会阻止退出；归档密码不保存，已有输出目录不会覆盖。

在“工具 → 我的工具”可导入和导出单个工具或合集。进入“工具广场”可管理 Git 源、手动刷新、查看权限并安装。外部工具离线运行。可直接导入仓库中的[两款示例工具](marketplace/README.md)，也可以参照[工具接入说明](docs/tools.md)创建包和动作。

## 开发与验证

使用 Node.js 24.15 或更高版本，建议使用 Node.js 24 LTS。

```sh
npm ci
npm run setup:electron
npm run dev
```

```sh
npm run typecheck
npm test
npm run build
npm run test:e2e
npm run dist:mac -- --publish never
npm run dist:win -- --publish never
```

**日常测试不占用本机桌面。** `npm test` 运行单元测试。`npm run test:e2e` 需要已启动的本地 Docker（Linux 容器）。首次构建会下载依赖，此后复用镜像缓存。测试在临时容器里构建应用，使用 Xvfb 虚拟桌面、独立剪贴板和临时钥匙串。运行阶段仅可访问容器内回环服务。运行结束后删除本次容器，测试结果保存在 `test-results/isolated-*/`。隔离环境不可用时直接报错，不会启动本机应用。

- 只列出用例可运行 `npm run test:e2e -- --list`，无需 Docker。
- 只测工具广场可运行 `npm run test:e2e -- tests/e2e/marketplace*.spec.ts`。
- **前台实机测试会打开窗口并使用当前桌面。** 仅在专用测试机或用户明确允许时运行 `npm run test:e2e:desktop`。测试安装版时另设 `CWB_TEST_EXECUTABLE` 指向安装副本。临时资料目录只隔离资料，无法隔离系统输入和剪贴板。

Mac 打包目标为 arm64，Windows 为 x64。打包输出在 `release/`。macOS 使用 ad-hoc 签名，没有 Developer ID 或公证。macOS 安装版从固定 GitHub 仓库检查正式 Release，开发模式禁用在线更新。维护者发布流程见[Release 说明](docs/releases.md)。

维护者可在 macOS 双击根目录 `发布新版本.command`：预览远端主分支相对最新正式版的提交，确认后由 GitHub Actions 测试、打包并发布 macOS 新版本。支持 `./发布新版本.command --dry-run` 只读预览；本地未提交和未推送内容不纳入发布。

运行时可用 `CLEVER_WORKBENCH_DATA_DIR` 指定隔离的资料位置。该目录下的 `data/` 包含数据库分代、附件、测试用知识空间和默认备份目录。实际日常迁移请按[换机步骤](docs/usage.md#完整备份与换机)分别迁移工作台与文件夹，不直接拼接数据库文件。

## 添加内置模块

在 `src/features/` 实现页面，在 `src/app/modules.tsx` 登记入口、搜索类型和快捷新建操作。页面通过 `ModuleProps` 发布创建背景，并登记离开页面前的保存函数。加载并确定当前对象后调用 `setContext`；没有对象时传入 `{}`。这一步同时启用全局新建，避免在页面尚未就绪时使用错误背景。共用主题、弹层、Markdown 编辑器、附件、账号秘密和备份由现有模块提供。

普通数据读写经过类型化的 `window.desktop` 接口，秘密操作由主进程单独授权。增加持久化模型时，同步更新数据库版本、迁移、备份结构与恢复校验，并补充公开行为测试。更详细的术语和约定见 [CONTEXT.md](CONTEXT.md) 与 [AGENTS.md](AGENTS.md)。

向工具目录增加功能时，沿用[内置工具接入说明](docs/tools.md)中的登记、后台运行与测试方式。

- [正式规格](.scratch/desktop-workbench/spec.md)
- [23 项开发任务](.scratch/desktop-workbench/ticket-plan.md)与[实现进度](.scratch/desktop-workbench/implementation-state.md)
- [技术方案](.scratch/desktop-workbench/technical-plan.md)与[凭据保护实现](.scratch/desktop-workbench/vault-design.md)
