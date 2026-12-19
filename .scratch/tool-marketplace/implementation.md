# 工具导入导出、Git 工具广场与统一动作总线实施记录

2026-12-19 · 对应[实施规格](spec.md)、[访谈记录](interview.md)和[九项工单](task-breakdown.md)。改动基于 `2650a5f3ecc659ced20afb88d9a9e85407b38328` 与当时的本地工作区，保留了原有台账导入复核等未提交修改。首次验收时工作台版本为 `0.1.38`，以下记录对应当时的本地构建。正式发布前已合入 `v0.1.41` 的更新，未将本地台账导入复核改动纳入发布范围。

## 从哪里开始试用

- 如需回退，首次用本版本打开旧资料前请先备份。工作台会自动升级到 SQLite v14，旧版本无法直接打开升级后的资料。
- 安装版已导出本地试用合集 `release/Clever-Workbench-Tools-1.0.0.cwbtools`。在另一空资料目录导入后，两个包均与仓库中的单包逐字节一致，JWT 解析和正则匹配可离线调用。该文件是本机构建产物，不随源码跟踪。
- 在“工具 → 我的工具 → 导入工具”选择[编解码与 JWT 解析](../../marketplace/packages/jwt-codec-1.0.0.cwbtool)或[正则调试器](../../marketplace/packages/regex-tester-1.0.0.cwbtool)，查看权限并确认。无需配置仓库即可离线运行。工具包分享不携带个人偏好、收藏和工具源凭据。
- 在“工具 → 工具广场”点击“刷新”。发布前已核实官方仓库 `https://github.com/iyanghong/clever-workbench` 的默认分支为 `master`，子目录为 `marketplace`。初期试用资料如已保存了 `main` 分支，可在“管理源”中改为 `master` 后刷新。
- 在 JWT 工具中可把 Payload 传给数据格式助手、比较两份配置，或预览后创建技术文档。正则结果可传给批量文本和表格转换工具。工具开发者可按[接入文档](../../docs/tools.md)中的最小样例和[维护说明](../../marketplace/README.md)制作新包。
- Agent 调用方已有独立授权入口，默认拒绝。此次未接入外部 Agent 服务或常驻事件订阅。可发现的动作、输入输出 Schema、权限及界面与无头调用约定见[工具开发文档](../../docs/tools.md)。

## 工单与验收依据

