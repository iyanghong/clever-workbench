# 工具导入导出、Git 工具广场与统一动作总线

Status: ready-for-human

日期：2026-12-19。类型：功能实施规格。需求来源：已完成的 Q1–Q12、Q14–Q17 四轮设计访谈（记录见 [interview.md](interview.md)），用户于 Q18 调用 `$to-spec` 生成正式实施规格。下文保留设计时的需求与基线。九项工单已实施，交付内容、测试结果与未验证项见[实施与验证记录](implementation.md)。

## Problem Statement

本次改动前，Clever Workbench 只支持在源码中新增内置工具并随应用构建发布（见 [docs/tools.md](../../docs/tools.md)）。这带来三个实际限制：

1. **工具无法离线流转与独立安装**：用户无法将已有纯前端工具导出为离线包分享给另一台机器或团队成员，也无法在不升级整套桌面应用的情况下安装新的轻量效率工具。
2. **缺少可维护的工具分发渠道**：团队或个人希望通过标准化的 Git 仓库（既可作为当前仓库的 `marketplace/` 子目录维护，也可自建公开/私有/内网独立 Git 仓库）集中托管多个工具，在工作台内浏览、安装与更新，同时兼容无 Git 环境的 HTTPS 拉取与需要 SSH/内网认证的本机 `git` 拉取。
3. **工具与主体彼此孤立，缺少面向 Agents 的统一调用契约**：现有工具彼此无法互调，也无法受控地读取或写入工作台主体资料；后续接入本地或外部 Agents 时，需要工作台主体和每个工具都以统一、可发现、可鉴权的动作契约暴露能力，且必须严格守住 [ADR 0004](../../docs/adr/0004-encrypt-secrets-on-demand.md) 规定的凭据隔离红线。

## Solution

建立**双轨工具架构 + Git 工具广场 + 主进程统一动作总线（Action Registry & Broker）**：

- **内置工具与外部工具并存**：保留现有 6 个内置工具不可卸载；构建期为 5 个内置纯前端工具同步产出标准 `.cwbtool` 离线包以支持导出；新增运行时隔离运行的纯前端外部工具体系，支持单包 `.cwbtool` 与合集包 `.cwbtools` 的离线导入导出，以及安装、升级与卸载。
- **标准化 Git 工具广场与混合拉取**：定义仓库根目录（或子目录）的 `registry.json` 索引与相对路径/HTTPS 外链分发规范，在当前仓库新建 `marketplace/` 目录、维护脚本与 2 个实用样例工具（`jwt-codec`、`regex-tester`）；默认内置官方源并支持多自定义 Git 源；支持免装 Git 的 HTTPS 直连（含可选 Token 与本机凭据助手）和本机 `git` CLI（SSH/内网仓）混合拉取，离线可浏览本地缓存索引。
- **严格断网沙箱与 `window.cwbTool` SDK v1**：外部工具通过受控自定义协议 `workbench-tool://` 与 `<iframe sandbox="allow-scripts allow-forms">` 在严格断网 CSP（`connect-src 'none'`）中运行，通过 `window.cwbTool` 桥接获得主题与语义 CSS 变量同步、受权限控制的剪贴板、系统对话框单文件读写、隔离键值存储以及动作总线调用能力。
- **面向 Agents 的统一动作总线**：主进程集中注册工作台主体（`host.*`）、内置工具与外部工具（`tool.<id>.*`）的 JSON Schema 动作契约，同时支持无头计算调用（`headless`，外部工具运行在独立隐藏 Chromium 沙箱容器的 `dist/actions.js`，内置 5 工具复用 `logic.ts`）与带参界面打开（`ui`）。主进程统一执行权限校验、最大深度/超时限制、全调用链防借壳提权、主体写操作弹窗确认，并严格禁止明文凭据进入总线。
- **完整加密备份与代次一致性**：升级 SQLite 至 v14，将已安装外部工具规范包、工具偏好与工具源纳入完整加密备份与资料代次原子切换；私有源 Token 复用 `Vault` 加密与独立备份密码迁移机制；首页收藏与卸载联动清理。

## User Stories

### 工具浏览、离线导入与导出

1. 作为工作台使用者，我希望侧栏入口统一命名为“工具”，并在页面顶部自由切换“我的工具”与“工具广场”，以便在一处管理内置与已安装工具。
2. 作为离线使用者，我希望将某个纯前端工具（包括内置的 5 个效率工具和已安装外部工具）导出为单个 `.cwbtool` 文件，以便通过 U 盘或内网传输给其他机器直接安装。
3. 作为离线使用者，我希望通过批量导出多选工具打包成一个 `.cwbtools` 合集包，并在目标机器一次预览并批量导入，以便快速同步常用工具集。
4. 作为工作台使用者，我希望导入与内置工具同 ID 的单包时收到明确提示而不覆盖内置工具，且导入混合合集包时自动跳过已内置项并继续安装其余合法外部工具，以便避免导入中断或破坏内置能力。
5. 作为工作台使用者，我希望导入或安装前看到清晰确认弹窗（含名称、ID、版本变化、来源、SHA-256 校验结果、声明权限、暴露动作与断网沙箱说明），确认后立即可用而无需重启应用。
6. 作为工作台使用者，我希望将已安装外部工具设为首页常用并与其他常用项统一排序，以便从工作台首页一键进入。
7. 作为工作台使用者，我希望卸载外部工具时得到明确确认（并可快捷先导出备份），卸载后自动清理首页收藏、包文件、运行目录与该工具偏好，不留失效入口或垃圾文件。

### 工具广场与 Git 源管理

