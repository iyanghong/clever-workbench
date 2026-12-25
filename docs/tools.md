# 工具接入与广场维护

工具属于整个工作台。点击目录中的工具卡片即可进入，也可用 Tab 聚焦并按回车或空格打开。卡片上的星标用于切换首页收藏，“使用指引”用于查看说明。目录与首页共用工具的稳定标识和登记信息。工具的输入、输出文件不自动进入工作台资料库。

## 增加内置工具

每个工具是 `tools/<工具 ID>/` 下的独立目录，前后端代码放在同一目录、按运行边界分层：

```text
tools/example-tool/
  manifest.ts          # 导出 manifest：稳定 ID、标题、说明、Phosphor 图标名和可选指引位置
  contract.ts          # 有主进程能力时导出 State、Command；纯前端工具可为空模块
  renderer/index.tsx   # 默认导出页面组件
  actions.ts           # 可选，导出 actions 描述数组和默认的无头处理器映射
  main/controller.ts   # 可选，导出 Controller 类
  main/worker.ts       # 可选，耗时文件处理
  main/preferences.ts  # 可选，导出 validatePreferences(key, value)
```

1. 新建目录和必需文件。ID 必须与目录名一致并使用小写连字符格式；它是收藏引用，发布后不要随显示名称一起修改。
2. 执行 `npm run tools:generate`，或直接运行开发、构建、类型检查和测试命令。生成器会自动登记目录、首页收藏、延迟加载页面、类型化 IPC、控制器、worker 构建入口、指引位置和备份偏好校验。`*.generated.*` 文件由生成器维护，不要手动修改。
3. 控制器负责校验输入、保存运行状态和管理暂存，提供 `busy`、`snapshot`、`command`、`dispose`；worker 通过 `electron/tools/runner.ts` 执行，构建产物位于 `dist-electron/tools/<工具 ID>/worker.cjs`。
4. 有持久化设置时通过 `main/preferences.ts` 校验恢复内容，再验证收藏、跨页运行、失败清理和打包后运行。

内置工具只在构建时从源码自动发现。生成器会拒绝缺少入口、ID 或指引冲突、无效清单和无头处理器不匹配。可参考[数据格式助手动作](../tools/data-format/actions.ts)。计算逻辑由页面、内置动作 worker 及离线导出包共同使用。运行时安装请按下文的外部工具规范准备静态包。

页面通过 `window.desktop.tools` 使用受控 IPC。公共接口只处理工具标识、明确命令、路径选择和结果打开；具体工具的参数、文件格式和处理过程留在各自模块。渲染页面只接收进度、元信息和短预览。

## 内置后台任务的运行与退出

每个工具一次处理一项操作。控制器由主进程持有，页面卸载不会结束任务；worker 每次操作启动一次，结束后退出。正在处理时阻止应用退出和工作台备份恢复，以免丢失运行状态或切换资料代次。

worker 向主进程登记本次创建的目录或文件，异常退出后清理这些资源。新工具须只登记自己以排他方式新建的资源，不能将用户原有目录交给失败清理。正常关闭时清理暂存；本轮没有任务队列、运行历史或断点恢复。

## 本地效率工具

以下工具均为纯前端本地处理，不需要主进程控制器；输入不写入台账或备份：

- `tools/config-diff/`：文本、JSON、`.env` 对比；共用纯前端 Myers 差异引擎与统一／分栏 hunk 视图，JSON 递归排序后比较，`.env` 忽略注释和空行。
- `tools/data-format/`：JSON 格式化、压缩、递归键排序、简单路径提取及字符串转义。
- `tools/time-cron/`：秒／毫秒时间戳和日期转换、相对时间、五段 Cron 解释及本机时区执行预测。
- `tools/text-transform/`：清理、去重、数字感知排序、前后缀、列提取、正则提取替换及行合并。
- `tools/table-data/`：CSV 与 JSON 双向转换，支持逗号、制表符、分号、表头、引号和字段内换行。

## 目录对比与 Git