| 工单 | 实施内容 | 主要验证入口 |
| --- | --- | --- |
| [01](issues/01-external-tool-import-and-sandbox.md) | [工具包校验](../../electron/marketplace/package.ts)、[安装仓库](../../electron/marketplace/repository.ts)、[协议及沙箱](../../electron/marketplace/sandbox.ts)。SQLite v14、原子安装与升级、工具详情、断网页面、SDK v1，保护六个内置 ID。 | [包边界](../../tests/tool-packages.test.ts)、[安装与卸载](../../tests/tool-install.test.ts)、[Electron 沙箱](../../tests/e2e/marketplace.spec.ts) |
| [02](issues/02-favorites-uninstall-and-package-export.md) | [工具页](../../src/features/tools/ToolsPage.tsx)支持单包、合集与逐项预览。首页常用可排序和打开，卸载清理偏好与收藏。[五个内置前端工具](../../scripts/build-tool-packages.mjs)构建为离线副本。ZIP 归档依赖原生能力，保留内置。 | [混合合集](../../tests/e2e/marketplace.spec.ts)、[跨目录单包移交](../../tests/e2e/marketplace-backup.spec.ts)、[内置工具登记](../../tests/tool-registry.test.ts) |
| [03](issues/03-marketplace-repo-tooling-and-samples.md) | [构建与校验脚本](../../scripts/marketplace.mjs)复用安装校验器，支持独立仓库或子目录，生成[有序索引](../../marketplace/registry.json)与两款 1.0.0 样例。 | [脚本及索引契约](../../tests/tool-marketplace.test.ts)、[离线页面与 Worker](../../tests/e2e/marketplace.spec.ts) |
| [04](issues/04-git-marketplace-sources-and-install.md) | [源管理](../../electron/marketplace/sources.ts)、[HTTPS 直连](../../electron/marketplace/transport.ts)、[本机 Git](../../electron/marketplace/git.ts)、[凭据保护](../../electron/vault.ts)。多源测试、启停、筛选、缓存浏览与下载校验。 | [源协议](../../tests/tool-sources.test.ts)、[真实回环与本地 Git](../../tests/e2e/marketplace-sources.spec.ts) |
| [05](issues/05-action-bus-and-builtin-actions.md) | [动作注册表与仲裁](../../electron/marketplace/actions.ts)校验调用链、权限、参数、结果和资料代次。五个内置工具各提供计算与打开动作。带参导航复用保存协调。 | [动作契约](../../tests/tool-actions.test.ts)、[跨工具操作](../../tests/e2e/marketplace-actions.spec.ts) |
| [06](issues/06-external-headless-sandbox-and-host-actions.md) | [隔离无头执行器](../../electron/marketplace/runner.ts)按次创建隐藏窗口，超时销毁。[主体动作](../../electron/marketplace/host-actions.ts)开放搜索、任务、文档、系统与导航。外部调用创建任务或文档逐次展示调用链与内容，拒绝时不落库。 | [主体字段与授权](../../tests/tool-host-actions.test.ts)、[实际沙箱、拒绝与写入](../../tests/e2e/marketplace-actions.spec.ts) |
| [07](issues/07-sample-tools-interop-and-builtin-export-actions.md) | 样例支持带参跳转、互调和确认建档。五个内置导出包均包含与内置声明一致的 `dist/actions.js` 与动作清单。 | [本地 Git 安装后删除仓库，再调用样例、验证五个离线副本及文档样例](../../tests/e2e/marketplace-integration.spec.ts) |
| [08](issues/08-encrypted-backup-restore-and-migration.md) | [备份与恢复](../../electron/backup.ts)携带已引用的规范包、偏好、收藏、源和受保护的 Token。[预检与重建](../../electron/marketplace/backup-tools.ts)在切换 `CURRENT` 之前完成，切换后撤销旧会话。 | [历史备份与损坏数据](../../tests/tool-backup.test.ts)、[换机与并发恢复](../../tests/e2e/marketplace-backup.spec.ts) |
| [09](issues/09-docs-adr-and-final-acceptance.md) | 同步 [ADR 0018](../../docs/adr/0018-sandboxed-external-tools-and-git-marketplace.md)、[领域术语](../../CONTEXT.md)、[使用手册](../../docs/usage.md)、[工具接入](../../docs/tools.md)和[项目规范](../../AGENTS.md)。 | [窗口、外观和键盘](../../tests/e2e/marketplace-appearance.spec.ts)、[AppKit 点击测试](../../tests/native/window-click.m)与下方打包验证 |

## 关键边界实测

- **格式与落盘**。单包上限 20 MiB，解压后 50 MiB，最多 500 个条目。合集最多 50 项、200 MiB。校验路径、重复项、链接、CRC、声明与 SHA-256。导入失败保留原安装，混合合集跳过内置 ID。工作台 UI 和隐藏执行器只在受控协议中读取本代次已校验的静态资源。
- **断网与能力**。隔离页面无 `window.desktop`。真实 Electron 夹具尝试发出请求、加载跨源资源与导航，回环监听器未收到工具请求。受控桥接校验文本剪贴板 5 MiB、用户选择的单文件 10 MiB、偏好单项 128 KiB 与单工具 2 MiB。受保护的秘密剪贴板内容不交给工具。无头动作只获得工具元信息、本工具偏好和受控嵌套调用。
- **调用链**。动作数据上限 2 MiB，最大深度 4 层。验证循环、越权转调、输入输出不合法及卸载和切换代次后的拒绝。10 秒超时能终止死循环无头动作，主窗口仍能响应。验证任务、搜索与系统摘要不包含专用凭据字段。普通文档与用户主动输入的文本仍可能包含用户自行粘贴的敏感内容。
- **跨平台重复打包**。Mac Node 25 与 Linux Node 24 对相同内容使用了不同的 Deflate 输出。维护脚本现会先核验已有本地发布包和索引，再逐文件比较完整输入。已验证在两个环境之间双向重建，保留原始包字节、摘要和索引。修改单个资源会更新包，原包损坏会从源码重建。删除旧包从零构建时，压缩字节仍可能随运行时不同而变化。
- **源与更新**。实际使用本机 HTTP 回环服务、跨端口重定向、带测试 Token 的私有源和临时 bare Git 仓库。覆盖缓存、缺 Git、包与索引不一致、升级保留偏好、跨源跳转移除授权。HTTPS 托管站点的路径及授权另有模拟响应测试。Git 走非交互浅克隆，只读取目标 blob，完成后清除临时目录。
- **凭据与恢复**。仅保存工具源凭据时，启用、修改和停用主密码均可复用 Token，跨源挪动密文被拒绝。系统保护与主密码模式均完成创建独立密码备份、全新目录恢复、离线运行、收藏与偏好还原、私有源重用。测试包含损坏或缺包、v15 资料、备份切换前篡改、旧请求与并发操作拒绝。
- **跨版本验证**。使用[基线版本生成的真实 v13 加密备份](../../tests/fixtures/marketplace/README.md)执行恢复。另在临时目录由基线 Store 建库并收藏 ZIP，当前 Store 打开后为 v14，资料代次和收藏保持不变，外部工具 0 项、官方源 1 项。再由旧版 Store 打开，明确提示“此数据由更新版本创建，请使用兼容的应用版本打开。”拒绝前后 249,856 字节的 SQLite 文件逐字节一致。