8. 作为工作台使用者，我希望开箱即有一个默认指向官方仓库 `marketplace/` 的工具源（且允许停用或修改），同时可添加多个个人或团队的自定义 Git 仓库源，以便复用公共工具与内部专用工具。
9. 作为未安装 Git 的普通桌面用户，我希望直接配置 GitHub/GitLab/Gitea 等 HTTPS 仓库链接（可选填 Token 访问私有仓）即可刷新广场并安装工具，以便在 macOS 和 Windows 上免依赖使用。
10. 作为使用公司内网或 SSH 私有 Git 仓库的技术负责人，我希望工具源支持复用本机 `git` CLI 与既有 SSH Key/凭据拉取仓库，且本机未装 Git 时仅对应源报错而不影响 HTTPS 源与本地导入。
11. 作为离线使用者，我希望广场只在我手动点击“刷新”或保存源时联网拉取，并缓存上次拉取的索引，以便断网时仍可浏览广场列表且不产生后台静默流量。
12. 作为工具使用者，我希望在广场和“我的工具”中直观看到已安装外部工具是否有新版本，并在确认后原地升级同时保留该工具自身偏好，以便安全持续迭代。
13. 作为工具与广场维护者，我希望本仓库提供清晰的规范文档与打包/校验/索引生成脚本（`marketplace:build`、`marketplace:check`），并附带 2 个可运行的样例工具，以便快速开发新工具或自建团队工具广场。

### 沙箱隔离、跨工具/主体通讯与 Agents 就绪

14. 作为处理公司敏感配置与日志的技术负责人，我希望所有外部工具都在严格断网的沙箱中运行，无法发起外网请求、无法加载外部脚本/图片、无法接触 `window.desktop` 或任意本机路径，以便放心粘贴内部文本。
15. 作为外部工具开发者，我希望使用任意前端技术栈构建静态 Web 包，并通过轻量 `window.cwbTool` SDK 自动适配工作台浅色/深色/高对比度/减少动态效果主题，按需申请剪贴板、系统文件对话框读写和隔离偏好存储，以便专注工具本身且不随工作台框架升级而失效。
16. 作为工作台使用者，我希望在工具页面内可以把处理结果一键发送到另一个工具（例如将 `jwt-codec` 解析出的 Payload 直接送到 `data-format` 格式化或 `config-diff` 对比），以便串联多个工具减少手动复制粘贴。
17. 作为工作台使用者，我希望经过我明确授权的工具能读取工作台非秘密资料（如全局搜索、任务/文档列表、系统摘要）或在弹窗确认后帮我创建任务或技术文档，以便把工具产出沉淀回工作台。
18. 作为重视安全的用户，我希望无论工具如何多层嵌套调用，都绝不会泄露任何账号密码、Token、私钥或私有 Git 源 Token；低权限工具不能借高权限工具提权；触发主体写入时确认框清楚展示完整调用链与内容摘要。
19. 作为后续接入 Agents 的工作台维护者，我希望主体与所有内置/外部工具暴露的动作都采用统一 JSON Schema 契约注册在主进程动作总线中，且外部工具未打开界面时也能通过隔离的无头沙箱安全执行纯计算动作，以便未来直接对接 LLM Function Calling 或 MCP。

### 备份迁移与外观兼容

20. 作为跨 macOS 与 Windows 使用工作台的用户，我希望完整加密备份包含已安装外部工具包、工具偏好、广场源配置及加密保护的私有源 Token，恢复后离线立即可用且保留首页收藏。
21. 作为既有用户，我希望历史 v13 完整备份可以平滑恢复到新版本，原有 6 个内置工具、台账、任务、文档与自动保存行为零回归。
22. 作为注重可访问性与界面体验的用户，我希望新增的工具视图、广场、源管理弹窗和动作确认弹窗遵守外观偏好、窄窗口自适应、键盘焦点、Esc 退出和无拖拽区域规范。

## Implementation Decisions

### 1. 领域模型与文档边界

- **领域术语（实施时同步至 [CONTEXT.md](../../CONTEXT.md)）**：新增“内置工具”“外部工具”“工具包”“工具合集包”“工具广场”“工具源”“工作台动作”“动作总线”定义，明确与“访问入口”“系统资料包”“完整备份”“凭据”的区分。
- **架构决策（实施时新增 `docs/adr/0018-sandboxed-external-tools-and-git-marketplace.md`）**：正式记录从“仅构建时源码发现”演进为“内置源码工具 + 运行时断网沙箱外部工具 + 主进程统一动作总线”的决策、安全边界与凭据红线，并同步修订 [docs/tools.md](../../docs/tools.md)、[docs/usage.md](../../docs/usage.md) 和 [AGENTS.md](../../AGENTS.md)。
- **不变量保持**：不改动系统身份、台账复用、任务系统归属、系统资料包与完整备份用途区分、凭据按需加密与独立备份密码迁移（ADR 0001–0017），以及 `zip-text` 的 `ZTXT1` 互通承诺（ADR 0009）。

### 2. 工具包（`.cwbtool`）与合集包（`.cwbtools`）契约及内置导出机制

#### 单工具包 `.cwbtool`

- 标准 ZIP 归档，UTF-8 路径；严禁绝对路径、`..` 路径穿越、符号链接、空路径段、非法控制字符及仅大小写不同的跨平台重名文件。
- 必需与可选文件：
  - `manifest.json`（必需）
  - `dist/index.html`（必需，可由 `manifest.entry` 指定包内相对 `.html` 路径）
  - `dist/actions.js`（可选，可由 `manifest.actionsEntry` 指定包内相对 `.js`/`.mjs` 路径；若 `manifest.actions` 包含任意 `mode: "headless"` 动作则必需）
  - `dist/...` 其余随包内嵌的静态资源（JS/CSS/字体/图标/SVG 等）