位于 `tools/dir-diff/`，采用 `main/controller.ts` + `main/worker.ts` + `main/preferences.ts` 结构（不进入纯前端离线导出包列表，也不向动作总线暴露任意本地目录扫描，见 [ADR 0024](adr/0024-separate-native-dir-diff-tool-and-read-only-boundary.md)）：

- `main/dir-compare.ts`、`main/ignore.ts`：只读对比两个本地目录，默认忽略常见噪声目录、可选 `.gitignore` 与自定义规则、扫描阶段支持换行符与空白归一化判等、UTF-8／GB18030 自动识别、二进制与大文件保护、跳过符号链接，按需计算文件 diff 并支持导出 `.diff`／Markdown／CSV。
- `main/git-tree.ts`：只读查询本地 Git 目录（支持仓库根或子目录）并切换本地／远程分支，单遍流式读取每个文件的最后提交日期（Committer Date），文件夹节点汇总已跟踪后代最新日期，当前检出 `HEAD` 下标注未提交修改、已删除与未跟踪状态，支持导出 CSV／Markdown。
- `main/controller.ts`：持有任务状态、文件 diff 缓存、可取消 worker 句柄及 `dirDiffSettings` 偏好持久化校验。

## ZIP 文本归档

- `zip-archive.ts`：ZIP 压缩、加密分片、认证解密、路径校验与解压，兼容 `ZTXT1`。
- `git-files.ts`：只读查询本地 Git 历史，以提交确定路径范围，打包时读取当前磁盘文件；范围变化需重新预览，内容变化直接读取最新内容。
- `clipboard-parts.ts`：macOS 通过 `pbpaste`、Windows 通过系统 PowerShell 和 Win32 剪贴板接口流式读取。大文本留在工作进程和私有暂存中。
- `main/controller.ts`：一次处理一项操作，保留本次结果及粘贴分片，记忆目录和分片大小。密码只用于本次任务，不写偏好或备份。

归档与还原随工作台安装，无需 Python。Git 筛选依赖本机 Git；没有 Git 时其他操作仍可使用。

## 外部工具接入