## 生产构建与安装包

在 macOS 27.2.1 arm64 上使用 Node 25.8.1、npm 11.11.0 和 Electron 44.9.0。早期安装版验收从只读挂载的 DMG 将应用复制到临时 Applications 目录，卸载磁盘映像后运行测试。该版本 DMG 的 SHA-256 为 `c8defffec5e8b45ec7f9f56b5b2d31d0b8f0cad0d36b3d855a1cd78d3f312630`。

按照用户要求停用本机前台回归后，在隔离桌面中修正了弹窗点击穿透。最终执行 `npm run dist:mac -- --publish never`，通过 `hdiutil verify` 验证 DMG，用 `ditto` 解压 ZIP 并通过 `codesign --verify --deep --strict` 验证应用。标识为 `com.cleverworkbench.desktop`，架构为 arm64，本地 ad hoc 签名，未做 Developer ID 签名或 Apple 公证。

对比两版 `app.asar`，主进程、preload 和五个内置工具包逐字节一致。归一化资源文件名中的构建哈希后，渲染层 HTML、JS、CSS 仅工具页样式新增一条 75 字节规则。已从最终归档读回该规则。ZIP worker 新增 X11 剪贴板读取方式，保留 macOS 的 `pbpaste` 和 Windows 的 PowerShell 命令，归档格式未改。最终包没有在本机重新启动，最后的交互与 X11 适配在 Linux 虚拟桌面中的实际 Electron 验证。

基线为功能修改前同工作区、同版本、同架构的单独打包。下表为整套改动带来的压缩产物净变化，包含工具副本、脚本、主进程和页面。

| 产物 | 基线字节 | 当前字节 | 增量 |
| --- | ---: | ---: | ---: |
| `Clever-Workbench-0.1.38-arm64.dmg` | 133,597,843 | 135,172,538 | 1,574,695 字节，约 1.50 MiB，1.18% |
| `Clever-Workbench-0.1.38-arm64.zip` | 132,951,723 | 134,556,212 | 1,604,489 字节，约 1.53 MiB，1.21% |

从安装版 `app.asar` 读取 `dist-electron/builtin-tool-packages`，五个包共 1,249,159 字节，约 1.19 MiB。`config-diff` 为 312,805 字节，`data-format` 为 239,825，`table-data` 为 242,950，`text-transform` 为 240,277，`time-cron` 为 213,302。五包和 SDK、无头执行页、preload、动作 worker 均与开发构建逐字节相同。格式整理后重新编译的主进程也与安装版字节相同。

安装版测试将工作目录改至源码树外，检查 `app.isPackaged` 和 `app.asar`，分别导出五包，核对合集与单包字节及清单中的动作。原始 ID 的单包导入被拒绝，合集自动跳过内置项。为验证离线副本确实可运行，测试另在临时目录更换 ID 重打包，分别打开界面和执行无头动作。正式产物未改 ID。

| 本次本地产物 | SHA-256 |
| --- | --- |
| macOS arm64 DMG | `076430f50082677dcd5643f168561c61cb5ef8f9552ffd242caf7c7c25d08d79` |
| macOS arm64 ZIP | `fea5ce9987a288a0d45ae6db8492d821e425b27c0ed929dffdaed59aaf6f7150` |
| 本地双工具合集，14,336 字节 | `2c0357ed2ceebb671d098bdfdfd5d0fd22180a097629a634d3a9ac26cde4dc65` |
| `jwt-codec-1.0.0.cwbtool`，6,787 字节 | `511a79e6c06c68733e6aa6d83123d4d087502d46174d4d78ddd8852b08183944` |
| `regex-tester-1.0.0.cwbtool`，6,829 字节 | `af79b95e5539fe008d9a938323798059ccca4af7a4d087cac11105478f0a974c` |