- 安全上限：压缩包 ≤ 20 MB，解压总大小 ≤ 50 MB，总文件数 ≤ 500。
- `manifest.json`（`schemaVersion: 1`）字段校验：
  - `id`：`^[a-z0-9]+(?:-[a-z0-9]+)*$`，长度 2–64；安装时禁止与 `toolCatalog` 中任何内置工具 ID 冲突。
  - `name`、`description`、`author`：非空字符串（带合理长度上限）。
  - `version`：有效 SemVer（`MAJOR.MINOR.PATCH` 及可选预发布后缀）。
  - `sdkVersion`：当前仅支持 `1`；高于 `1` 明确拒绝并提示升级工作台。
  - `minAppVersion`：可选 SemVer；高于当前 `app.getVersion()` 时标示不兼容并拒绝安装。
  - `icon`：预设 Phosphor 图标名白名单，或包内相对 `.svg` 路径（做纯静态无脚本 SVG 校验，失败回退默认工具图标）。
  - `tags`：可选字符串数组（最多 8 项，每项 ≤ 24 字符）。
  - `permissions`：白名单数组，仅允许：
    - 本地沙箱能力：`clipboard`、`file-read`、`file-write`、`storage`
    - 跨工具调用：`tools:invoke`、`tool:<toolId>:*`、`tool:<toolId>:<actionName>`
    - 主体非秘密能力：`host:ui:navigate`、`host:search:read`、`host:tasks:read`、`host:documents:read`、`host:ledger:read`、`host:tasks:write`、`host:documents:write`
  - `actions`：可选数组（最多 32 项）；每项声明 `name`（`^[a-z0-9]+(?:-[a-z0-9]+)*$`，同工具内唯一）、`title`、`description`、`mode`（`headless` | `ui`）、`effect`（`read` | `write`）、`inputSchema`（受控 JSON Schema 对象定义）及可选 `outputSchema`。

#### 合集包 `.cwbtools`

- 标准 ZIP 归档，包含 `bundle.json` 与 `packages/<id>-<version>.cwbtool`：
  - `bundle.json`：`schemaVersion: 1`、`exportedAt`、`tools: [{ id, name, version, file, sha256, size }]`（最多 50 个子包，合集总压缩体积上限 200 MB）。
- 批量导入预检：先完整校验 `bundle.json`、每个子包路径安全、SHA-256 及 `manifest.json` 合法性，返回逐项预览状态（`install` / `upgrade` / `reinstall` / `downgrade` / `builtin-skip` / `invalid`），由用户勾选确认后逐个原子安装并返回每项实际结果。

#### 现有 5 个内置纯前端工具的导出机制

- `config-diff`、`data-format`、`table-data`、`text-transform`、`time-cron` 仍作为主应用内置页面运行。
- 新增构建步骤（接入 `npm run build` / 打包产物），基于这 5 个工具既有 `renderer/index.tsx` 与 `logic.ts` 配合轻量沙箱适配外壳（将剪贴板映射到 `window.cwbTool.clipboard`、同步 `--cwb-*` 主题变量、提供对应 `dist/actions.js`）生成 5 份标准自包含 `.cwbtool` 包，随应用打包至受控内置资源目录（如 `dist-electron/builtin-tool-packages/<id>.cwbtool`）。
- 用户导出单个内置纯前端工具时复制输出该 `.cwbtool`；批量导出时与其他选中的外部工具一起打包为 `.cwbtools`。`zip-text` 保持不可导出、不可卸载。

### 3. 工具广场 Git 仓库格式、官方 `marketplace/` 目录与维护脚本

- **标准目录结构（支持仓库根目录或配置的子目录 `<subdir>`）**：
  ```text
  <registry-root>/
    registry.json
    packages/
      <id>-<version>.cwbtool
    tools/                  # 可选源码目录
      <id>/
        manifest.json
        ...
  ```
- **`registry.json`（`schemaVersion: 1`）**：包含 `name`、`description`、`updatedAt`、`tools[]`；每条工具记录包含 `id`、`name`、`version`、`description`、`author`、`icon`、`tags`、`sdkVersion`、`minAppVersion`、`permissions`、`actions`（摘要列表：`name`、`title`、`mode`、`effect`）、`package`、`sha256`、`size`、`updatedAt`、`changelog`。
- **产物地址与防篡改**：
  - `package` 默认为相对 `<registry-root>` 的路径（禁止 `..` 与绝对路径）；兼容 `https://` 直链（禁止明文 `http://`）。
  - 下载完成后强制校验实际字节大小、SHA-256，并解包预检 `manifest.json` 的 `id`、`version`、`sdkVersion`、`permissions` 与 `actions` 是否与 `registry.json` 声明一致；任意不一致即拒绝安装并清理临时文件。
- **维护脚手架与官方样例目录**：
  - 在 `scripts/` 新增维护脚本并接入 `package.json`（`npm run marketplace:build`、`npm run marketplace:check`），可对指定目录（默认 `marketplace/`，也支持传入外部仓库路径参数）完成工具打包、ZIP/清单/权限/上限校验与 `registry.json` 自动生成。
  - 在当前仓库新建 `marketplace/` 目录，内置 2 个实用样例工具（含源码与预构建 `.cwbtool` 及生成的 `registry.json`）：
    1. `jwt-codec`（编解码与 JWT 解析）：Base64/Base64URL/URL 编解码、Unicode 转义、离线 JWT 解析与过期展示；暴露 `decode-jwt`、`base64`、`url` 无头动作与 `open` 界面动作；界面演示一键将 Payload 送入 `tool.data-format.open` / `tool.config-diff.open` 或调用 `host.documents.create`（触发工作台确认框）生成排障笔记。
    2. `regex-tester`（正则调试器）：实时匹配高亮、捕获组、标志位切换、替换预览与运维常用正则模板；暴露 `match`、`replace` 无头动作与 `open` 界面动作；界面演示将提取结果一键发往 `tool.text-transform.open` 或 `tool.table-data.open`。
  - 默认预置一条可停用/可编辑的官方源：指向 `https://github.com/iyanghong/clever-workbench`（分支 `master`，子目录 `marketplace`）。