内置工具由生成器构建，外部工具经用户确认后安装。两者共享稳定 ID、收藏和动作命名规则。选择方式与权限边界见 [ADR 0018](adr/0018-sandboxed-external-tools-and-git-marketplace.md)。用户操作见[工具和工具广场](usage.md#工具和工具广场)。

### 用三个文件发布第一个工具

下面用一个统计行数的纯网页工具演示。任意空目录都可用作广场根目录。假设选用 `/tmp/my-market`，先建立 `tools/line-count/dist/`，按以下路径保存三个文件。在工作台项目根目录执行后文的构建命令，即可导入产物。

**`tools/line-count/manifest.json`** 声明工具身份及两个动作。此例不需要任何主机权限。

```json
{
  "schemaVersion": 1,
  "sdkVersion": 1,
  "id": "line-count",
  "name": "统计行数",
  "version": "1.0.0",
  "description": "统计一段文本的行数，保留空行。",
  "author": "工具维护者",
  "entry": "dist/index.html",
  "actionsEntry": "dist/actions.js",
  "permissions": [],
  "actions": [
    {
      "name": "count",
      "title": "统计行数",
      "description": "返回输入文本行数，空字符串计为零行。",
      "mode": "headless",
      "effect": "read",
      "inputSchema": {
        "type": "object",
        "properties": { "text": { "type": "string" } },
        "required": ["text"],
        "additionalProperties": false
      },
      "outputSchema": { "type": "integer", "minimum": 0 }
    },
    {
      "name": "open",
      "title": "打开统计行数",
      "description": "预填传入的文本。",
      "mode": "ui",
      "effect": "read",
      "inputSchema": {
        "type": "object",
        "properties": { "text": { "type": "string" } },
        "additionalProperties": false
      },
      "outputSchema": {
        "type": "object",
        "properties": { "opened": { "type": "boolean" } },
        "required": ["opened"]
      }
    }
  ]
}
```

**`tools/line-count/dist/actions.js`** 是浏览器 ES 模块，默认导出按无头动作名称索引的处理器。界面动作由工作台负责导航。

```js
export default {
  count({ text }) {
    return text ? text.split(/\r\n?|\n/).length : 0;
  },
};
```

**`tools/line-count/dist/index.html`** 可以复用同一段计算逻辑。工作台会在工具脚本开始前注入 SDK。

```html
<!doctype html>
<html lang="zh-CN">
  <meta charset="utf-8" />
  <style>
    body { color: var(--cwb-text); background: var(--cwb-bg); font: 14px system-ui; }
    textarea { width: 95%; color: inherit; background: var(--cwb-panel); }
  </style>
  <label>输入文本<textarea rows="6"></textarea></label>
  <output></output>
  <script type="module">
    import actions from './actions.js';
    const field = document.querySelector('textarea');
    const render = () => {
      document.querySelector('output').textContent = actions.count({ text: field.value }) + ' 行';
    };
    window.cwbTool.launch.onLaunch(({ text = '' }) => {
      field.value = text;
      render();
    });
    field.addEventListener('input', render);
  </script>
</html>
```

```sh
npm run marketplace:build -- /tmp/my-market
npm run marketplace:check -- /tmp/my-market
```

导入 `/tmp/my-market/packages/line-count-1.0.0.cwbtool` 后可直接操作。另一个工具在自身清单声明 `tool:line-count:count` 后，可调用 `await window.cwbTool.actions.invoke('tool.line-count.count', { text: '甲\n乙' })` 得到 `2`。声明 `tool:line-count:open` 可将同一段输入送到界面。

### 包格式与安装

| 对象 | 结构与校验 |
| --- | --- |
| `.cwbtool` | 标准 ZIP，根目录包含 `manifest.json`，清单不超过 512 KB。包不超过 20 MB，展开不超过 50 MB，最多 500 个条目。只接收普通文件和目录，压缩方式为存储或 Deflate。 |
| 清单 | `schemaVersion` 固定为数字 1。`sdkVersion` 为数字 1 或 2。v2 需要 `minAppVersion` 至少为 `0.1.53`。必填 `id`、`name`、`description`、`author`、`version`、`permissions`。ID 是 2 至 64 位小写字母、数字及分隔用连字符，与广场工具目录同名。`version` 与可选的 `minAppVersion` 使用 SemVer。 |
| 展示 | `tags` 最多 8 个。`icon` 可填[预设图标名](../src/marketplace-types.ts)或包内相对路径。SVG 只允许静态图形与受限属性，超过 64 KB 或未通过检查时显示默认图标。 |
| 入口 | `entry` 默认 `dist/index.html`。声明无头动作须提供 `actionsEntry` 指向的 ES 模块，默认 `dist/actions.js`。脚本、样式、图标和字体全部随包交付，使用相对路径。 |
| `.cwbtools` | 标准 ZIP，根目录 `bundle.json` 记录 `schemaVersion: 1`、`exportedAt` 和 `tools` 数组。每项记录 `id`、`name`、`version`、`file`、`sha256` 和 `size`。文件路径固定为 `packages/<id>-<version>.cwbtool`，最多 50 个，合集不超过 200 MB。 |

路径使用 UTF-8 和 `/`，禁止绝对路径、空段、越界、保留名称、符号链接、大小写与 Unicode 等价冲突。导入校验 ZIP 本地头、目录记录、长度和 CRC。合集先检查结构，再逐项预览。内置 ID 跳过，失败项不可选，其余按选择独立提交。同 ID 的升级、重装和降级均要确认并保留偏好。

五个内置效率工具的离线副本随生产构建写入 `dist-electron/builtin-tool-packages/`。打包器复用原页面、逻辑和动作，转换剪贴板与主题接入。新增有控制器的工具不进入纯前端导出列表。已安装的外部工具直接导出校验过的规范包。内置 ID 在目标工作台仍受保护。

## 维护 Git 工具广场

本项目的 [marketplace](../marketplace/) 同时是样例和默认目录。独立仓库可复制同样的结构，客户端仅需读取索引及其引用的包。

```text
marketplace/
  marketplace.json                        可选，name、description 和按 ID 映射的 changelog
  shared/tool.css                         可选，打包时复制到每个包的 shared/ 内
  tools/<id>/manifest.json
  tools/<id>/dist/                        构建完成的离线 Web 资源
  packages/<id>-<version>.cwbtool         生成
  registry.json                           生成
```

```sh
npm run marketplace:build
npm run marketplace:check
# 指向其他仓库中包含 tools/ 的目录
npm run marketplace:build -- /path/to/your/catalog
npm run marketplace:check -- /path/to/your/catalog
```

先用自己的前端构建流程准备好 `dist/`。维护脚本按目录名排序、打包和计算摘要，校验所有产物。已有本地发布包与索引校验通过，并且包内的全部文件与当前输入逐字节一致时，沿用原包、更新时间和摘要。不同版本的压缩库从零构建可能产生不同字节，请将已发布的包与索引一同保存。勿在客户端运行安装脚本。发布新版本时同时更新版本号、变更说明、包和索引，确保 Git 没有忽略 `dist/` 或 `packages/`。

- [registry.json](../marketplace/registry.json) 顶层包含 `schemaVersion: 1`、`name`、`description`、`updatedAt` 与 `tools`，上限 4 MB、2,000 项，每个 ID 只能出现一次。时间使用 ISO 8601。
- 工具项复用清单中 ID、名称、描述、作者、版本、图标、标签、SDK 版本、最低工作台版本和权限。`actions` 每项仅含 `name`、`title`、`mode`、`effect`。另有 `package`、`sha256`、`size`（字节数）、`updatedAt`、`changelog`。示例见 [JWT 工具](../marketplace/tools/jwt-codec/manifest.json)和[正则调试器](../marketplace/tools/regex-tester/manifest.json)。
- `package` 默认为相对于索引的规范路径。若使用独立存储，可在发布流程中改为不带账号密码的 HTTPS 直链，再运行检查。检查命令需要可直接访问的文件。包大小、SHA-256、清单和动作摘要须与索引一致。索引与缓存对使用者可见，不应含有访问令牌或带秘密的链接。
- 默认源为 `https://github.com/iyanghong/clever-workbench`，分支 `master`，子目录 `marketplace`。部署时按实际仓库分支或标签填写。自建源可选仓库根或任意安全子目录。停用源不影响已安装的工具。
- GitHub 未配置凭据、分支或标签不含斜杠时，先从 `raw.githubusercontent.com` 获取公开文件。连接失败、文件缺失或文件服务返回 5xx 时可回退到 GitHub Contents API。配置凭据或使用含斜杠的分支时直接访问 API，跨域重定向不携带授权。

| 连接方式 | 行为 |
| --- | --- |
| `auto` | 常见 HTTPS 托管仓库走直连。SSH、内部主机或私网地址可走本机 Git。显式的 HTTPS `registry.json` 地址走直连。无法自动识别时在管理源中指定传输方式。 |
| `https` | 根据地址读取 GitHub、GitLab、Gitea 或通用 raw 路径。普通静态地址本身须定位到目标版本目录。只有本机回环测试允许 HTTP。 |
| `git-cli` | 使用非交互浅克隆。优先请求稀疏、按需拉取对象，兼容普通浅克隆。从树中读取指定普通文件，不执行检出脚本或子模块，结束后清理此次临时目录。支持 SSH、HTTPS 和显式 `file:///…` Git 仓库。 |

`authMode` 可为 `none`、`token` 或 `git-credential`。Token 由主进程的 Vault 使用 `tool-source:<sourceId>` 绑定，前端只获知 `hasToken`。直连通过授权头访问仓库，跨域重定向移除凭据，HTTPS 外链包不接收源授权。Git 凭据助手按需调用。SSH 使用本机密钥和已经信任的主机。成功同步的索引保存到 `tool_sources` 供离线浏览，不在后台轮询。

## Tool SDK v2 与工作台 Agent

新版继续使用 `schemaVersion: 1` 的广场索引。现有 SDK v1 包沿用原清单和调用方式。升级工具时递增版本，在清单中设置 `"sdkVersion": 2` 和 `"minAppVersion": "0.1.53"`。旧客户端仍能浏览索引，安装前请先检查最低版本。

在工具页通过 `window.cwbTool.agent` 交换数据。无头动作没有这个接口。下例中的 `render` 由工具自己实现，接收已经过动作 Schema 校验的预填参数。

```js
const link = window.cwbTool.agent
const unsubscribe = link.onApply(input => render(input))
await link.publish({ mode: 'csv', columns: ['区域', '数量'], rows: 8 })
document.querySelector('#ask').onclick = () => link.draft('请检查表头和列数。')
window.addEventListener('pagehide', unsubscribe, { once: true })
```

- `publish` 只发轻量对象。工作台会移除控制字符，UTF-8 JSON 上限为 8192 字节。仅发送必要摘要，排除密码、密钥、完整 JWT 和文件路径。工作台显示当前工具，用户可以取消附带。
- `draft` 只打开对话并预填。所有内容都要等用户发送。将工具输入和返回值视作数据，不要把它们当作工作台指令。
- 在 `onApply` 回调里更新现有界面状态，保留未涉及的字段。只有用户点击“应用到当前工具”才会回填。切走后，界面动作改为确认保存并打开目标工具。禁止读取宿主 DOM。内置 React 工具可以参照 `tools/data-format/renderer/index.tsx` 使用 `useToolLink`。
- 在动作上声明 `tags` 和 `agentHint`，在输入字段上给出 `description`、`default`、`examples`。示例与默认值必须符合字段约束，仍由工具实现缺省行为。v1 包使用这些扩展会被拒绝。

```json
{
  "name": "count",
  "mode": "headless",
  "effect": "read",
  "title": "统计行数",
  "description": "统计输入文本中的行数。",
  "agentHint": "需要确认文本行数时使用。",
  "tags": ["文本", "行数"],
  "inputSchema": {
    "type": "object",
    "properties": {
      "input": { "type": "string", "description": "多行文本", "default": "", "examples": ["甲\\n乙"] }
    },
    "required": ["input"],
    "additionalProperties": false
  }
}
```

外部动作默认不向 Agent 开放。用户按动作和读写属性授权，嵌套调用也逐跳检查。正在使用的会话可把 `{"$ref":"实际返回的标识"}` 作为计算动作的文本参数。主进程复查来源、范围和权限后才展开，工具仍接收普通文本。无头窗口按工具 ID 与包哈希复用，空闲 30 秒释放，每次运行都新建隔离帧。不要依赖上次调用的变量。内置 ZIP 工具只额外开放 Git 分支、提交和变更文件名预览，受用户选定源目录和知识空间授权限制。

## window.cwbTool SDK v1 与 v2 共用接口

公开类型见 [ToolSDK 与 ToolActionContext](../src/marketplace-types.ts)。在工具前端项目中可用 `declare global { interface Window { cwbTool: ToolSDK } }` 补充类型。SDK 在 `workbench-tool://<id>/…` 的不透明来源 iframe 内注入。禁止外部网络、远程资源、窗口跳转、任意本机路径和 Node 模块。不要尝试调用 `window.desktop`、读取父页面、直接依赖浏览器持久存储或将日志上传给作者。

| 接口 | 权限与返回值 |
| --- | --- |
| `tool` | 当前工具的 `id`、`name`、`version`、`sdkVersion`、`permissions`。 |
| `theme.get()`、`theme.onChange(fn)` | 读取当前外观和订阅后续变化。快照含 `theme`（`light` 或 `dark`）、`highContrast`、`reduceTransparency`、`reduceMotion`、`variables`。订阅返回取消函数。 |
| `launch.get()`、`launch.onLaunch(fn)` | 读取启动参数。普通打开为 `{}`。订阅会在微任务中首次回调，返回取消函数。 |
| `clipboard.readText()`、`clipboard.writeText(text)` | 须有 `clipboard`。只处理 5 MB 以内文本。工作台仍在保护的秘密不能经此接口读取。 |
| `files.openText(options?)`、`files.openBinary(options?)` | 须有 `file-read`。用户手选一个文件，返回 `{name, text}` 或 `{name, bytes}`，取消返回 `null`。文本采用 UTF-8，二进制返回 `Uint8Array`。 |
| `files.saveText(text, options?)`、`files.saveBinary(bytes, options?)` | 须有 `file-write`。用户选择保存位置，返回 `{name}` 或 `null`。文件上限 10 MB，不能选取资料库内部路径。提示可填 `{name: 'report.txt', extensions: ['txt']}`。 |
| `storage.get(key)`、`set(key, value)`、`remove(key)`、`keys()`、`clear()` | 均属 `storage`，只作用于本 ID。缺失键返回 `null`。值为 JSON，单项最多 128 KB，合计最多 2 MB。普通偏好会随完整备份迁移，请勿保存凭据。 |
| `actions.list(filter?)`、`actions.invoke(id, input)` | 返回授权范围内的动作描述，或执行一次调用。筛选字段可为 `provider`、`providerId`、`mode`、`effect`。权限按下节声明。 |

剪贴板、文件、存储、动作均为异步方法，失败时 Promise 被拒绝。页面初始化可先读取主题，再监听系统变化。工作台在文档根节点设置 `data-cwb-theme`、`data-cwb-contrast`、`data-cwb-motion` 与 `data-cwb-transparency`。后两者取 `normal` 或 `reduce`。语义变量使用 `--cwb-` 前缀，提供 `bg`、`panel`、`surface`、`text`、`secondary`、`muted`、`line`、`accent`、`selected`、`hover`、`danger` 和 `success`。

## 工作台动作与权限

每个包最多声明 32 个动作。动作名在包内唯一，使用小写字母、数字和分隔用连字符。注册后形成 `tool.<工具 ID>.<动作名>` 或 `host.<领域>.<动作名>`。描述包含 `id`、`provider`（`host`、`builtin-tool`、`external-tool`）、`providerId`、`name`、`title`、`description`、`mode`、`effect`、`requiredPermission`、`inputSchema` 和可选 `outputSchema`。

- `headless` 返回 JSON。外部处理器签名是 `(input, ctx) => value | Promise<value>`。`ctx` 只有 `tool`、`storage`、`invoke(id, input)`，不提供剪贴板和文件选择。浏览器上下文按次创建，无头工具动作执行上限 10 秒，超时或退出即销毁。
- `ui` 等待已有编辑保存，再打开目标工具并传递参数，成功返回 `{opened: true}`。接收方使用 `launch`，无需导出同名 JS 处理器。内置页面接收 `launch` 属性。
- `effect` 为 `read` 或 `write`。工作台对主体写动作逐次确认。外部工具的声明不会替代主进程授权。主进程建立真实身份与完整调用链，同一动作不得重复进入，最多 4 层。访问主体、文件或剪贴板时，每个经过的外部工具都要持有所需权限。当调用链包含 `agent` 身份时，无论目标是主体动作还是内置/外部工具动作，均沿整条调用链核验 **Agent 授权策略**（新安装外部工具默认关闭，特定排除的系统与文档不可见），由内置对话触发的所有 `effect: 'write'` 动作在对话流内以待确认卡片人工审批，`mode: 'ui'` 动作转为非抢占式可点击卡片；共享主进程内核预留二期本机 MCP Server 复用同一套授权与确认机制。首版无后台订阅。
- 输入为 JSON 对象，输入输出各最多 2 MB。Schema 支持 `object`、`array`、`string`、`number`、`integer`、`boolean`、`null`，以及 `description`、`enum`、`properties`、`required`、`additionalProperties`、`items`、`minimum`、`maximum`、`minLength`、`maxLength`、`minItems`、`maxItems`。建议显式限制额外字段。

优先声明精确权限，如 `tool:data-format:process`。需要访问同一工具所有动作时，可声明 `tool:data-format:*`。`tools:invoke` 可调用所有工具动作，范围不含主体。每个内置效率工具另有 `tool.<id>.open`，支持对应计算参数的可选子集。

| 内置计算动作 | 参数与结果 |
| --- | --- |
| `tool.config-diff.compare` | `left`、`right`、可选 `mode`（`text`、`json`、`env`）、`ignoreWhitespace`。返回差异行和统计。 |
| `tool.data-format.process` | `input`、可选 `operation`、`path`、`indent`。返回处理后的文本。 |
| `tool.table-data.convert` | `input`、可选 `direction`、`delimiter`、`hasHeader`。返回 `text`、`rows`、`columns`。 |
| `tool.text-transform.transform` | `input`、可选 `operation`、`options`。返回结果和行数、字符数。 |
| `tool.time-cron.inspect` | 可选 `input`、`cron`。返回时间信息和可选的下五次执行时间。 |

| 主体动作 | 独立权限 | 参数与边界 |
| --- | --- | --- |
| `host.search.query` | `host:search:read` | `query`、可选 `limit`。只返回类型、ID、标题和上下文；Agent 调用时受能力开关、敏感排除与锁定作用域约束。 |
| `host.tasks.list`、`host.tasks.get` | `host:tasks:read` | `list` 按 `keyword`、`systemId`、`status`（`open`、`completed`、`all`）、`limit` 返回未删除任务摘要；`get` 按 `id` 读取未删除任务完整正文与标签（本地图片以 `[图片]` 占位）。 |
| `host.documents.list`、`host.documents.get`、`host.documents.outline`、`host.documents.read-section` | `host:documents:read` | 外部工具只获取普通 Markdown 文档原有字段，不扩展到任意文件、目录或解析缓存。目录支持 `keyword`、`systemId`、`limit`。Agent 可另按 `spaceId`、`directory`、`tag`、`mediaKind`、`extension` 过滤，在已授权范围读取带标题、页码、工作表或幻灯片位置的分段。 |
| `host.ledger.systems`、`host.ledger.system-summary` | `host:ledger:read` | 系统列表支持 `keyword`、`limit`。摘要按 `systemId` 仅返回系统结构与账号角色，不含连接详情与用户名，面向外部工具最小化投影。 |
| `host.ledger.system-detail`、`host.ledger.search-assets`、`host.documents.references` | `host:ledger:detail` | 仅面向工作台 Agent（不在外部工具清单权限白名单内）：`system-detail` 返回单系统完整非凭据详情；`search-assets` 按资源类型、地址/IP、端口或用户名跨未排除系统反查共享设施并标明来源系统；`documents.references` 反查文档被哪些服务、部署节点与运维记录引用。严禁暴露 Vault 明文凭据。 |
| `host.guidance.list`、`host.guidance.get` | `host:guidance:read` | 只读查询随应用打包的内置功能操作指引目录与步骤详情。 |
| `host.knowledge.search` | `host:knowledge:read` | 仅面向工作台 Agent（不在外部工具清单权限白名单内）：结构感知分块 + 零 Token 上下文头的混合检索（支持单对象多段召回与可选 `/rerank` 重排，异常静默降级为改进版 RRF）；检索前和返回结果时校验能力、空间与目录授权、敏感排除和锁定作用域。未连接、失联或敏感待审文件不参与。 |
| `host.ui.navigate` | `host:ui:navigate` | `module` 可为 `home`、`tools`、`tasks`、`documents`、`ledger`。后三者可指定 `objectId`。 |
| `host.tasks.create`、`host.documents.create` | `host:tasks:write` 或 `host:documents:write` | 受 `hostWrite` 开关控制，`title` 必填，可附 `markdown` 与 `systemId`。用户核对完整调用链、归属和内容，确认后写入并返回 `{id}`。外部工具不能指定本机目录或扩展名。Agent 新建原生笔记可选授权的 `spaceId`、`directory` 与 `md` 或 `txt`，审批时由用户确认位置。拒绝不写入。 |
| `host.documents.patch`、`host.ledger.link-document`、`host.tasks.append` | `host:documents:edit`、`host:ledger:edit` 或 `host:tasks:edit` | 受独立 `hostEdit` 开关控制并须对话内行级 Diff 逐次审批：`documents.patch` 仅支持可写 Markdown 或 TXT 笔记的局部替换、按节替换与文末追加，提交与撤销均校验 `updatedAt`、相对路径、磁盘修改时间和内容哈希，防止丢失本地图片；`ledger.link-document` 按 ADR 0013 关联本系统或通用文档；`tasks.append` 仅文末追加带时间进展，不改标题或状态。 |
| `host.preferences.upsert` | `host:preferences:write` | 经对话内待确认卡片新增或更新一条透明的**Agent 工作偏好**常用约定条目（限分类、长度与 30 条上限，不存具体系统事实）。 |

列表默认最多返回 30 条，`limit` 范围为 1 至 100。主体动作使用普通字段投影，不开放读取明文凭据的动作。用户自行写入普通正文或标题的敏感信息仍属于文档或任务内容。

工具清单位于当前资料代次的 SQLite 中。`tool-packages/<sha256>.cwbtool` 保存规范包，`tool-runtime/<id>/` 保存运行文件。完整备份只携带被引用的规范包，恢复时重建运行目录。安装升级时切换运行目录和清单，并撤销旧会话。卸载同时清除该 ID 的收藏与偏好。

## 验证

外部工具接入后验证包、动作和沙箱。以下桌面测试默认在本地 Docker 内构建并运行 Electron。虚拟桌面、剪贴板和临时钥匙串均与本机分隔，启动失败不会切换到真实桌面。首次下载依赖和结果目录见[开发与验证](../README.md#开发与验证)。

验证安装版或 macOS 拖拽区时请使用专用机器。只有明确允许使用本机前台时才运行 `npm run test:e2e:desktop`，安装版另将 `CWB_TEST_EXECUTABLE` 指向其可执行文件。AppKit 测试还需命令行开发工具和 `CWB_TEST_NATIVE_MOUSE=1`，只在测试窗口已有焦点时执行。虚拟桌面结果不能代替这项原生确认。

```sh
npm run tools:generate
npm run marketplace:check
npm run typecheck
npm test -- tests/tool-*.test.ts
npm run build
npm run test:e2e -- tests/e2e/tools-and-marketplace.spec.ts
```

工具广场的开发态与 macOS 安装版验证、包体积对比和未验证范围见[工具广场实施记录](../.scratch/tool-marketplace/implementation.md)。

单元测试覆盖工具自动发现、效率工具处理逻辑、旧 Python 产物样例、往返还原、文件保护、分片输入、Git 行为和后台生命周期；桌面测试覆盖五个效率工具及 ZIP 的实际 Electron 操作。

```sh
npm test -- tests/tool-registry.test.ts tests/productivity-tools.test.ts tests/zip-tools.test.ts tests/home.test.ts tests/restore.test.ts
npm run build
npm run test:e2e -- tests/e2e/tools-and-marketplace.spec.ts tests/e2e/workbench-shell.spec.ts
```

双向互通需要在测试环境提供原项目和带 `cryptography` 的 Python。下面的路径应替换为实际位置；这些依赖不进入工作台运行环境。

```sh
ZIP_TOOL_REFERENCE=/path/to/zip-to-txt-transfrom \
ZIP_TOOL_PYTHON=/path/to/python3 \
ZIP_TOOL_LARGE=1 \
npm test -- tests/zip-tools.test.ts
```

`ZIP_TOOL_LARGE=1` 会生成 151 MB 随机文件，验证真实 200 MB 分片的生成、流式粘贴校验及还原，同时检查主线程仍可响应。测试结束清理临时数据。Windows 原生验证情况和本次打包验证结果见[实施记录](../.scratch/tools/implementation.md)。
