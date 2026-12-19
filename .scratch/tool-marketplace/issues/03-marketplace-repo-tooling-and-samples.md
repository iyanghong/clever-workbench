# 03: 工具广场仓库协议、维护脚手架与官方样例工具

**What to build:** 定义并实现标准化 Git 工具广场的 `registry.json` 校验与构建脚手架，在当前仓库建立 `marketplace/` 官方目录并交付 2 个可运行的实用纯前端样例工具（`jwt-codec`、`regex-tester`）。

**Blocked by:** 01

**Status:** ready-for-human

- [x] 定义 `registry.json`（`schemaVersion: 1`）共享类型与严格校验器：支持工具元数据、版本、`sdkVersion`、`minAppVersion`、`permissions`、`actions` 摘要、`package`（相对路径禁越界，兼容 `https://` 外链且禁明文 `http://`）、`sha256`、`size`、`updatedAt`、`changelog`，拒绝重复 ID 与非法字段。
- [x] 在 `scripts/` 实现广场维护脚本并接入 `package.json`（`npm run marketplace:build`、`npm run marketplace:check`），支持通过参数指定任意广场目录（默认本仓库 `marketplace/`），复用任务 01 的 `.cwbtool` 校验契约：
  - 将 `tools/<id>/` 构建打包为 `packages/<id>-<version>.cwbtool`（含预构建静态产物与 `dist/actions.js`）。
  - 自动计算每个包的 `sha256` 与字节数，生成规范排序的 `registry.json`。
  - `marketplace:check` 校验 `registry.json` 与实际 `.cwbtool` 文件的哈希、体积上限及包内 `manifest.json`（`id`、`version`、`sdkVersion`、`permissions`、`actions`）完全一致，任意篡改或不一致以非零码报错。
- [x] 在当前仓库 `marketplace/tools/jwt-codec/` 实现“编解码与 JWT 解析”样例工具：
  - 支持离线 Base64 / Base64URL / URL 编解码、Unicode 转义、JWT Header/Payload 解析与过期时间状态展示。
  - 遵循 `window.cwbTool` SDK v1（适配 `--cwb-*` 主题变量、剪贴板复制、隔离偏好存储），提供 `dist/actions.js` 暴露 `decode-jwt`、`base64`、`url` 无头动作及 `open` 界面动作。
- [x] 在当前仓库 `marketplace/tools/regex-tester/` 实现“正则调试器”样例工具：
  - 支持实时高亮匹配、捕获组列表、标志位切换（`g/i/m/s/u`）、替换预览与常用运维正则模板（IP、端口、日志行、邮箱等）。
  - 遵循 `window.cwbTool` SDK v1，提供 `dist/actions.js` 暴露 `match`、`replace` 无头动作及 `open` 界面动作。
- [x] 运行 `marketplace:build` 与 `marketplace:check` 产出 `marketplace/packages/*.cwbtool` 与 `marketplace/registry.json`；补齐 Vitest 契约测试与 Electron 导入验证，证明两款样例工具均可直接导入并在断网沙箱中流畅运行、适配深浅主题，且脚手架可对临时外部广场目录复用。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)。

规格用户故事：13、15。

测试边界：Vitest 验证 `marketplace:build`/`marketplace:check` 对正常与篡改/越界/重名夹具的判定，以及两款工具纯计算逻辑；Electron 测试验证两款打出的 `.cwbtool` 真实导入与断网运行（跨工具/主体互调按钮在任务 07 接通并验收）。

## Comments

- 2026-12-19：依据规格通过 `$to-tickets` 创建，等待前置任务 01 完成后实施。
- 2026-12-19 实施完成。已生成两个 1.0.0 离线包与索引。两款工具、临时独立仓库构建、篡改拒绝和实际离线运行均已验证。详见[实施与验证记录](../implementation.md)。