### 4. Git 工具源配置与混合拉取策略

- **源模型**：`id`、`name`、`repoUrl`、`branch`（默认 `main`）、`subdir`（可选规范化相对路径）、`transport`（`auto` | `https` | `git-cli`）、`authMode`（`none` | `token` | `git-credential`）、`enabled`、`builtin`、`lastSyncedAt`、`lastError`。
- **HTTPS 直连传输**：
  - 适用 `transport: 'https'` 或 `auto` 识别到的标准 HTTPS 托管仓库（GitHub、GitLab、Gitea 及通用 raw 地址），由主进程通过 Electron `net.fetch`（参考 [electron/update-fetch.ts](../../electron/update-fetch.ts) 的手动单跳重定向校验模式）拉取 `registry.json` 与相对路径 `.cwbtool`，免装本机 Git。
  - 若 `authMode === 'token'`，仅向目标仓库同源主机发送授权头；跨域重定向（如对象存储/CDN）严格丢弃授权头。
  - 若 `authMode === 'git-credential'`，按需以非交互方式调用本机 `git credential fill`（复用 [electron/update-credential.ts](../../electron/update-credential.ts) 模式）获取临时凭据，不持久化明文、不进日志与错误文案。
- **本机 `git` CLI 传输**：
  - 适用 `transport: 'git-cli'` 或 `auto` 匹配到的 `git@...`、`ssh://...` 及非直连的内网 HTTPS 地址。
  - 在工作台私有缓存目录按 `sourceId` 维护浅克隆（优先 `--depth 1` + sparse-checkout 仅检出 `<subdir>`；不支持时平滑回退浅克隆），全程禁用交互提示（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`GIT_ASKPASS=''`、`SSH_ASKPASS=''`）并设置超时与命令参数数组化（严禁 shell 拼接防命令注入）。
  - 本机未安装 `git` 时仅该源返回可理解错误，不影响 HTTPS 源及本地导入导出。
- **离线缓存与手动刷新**：
  - 每次成功拉取并校验通过的 `registry.json` 存入 SQLite `tool_sources.cachedRegistryJson`；断网时仍可展示缓存工具列表并标记离线/同步时间。
  - 仅在新增/编辑源、点击“测试连接”或手动点击“刷新”时联网，不做后台轮询。

### 5. 运行时沙箱与 `window.cwbTool` SDK v1

- **受控协议 `workbench-tool://<toolId>/<assetPath>`**：
  - 在 `electron/main.ts` 的 `protocol.registerSchemesAsPrivileged` 注册 `workbench-tool`（`standard: true, secure: true`）。
  - 请求处理严格限定在当前 `store.generation` 已安装外部工具的 `<generationDir>/tool-runtime/<toolId>/` 目录内，校验 `realpath` 归属并拒绝符号链接与越界路径。
  - 所有响应强制下发严格断网 CSP 响应头：
    `default-src 'none'; script-src workbench-tool://<toolId> 'unsafe-inline'; style-src workbench-tool://<toolId> 'unsafe-inline'; img-src workbench-tool://<toolId> data: blob:; font-src workbench-tool://<toolId> data:; media-src workbench-tool://<toolId> data: blob:; worker-src workbench-tool://<toolId> blob:; connect-src 'none'; form-action 'none'; base-uri 'self'`
  - 附加 `Access-Control-Allow-Origin: *` 仅用于允许沙箱不透明源加载同工具 ES Module 脚本，受 `connect-src 'none'` 约束仍完全无法发起网络请求。
  - 主窗口 [index.html](../../index.html) 的 CSP 仅补充 `frame-src 'self' workbench-tool:`。
- **UI 承载方式**：
  - 渲染层用 `<iframe sandbox="allow-scripts allow-forms" src="workbench-tool://<toolId>/<entry>">` 渲染外部工具；不开启 `allow-same-origin`、`allow-top-navigation`、`allow-popups`、`allow-downloads`。
  - 协议在返回入口 HTML 时自动注入受控引导脚本 `workbench-tool://<toolId>/__cwb_sdk__.js`，通过随机会话令牌与 `MessageChannel`/`postMessage` 与宿主 React 包装组件通信；宿主组件将白名单调用转发至受控 IPC `window.desktop.toolSdk`（全部走 `secureHandler` + generation 检查）。