## 验证记录

所有资料测试都使用临时目录，Electron 运行设置 `CLEVER_WORKBENCH_DATA_DIR`，在 macOS 上启用 `CWB_TEST_MOCK_KEYCHAIN=1`。模拟的是钥匙串存储，资料代次、凭据与备份读写执行工作台实现。文件对话框由测试选择临时文件。原生关闭测试启用 `CWB_TEST_NATIVE_MOUSE=1`，临时编译 AppKit 测试模块，向聚焦的真实窗口发送原生鼠标移动、按下和抬起事件。当时测试会反复启动真实应用，原生用例还会强制激活窗口，影响使用电脑。用户提出后已结束本机回归并移除强制前置和抢焦点调用。

| 检查 | 结果 |
| --- | --- |
| `npm run tools:generate`、`npm run marketplace:build`、`npm run marketplace:check` | 通过。两个包的大小、哈希、版本、权限和动作摘要与索引一致。另在临时独立目录打包并试装文档中的示例。更新维护脚本后在虚拟桌面复验该样例，界面和无头调用均通过。 |
| `npm run typecheck`、`npm run build`、`npm run dist:mac` | 通过。macOS 和 Windows 未引入新的运行时依赖。 |
| `git diff --check`、新增及改动的 TypeScript、构建脚本与样例文件定向 Prettier 检查 | 通过。保留既有大段样式的排版。 |
| 默认 `npm run test:e2e`，Docker Linux 虚拟桌面 | 最终串行执行 184 项，176 项通过，8 项按条件跳过，0 项失败，用时 11.2 分钟。广场 24 项中 23 项通过，只跳过 AppKit 原生鼠标。其余跳过项为 3 项真实 Ollama、3 项 macOS 安装更新及 1 项 Mac 系统解锁。 |
| macOS 开发态，切换测试方案前 | 184 项中 178 项通过，6 项条件跳过，0 项失败，耗时 13.2 分钟。跳过的是 3 项需要真实 Ollama 的台账导入与 3 项安装版专用更新测试。新增 6 个文件的 24 项全部通过。 |
| `npm test -- --maxWorkers=3` | 53 个文件，344 项全部通过，耗时 42.04 秒。提供本次 macOS 更新 ZIP、原 Python ZIP 工具与解释器，并启用 `ZIP_TOOL_LARGE=1`，覆盖双向互通和 151 MB 大文件。 |
| macOS arm64 安装版，切换测试方案前 | 16 个文件、50 项全部通过，耗时 3.8 分钟。包括全部 24 项广场测试和 `home`、`backup`、`automatic-backup`、`dialog-polish`、`productivity-tools`、`tools`、`unified-appearance`、`vault`、`vault-rotation`、`mac-unlock`。 |
| 补充边界 | 真实沙箱可读恰好 10 MiB 的文件。超出 1 字节的读取和保存均被拒绝，原输出不变。超过 5 MiB 的多字节剪贴板文本被拒绝。手选本机资料库内文件无法读写，错误未回传完整路径。安装版单独重跑该文件的 5 项用例全部通过。 |

### 默认隔离桌面