- **`window.cwbTool` SDK v1 接口**：
  - `tool`：`{ id, name, version, sdkVersion: 1, permissions }`
  - `theme`：`get()`、`onChange(cb)`，并自动向沙箱根元素同步 `data-cwb-theme`、`data-cwb-contrast`、`data-cwb-motion` 及 `--cwb-bg`、`--cwb-panel`、`--cwb-surface`、`--cwb-text`、`--cwb-secondary`、`--cwb-muted`、`--cwb-line`、`--cwb-accent` 等语义 CSS 变量。
  - `launch`：`get()`、`onLaunch(cb)`，获取由 `tool.<id>.open` 传入的初始结构化参数。
  - `clipboard`（校验 `clipboard` 权限）：`readText()`、`writeText(text)`（单次上限 5 MB）。
  - `files`（校验 `file-read` / `file-write` 权限）：`openText`、`openBinary`、`saveText`、`saveBinary`（全部由主进程弹出系统文件对话框，仅返回文件名与内容不泄露本机完整路径，单文件上限 10 MB）。
  - `storage`（校验 `storage` 权限）：`get`、`set`、`remove`、`clear`、`keys`（隔离存于 SQLite `tool_kv`，单键上限 128 KB、单工具总容量上限 2 MB）。
  - `actions`：`list(filter?)`（仅返回该工具当前有权调用的动作列表及 JSON Schema）、`invoke(actionId, input)`（转发主进程 Action Broker）。

### 6. 统一动作总线（Action Registry & Broker）、无头执行与 Agents 就绪

- **集中注册与命名规范**：
  - 主进程 `ActionRegistry` 统一管理所有动作元数据：`id`（`host.<domain>.<action>` 或 `tool.<toolId>.<action>`）、`provider`（`host` | `builtin-tool` | `external-tool`）、`providerId`、`title`、`description`、`mode`（`headless` | `ui`）、`effect`（`read` | `write`）、`requiredPermission`、`inputSchema`、`outputSchema`。
  - 接口设计直接兼容未来 LLM Tool Calling（JSON Schema）与 MCP（`tools/list` / `tools/call`）；调用方抽象为 `caller: { kind: 'host' | 'builtin-tool' | 'external-tool' | 'agent', id: string, chain: string[] }`，允许未来为 Agent 配置独立策略而不改动作实现。
- **首批内置注册动作**：
  - **主体只读/导航动作（严禁返回任何凭据明文）**：`host.search.query`（复用 `searchWorkspace`）、`host.tasks.list`、`host.documents.list`、`host.documents.get`、`host.ledger.systems`、`host.ledger.system-summary`、`host.ui.navigate`。
  - **主体写动作（外部工具调用必经工作台实时弹窗确认）**：`host.tasks.create`、`host.documents.create`（复用现有 `Store` / `Documents` 校验与事务，写入后通知渲染层刷新）。
  - **内置 5 工具动作**：`config-diff`（`compare` / `open`）、`data-format`（`process` / `open`）、`table-data`（`convert` / `open`）、`text-transform`（`transform` / `open`）、`time-cron`（`inspect` / `open`），无头动作直接复用各自 `logic.ts`。
- **仲裁、防环路与防借壳提权**：
  - 主进程 `ActionBroker.invoke` 执行：JSON Schema 入参校验（payload 上限 2 MB）→ 资料代次/恢复/更新冻结检查 → 调用链深度检查（`maxDepth = 4`）与同动作环路检测 → 全调用链权限校验。
  - **防借壳提权（Confused Deputy）**：调用链 `callerChain` 中若终点涉及任何主体读/写动作或文件/剪贴板敏感能力，**链上所有外部工具均须持有该权限**；任一环节缺权即拒绝。
  - **写操作实时确认**：当外部工具（或其触发的调用链）调用 `effect === 'write'` 的主体动作时，主进程向主窗口请求弹窗确认，界面展示完整调用链（如 `编解码与 JWT 解析 → 创建技术文档`）与参数摘要；用户拒绝则返回取消错误且不写库，用户确认后在当前 `store.generation` 下执行落库。
- **外部工具无头沙箱执行（`dist/actions.js`）**：
  - 严禁使用 Node `vm` 或在主进程执行外部工具代码。
  - 主进程按需懒启动一个独立隐藏的 Chromium 沙箱 Runner 窗口（`show: false, sandbox: true, nodeIntegration: false, contextIsolation: true, webSecurity: true`），在其内以隔离 `<iframe sandbox="allow-scripts" src="workbench-tool://<toolId>/__cwb_actions_host__.html">` 加载并执行目标工具的 `dist/actions.js`（同样受严格断网 CSP `connect-src 'none'` 约束）。
  - 单次无头执行默认超时 `10 秒`；超时、异常、工具卸载/升级、资料恢复切代或应用关闭时立即销毁对应沙箱帧/Runner 进程，确保死循环脚本无法卡死主进程或主界面。
  - `actions.js` 导出 `export default { '<actionName>': async (input, ctx) => result }`，`ctx` 提供受控的 `ctx.invoke`、`ctx.storage`、`ctx.tool`。
- **UI 带参打开（`mode: 'ui'`）**：
  - 主进程校验权限和参数后，经主窗口事件触发导航（走既有 `navigate` 链路，切页前完成当前编辑器 `flush`）；目标为内置工具时将参数交给对应页面预填状态，目标为外部工具时经 `window.cwbTool.launch` 投递给沙箱 iframe。
- **事件钩子预留**：协议类型预留 `events` 扩展字段，首版不运行后台常驻事件触发器。

### 7. 数据持久化（SQLite v14）、代次切换、收藏与完整加密备份

- **SQLite Schema 升级（`schemaVersion`: 13 → 14）**：
  - `installed_tools`：`id PRIMARY KEY`、`name`、`version`、`description`、`author`、`icon`、`tagsJson`、`sdkVersion`、`minAppVersion`、`entry`、`actionsEntry`、`permissionsJson`、`actionsJson`、`sourceId`、`sourceName`、`packageHash`、`packageSize`、`installedAt`、`updatedAt`。
  - `tool_sources`：`id PRIMARY KEY`、`name`、`repoUrl`、`branch`、`subdir`、`transport`、`authMode`、`enabled`、`builtin`、`cachedRegistryJson`、`lastSyncedAt`、`lastError`、`createdAt`、`updatedAt`。
  - `tool_source_secrets`：`sourceId PRIMARY KEY REFERENCES tool_sources(id) ON DELETE CASCADE`、`value`、`updatedAt`。复用 [electron/vault.ts](../../electron/vault.ts) 的统一资料密钥与 `seal`/`unseal` 认证加密（AAD 绑定 `tool-source:<sourceId>`），同步接入 `validateVault(db)` 与主密码启停/更改/备份重加密流程。
  - `tool_kv`：`toolId TEXT NOT NULL REFERENCES installed_tools(id) ON DELETE CASCADE`、`key TEXT NOT NULL`、`value TEXT NOT NULL`、`updatedAt INTEGER NOT NULL`、`PRIMARY KEY(toolId, key)`。
  - 更新 `schemaTables` 列表；旧版应用遇到 v14 数据库按现有 `user_version` 规则明确拒绝，绝不降级；v13 升级迁移自动建表并初始化默认官方工具源。
- **磁盘存储与原子更新（随 `CURRENT` 资料代次）**：
  - `<generationDir>/tool-packages/<sha256>.cwbtool`：规范工具包存档，作为导出与完整备份唯一来源。
  - `<generationDir>/tool-runtime/<toolId>/`：解压后的只读运行目录。
  - 安装、升级与导入先在临时暂存目录校验与解压，成功后再原子切换运行目录并提交数据库事务；失败仅清理本次创建并确认归属的临时文件，保持原有版本与数据完整。
- **首页收藏与退出/恢复协调**：
  - [electron/store.ts](../../electron/store.ts) 的 `favorites()` 与 `favorite.set` 校验同时接受 `toolCatalog` 与 `installed_tools`；[src/features/home/HomePage.tsx](../../src/features/home/HomePage.tsx) 渲染已安装外部工具的图标与标题。
  - 卸载外部工具时在同一事务中移除 `installed_tools`、`tool_kv` 和对应首页收藏项，随后销毁其无头沙箱实例并清理运行目录与无引用 `.cwbtool`。
  - 工具安装/导入/同步进行中时阻止备份恢复切换与更新冻结；切换资料代次时销毁旧代次无头沙箱上下文。
- **完整加密备份与恢复（[electron/backup.ts](../../electron/backup.ts)）**：
  - `safeEntry` 扩展允许 `tool-packages/<64位sha256>.cwbtool`；备份清单补充 `installedTools` 计数和每个包文件的 `size`/`sha256`。
  - 恢复预检校验所有 `installed_tools.packageHash` 在备份内都有对应合法 `.cwbtool` 且哈希匹配，校验 `tool_source_secrets` 保护材料完整；准备新代次目录时解压重建所有 `tool-runtime/<toolId>/`，再通过既有 `CURRENT` 机制原子切换。
  - 历史 v13 备份可正常恢复并迁移至 v14（外部工具为空，初始化默认官方源）；私有源 Token 在带主密码与无主密码模式下均遵守既有解锁/锁定与独立备份密码迁移规则，永不向渲染层回显明文。

### 8. 界面组织、确认流程、外观与可访问性

- **侧栏导航**：[src/app/modules.tsx](../../src/app/modules.tsx) 将“内置工具”更名为“工具”。
- **我的工具视图**：
  - 顶部保留工具面包屑与视图切换（`我的工具` / `工具广场`），右侧提供 `导入工具`（支持 `.cwbtool` 与 `.cwbtools`）和 `批量导出`（进入多选模式勾选可导出工具，底部/顶栏展示已选数量并导出 `.cwbtools`）。
  - 提供搜索输入框与来源筛选（`全部` / `内置` / `已安装`）。
  - 工具卡片延续既有 3 列网格与间距：展示图标、名称、说明、来源/版本标签（`内置` / `已安装 vX.Y.Z` / `可更新`）、星标（首页常用）、使用指引（如有）及操作菜单（`导出`、`详情`、`更新`、`卸载`）。`zip-text` 不显示导出与卸载；内置 5 个纯前端工具显示导出与详情，不显示卸载；详情弹窗展示版本、来源、声明权限与暴露动作清单。
- **工具广场视图**：
  - 顶部展示源筛选下拉框、`刷新`（含最近同步时间与离线状态提示）、`管理源` 按钮，下方展示关键词搜索与标签筛选。
  - 广场卡片展示图标、名称、版本、作者、简介、标签、所属源、动作能力标识与状态按钮（`安装` / `更新到 vX.Y.Z` / `已安装` / `已内置` / `需升级工作台`）。
  - `管理源` 弹窗复用 [Dialog.tsx](../../src/shared/Dialog.tsx)，支持增删改、启停用、测试连接、选择拉取方式与认证模式；私有 Token 仅支持输入/替换/清除，不回显已存明文；设主密码且锁定时引导先解锁凭据。
- **确认弹窗**：
  - 安装 / 升级 / 覆盖 / 单包与批量导入确认框、主体写动作实时确认框、卸载确认框（附“先导出备份”快捷入口）全部复用 [Dialog.tsx](../../src/shared/Dialog.tsx)，保留 `app-region: no-drag`、Esc 关闭、焦点返回与长内容滚动。
- **外观与响应式**：全面兼容 `useAppearance`（浅色/深色/跟随系统、减少透明度、高对比度、减少动态效果）与正常/窄窗口布局；主题切换时实时同步到已挂载的外部工具沙箱 iframe。

### 9. 交付边界与分阶段推进建议

实施建议按以下五个顺序阶段推进，每个阶段均可独立验证：