- [测试入口](../../scripts/e2e/run.mjs)默认使用本地 Docker 的 Xvfb 虚拟桌面，单工作进程，限制为 2 个 CPU、2,304 MiB 内存。构建镜像只传入依赖清单。源码和选定的测试数据以副本放入临时容器，跳过隐藏文件和符号链接。容器运行时关闭外部网络，测试只能访问自己的回环服务。运行结束后复制结果并清理本次容器，依赖镜像可复用。
- 实际检查运行环境，容器为 Linux 非 root 用户，网络为 `none`，挂载数为 0。Xvfb、Electron、D-Bus 和临时 GNOME 钥匙串在容器内运行，宿主机没有本次测试的 Electron 进程。剪贴板和键盘、鼠标事件留在虚拟桌面。测试不接触宿主显示服务、钥匙串、用户资料或 Git 配置。`npm run test:e2e -- --list` 在本机仅列出 53 个文件、184 项用例，不启动桌面。
- [保护测试](../../tests/desktop-isolation.test.ts)覆盖 Docker 缺失、远程上下文、残留安装路径、原生鼠标开关和绕过默认命令的直接启动。隔离失败直接退出。CI 的安装版作业显式使用前台入口。本机实机验收须先得到使用桌面的明确授权，见[测试说明](../../README.md#开发与验证)。
- 初次构建遇到 Debian 镜像临时返回 502，使用下载缓存和重试后完成。无本机 Git 配置时，测试仓库缺少提交作者，现仅为临时夹具配置测试身份。首次隔离运行广场套件，20 项通过、1 项跳过、3 项系统加密失败。Playwright 强制的 `basic` 存储在 Linux 不能提供 Electron 系统加密。现仅在容器的[测试入口](../../scripts/e2e/virtual-main.cjs)指定临时 Secret Service。首轮全量试跑发现既有用例硬编码 macOS 钥匙串开关，主动中止并仅对 macOS 启用该开关，另补入导出测试需要的图标。
- 隔离环境首次跑完全量的 184 项中有 173 项通过、8 项条件跳过、3 项失败。Linux 不提供部分面向 macOS / Windows 的指引，原有台账指引用例在目录尚未出现时就按 Esc。现在先等待目录打开，再检查缺项和关闭结果。两项 ZIP 用例依赖目标平台的剪贴板读取器，现用虚拟桌面的 `xclip` 流式读取，继续验证 10 个分片、去重、替换、还原、错误密码和退出保护。以上 3 项定向复验均通过。Linux 指引降级用例验证缺省行为，具体平台的指引正文和系统剪贴板仍以对应实机为准。
- 曾复现通过 JWT 工具保存文档时，点击确认后弹窗仍停留、未创建文档。隔离诊断发现事件被下层工具 iframe 收到。现有[工作台弹窗打开时禁用下层工具指针事件](../../src/features/tools/tools.css)，关闭后恢复。加入[完整交互回归](../../tests/e2e/marketplace-integration.spec.ts)，修复前断言失败，修复后连续 10 次通过，每次均检查确认窗关闭、只创建一篇文档及工具显示已保存。

### 界面证据

以下均为安装版在隔离资料目录下的实际截图。验证了浅色、深色、跟随系统、高对比度、减少透明度、减少动态效果、长内容滚动、键盘切换选项卡、Esc、焦点返回，以及管理源和导入确认弹窗的 AppKit 原生鼠标关闭。窄窗口为 820 × 600，正常窗口为 1380 × 880。

[我的工具](evidence/wide.png) · [窄窗口工具广场](evidence/market-narrow.png) · [安装权限与动作](evidence/install.png) · [深色高对比度沙箱](evidence/tool-narrow.png) · [跨工具建档确认](evidence/create-document.png)

### 调试过程与未验证范围

- 首次开发态全量运行有 167 项通过、9 项失败、6 项跳过，另有 2 次测试进程清理错误。窄窗断点切换时输入框尺寸过渡造成 3 像素溢出，已在[对应样式](../../src/shared/antd-workbench.css)限制过渡属性并保留原断言。另两项涉及台账菜单及运维指引，日志显示目标窗口关闭。余下六项超时发生在系统多次休眠期间。后续串行执行，使用 `caffeinate -i` 仅在测试进程存活时阻止空闲休眠，完整复跑通过。未修改系统电源设置。
- 测试发现高对比度模式下样例主按钮的文字对比不足。修正[共享样式](../../marketplace/shared/tool.css)并重新生成两个包与索引，安装版测得深色高对比度主按钮约 10.35∶1，新增断言要求至少 7∶1。
- 额外的合集交接脚本首次因继承 `ELECTRON_RUN_AS_NODE` 无法启动图形应用。清除该子进程环境变量后，成功从打包应用导出并在另一空目录导入。补充边界断言时的测试窗口类型问题也已修正并通过类型检查。
- 构建仍有 Vite 压缩后分块超过 500 kB 的提醒和 Swift 链接器关于 `libswiftCompatibilityPacks.a` 缺少 x86_64 切片的警告。arm64 构建、签名验证和上述实机测试通过。`npm run guidance:check` 返回成功并报告 95 项非阻断指引警告，包括 85 条未复核步骤、2 项缺少复核和 8 项复核缺口。未改写历史版本的复核结论。
- 本轮未实测 Windows 或 Intel Mac 安装版、真实钥匙串或生物识别授权、真实公网私有 GitHub / GitLab / Gitea、实际 SSH 内网仓或企业凭据助手。未做系统级安装、自动更新替换、正式签名、公证或线上发布。远端源是否可用取决于实际发布的仓库内容及分支。