1. **阶段一（架构文档、包契约、存储与备份核心）**：新增 ADR 0018 与 `CONTEXT.md` 术语；实现 `.cwbtool`/`.cwbtools` 校验与打包、SQLite v14 迁移、`tool_source_secrets` 与 `Vault` 集成、`backup.ts` 扩展及混合 Git 源拉取与缓存。
2. **阶段二（沙箱协议、SDK v1、动作总线与内置导出构建）**：注册 `workbench-tool://` 与断网 CSP；实现 `ActionRegistry`/`ActionBroker`、隐藏 Chromium 沙箱无头执行器、主体首批动作与内置 5 工具动作、`window.cwbTool` SDK v1 与写动作确认桥接；新增内置 5 个纯前端工具的导出 `.cwbtool` 构建步骤。
3. **阶段三（广场脚手架与官方样例目录）**：新建 `marketplace/` 目录、`marketplace:build` / `marketplace:check` 脚本及 2 个含 `actions.js` 与跨工具/主体互调演示的样例工具（`jwt-codec`、`regex-tester`）。
4. **阶段四（工具页与广场界面）**：侧栏改名“工具”，升级 [ToolsPage.tsx](../../src/features/tools/ToolsPage.tsx) 及相关弹窗组件，打通首页收藏展示与带参跳转打开。
5. **阶段五（全链路验证与文档收尾）**：补齐单元测试与 Electron Playwright 回归，完成打包与实机桌面验证，同步更新 `docs/tools.md`、`docs/usage.md`、`AGENTS.md`。

## Testing Decisions

### 测试边界与复用策略

本功能同时跨越**协议/数据/加密边界**、**真实 Electron 沙箱/协议/进程隔离边界**及**工具广场构建脚本边界**，按以下高层边界组织验证，复用现有测试基础设施而不重复造轮子：

| 边界 | 主要验证对象 | 复用入口与方法 |
| --- | --- | --- |
| 协议、存储、加密与备份契约（Vitest） | `.cwbtool`/`.cwbtools` 校验与防穿越、SQLite v13→v14 迁移、拒绝高版本、`Vault` 保护私有源 Token、完整加密备份与恢复、动作总线权限/深度/防借壳提权校验、广场脚本构建与校验、混合 Git 拉取（本地 HTTP 服务 + 本地 bare Git 仓库） | 复用并扩展 [tests/tool-registry.test.ts](../../tests/tool-registry.test.ts)、[tests/productivity-tools.test.ts](../../tests/productivity-tools.test.ts)、[tests/zip-tools.test.ts](../../tests/zip-tools.test.ts)、[tests/home.test.ts](../../tests/home.test.ts)、[tests/vault.test.ts](../../tests/vault.test.ts)、[tests/restore.test.ts](../../tests/restore.test.ts)、[tests/encrypted-backup.test.ts](../../tests/encrypted-backup.test.ts)，新增工具包/广场/动作总线专项 Vitest 套件。 |
| 真实 Electron 桌面运行与沙箱隔离（Playwright Electron） | `workbench-tool://` 协议、严格断网 CSP 真实拦截、iframe 沙箱隔离、隐藏沙箱无头执行与超时终止、`window.cwbTool` SDK（主题/剪贴板/对话框文件读写/隔离偏好）、跨工具带参跳转、主体写动作弹窗确认、导入导出、广场安装/升级/卸载、首页收藏、备份恢复代次切换、深浅外观与窄窗口/弹窗交互 | 复用 [tests/e2e/launch.ts](../../tests/e2e/launch.ts)（支持开发构建与 `CWB_TEST_EXECUTABLE` 安装版）、[tests/e2e/tools.spec.ts](../../tests/e2e/tools.spec.ts)、[tests/e2e/productivity-tools.spec.ts](../../tests/e2e/productivity-tools.spec.ts)、[tests/e2e/home.spec.ts](../../tests/e2e/home.spec.ts)、[tests/e2e/backup.spec.ts](../../tests/e2e/backup.spec.ts)、[tests/e2e/unified-appearance.spec.ts](../../tests/e2e/unified-appearance.spec.ts)、[tests/e2e/dialog-polish.spec.ts](../../tests/e2e/dialog-polish.spec.ts)，新增广场与动作总线 E2E 套件。 |

单元测试不能替代真实 Electron 的自定义协议、CSP 阻断、Chromium 沙箱隔离和打包后内置导出包路径验证；两者须分别覆盖。

### 必须覆盖的行为

1. **工具包与广场脚本**：`marketplace:build` / `marketplace:check` 正确产出并校验 `jwt-codec`、`regex-tester` 与 `registry.json`；非法 ID、越权权限、缺 `actionsEntry`、路径穿越、符号链接、超体积、SHA-256 或清单与索引不匹配均被明确拒绝。
2. **离线导出与导入（单包 + 合集包）**：导出内置纯前端工具（如 `config-diff`）和已安装外部工具为 `.cwbtool` 与 `.cwbtools`；单包导入与内置同 ID 提示拒绝且内置不变；混合合集包导入自动跳过内置项、正确安装外部项；导入后无需重启即可打开运行。
3. **混合 Git 源与离线缓存**：在隔离测试环境中分别用本地 HTTP 源（公开 + Token + 跨域重定向不转发授权头）与本地 bare Git 仓库（`git-cli`）拉取索引并安装/升级；断网后仍可浏览缓存索引并获得清晰报错提示；本机缺少 `git` 时仅影响 `git-cli` 源。
4. **沙箱断网与权限隔离（真实 Electron）**：验证恶意测试包在真实 Electron 中尝试访问 `window.desktop`、发起外网 `fetch`/加载外部资源、调用未声明的 `clipboard`/`files`/`storage`/主体动作均被阻断且不影响主窗口。
5. **动作总线、无头执行与防借壳提权**：
   - 未打开目标工具界面时，经动作总线无头调用 `tool.jwt-codec.decode-jwt`、`tool.data-format.process`、`tool.config-diff.compare` 返回正确结果。
   - 死循环无头脚本在超时后自动终止、不卡死主界面；超深度（>4）与循环调用被拒绝；低权限工具 A 经高权限工具 B 调用主体读/写或敏感能力被防提权拦截。
   - `jwt-codec` 一键带参跳转打开 `tool.data-format.open` / `tool.config-diff.open` 并预填数据；调用 `host.tasks.list` / `host.ledger.system-summary` 验证结果不含任何凭据明文；调用 `host.documents.create` 弹出含完整调用链的确认框，拒绝不落库、确认后成功创建并刷新界面。
6. **升级、卸载与首页收藏联动**：广场升级保留该工具 `tool_kv` 偏好并替换运行目录；将外部工具加入首页常用后卸载，验证首页常用项、`installed_tools`、`tool_kv`、运行目录、无引用包文件与无头上下文全部清理。
7. **完整加密备份与跨代次恢复**：在带主密码与无主密码两种模式下备份含外部工具、偏好、首页收藏及带加密 Token 私有源的资料库，恢复至新隔离目录后离线即可直接运行外部工具、保留偏好与收藏、Token 可正常复用且从未明文落盘或泄露给渲染层；历史 v13 备份可正常恢复迁移至 v14。
8. **外观、交互与既有功能零回归**：浅色/深色/高对比度/减少动态效果同步到外部工具沙箱；正常/窄窗口、弹窗 `no-drag`/Esc/焦点返回；现有 6 个内置工具（含 `zip-text`）、首页、自动保存和工具生成器测试全部保持通过。

### 测试数据隔离与范围控制

- 所有开发与自动化测试均使用临时 `CLEVER_WORKBENCH_DATA_DIR`，绝不触碰真实用户资料目录。
- Git 源与网络拉取测试使用本地回环 HTTP 测试服务与本地临时 bare Git 仓库，不向真实远端仓库推送测试垃圾，也不把夹具测试冒充为真实公网 GitHub 或跨平台实机验收。
- 实施验证需明确区分 Vitest 单元测试、开发态 Electron E2E 与打包后安装版（`CWB_TEST_EXECUTABLE`）验证结果，未实测平台（如 Windows 实机）如实记为未验证项。

## Out of Scope

- 允许外部工具携带 Node.js/Worker 主进程代码、执行任意本机命令或直接遍历任意磁盘路径（如外置版 `zip-text`）。
- 外部工具发起外网请求或按域名白名单放行联网（本轮统一严格断网沙箱）。
- 后台自动唤醒外部工具的事件钩子系统（如任务创建/文档保存自动触发外部脚本）与后台定时轮询刷新广场。
- 内置 Agent 聊天界面、LLM 调度编排器或对外暴露的 MCP 网络服务端（本轮交付面向 Agents 的统一动作总线底座与契约，Agent 接入本身在后续专项推进）。
- 将任何账号密码、Token、私钥或私有 Git 源 Token 明文通过动作总线开放给工具或 Agent。
- 面向多人协作的在线插件市场后端服务、账号登录、评论评分、付费授权或数字证书签名体系（本轮基于 Git 仓库 + SHA-256 + 人工权限确认）。
- 修改现有 6 个内置工具原有业务功能边界或允许卸载/覆盖内置工具。
- 本规格编写阶段的产品代码修改、文档正文修改、测试执行、Git 提交、推送或版本发布。

## Further Notes

- **源码调查基线**：本地提交 `2650a5f3ecc659ced20afb88d9a9e85407b38328`，应用版本 `0.1.38`，数据库 `schemaVersion = 13`，仓库远端 `iyanghong/clever-workbench`。
- **现有工作区未提交改动**：当前工作区已存在与台账导入复核相关的未提交改动（含 `CONTEXT.md`、`docs/usage.md`、`src/features/ledger/*`、`.scratch/local-ledger-import/*` 等）。进入实施时必须保留这些既有工作区改动，禁止覆盖、回退或顺手暂存无关文件。
- **内置 5 工具打包体积关注点**：阶段二构建 5 个内置纯前端工具的导出 `.cwbtool` 时，应实测打包产物对安装包体积的增量（重点关注 `antd` 树摇与样式体量），在保证导出包自包含跨版本兼容的前提下控制冗余依赖。
- **文档与 ADR 同步清单**：正式实施完成后，除代码与测试外，须同步落盘 `docs/adr/0018-sandboxed-external-tools-and-git-marketplace.md`，并更新 [CONTEXT.md](../../CONTEXT.md)、[docs/tools.md](../../docs/tools.md)、[docs/usage.md](../../docs/usage.md) 与 [AGENTS.md](../../AGENTS.md)。

## Comments

- 2026-12-19：完成 Q1–Q12、Q14–Q17 四轮需求访谈，记录于 [interview.md](interview.md)。
- 2026-12-19：用户于 Q18 调用 `$to-spec`，按已确认设计整理完整正式规格并以 `Status: ready-for-agent` 发布到本地问题跟踪（`.scratch/tool-marketplace/spec.md`）。本次未修改产品代码、未改动已有未提交工作区文件、未执行产品测试。
- 2026-12-19 完成[工单 01–09](task-breakdown.md)及配套文档，状态调整为 `ready-for-human`。本地桌面测试已改用 Docker 隔离，实机和虚拟桌面证据分列在[实施与验证记录](implementation.md)。
