# 旧格式完整备份

`legacy-v9.cwb` 在本次凭据格式调整前，由原有 `CWBK0001` 导出流程生成。资料库版本为 9，包含一个系统、测试环境、账号、秘密及工作任务；新增计划字段和任务标签表不在此样本中。

- 恢复密码：`fixture-legacy-backup-password`。
- 示例秘密：`fixture-legacy-secret`，仅为测试值。
- SHA-256：`b781aa2cc92fccf17b931a5b0a467ecf79be95621cb3cf1eadf6b6fda647926d`。

此文件用于验证真实旧产物的读取与迁移，不应由新格式实现重新生成后冒充旧样本。

## 知识库迁移样本

以下加密备份由对应历史提交中的 Store、Vault 与 Backups 在独立空目录生成，使用合成的「示例系统」、一份带 1 像素 PNG 的「部署说明」和一个引用它的服务。恢复密码均为 `kb-migration-fixture-only`。每次回归直接读取这两份旧产物。

| 文件 | 生成代码的提交 | SHA-256 |
| --- | --- | --- |
| `knowledge-v14.cwb` | `fd7d946e6e1d612e881d32b411f9340d7e8dce4c` | `81194c9f746cee92c07768e7ce68593e28ca9b19585a6c1f5daad0310bedc17b` |
| `knowledge-v15.cwb` | `f5c3e391cc1272e9d6101b076b443c32fbd97ed3` | `f89a4cd94365d981c07d84b97efdfe9847ead6dd5ac233de0b93896bfbd4227f` |

## Agent 协议迁移样本

在各历史提交的空资料目录使用当时的 Store、Vault 与 Backups 创建一个合成系统「版本迁移验证16」或「版本迁移验证17」，恢复密码为 `kb-migration-fixture-only`。此两份备份用来验证新增能力字段缺失时仍能恢复。

| 文件 | 生成代码的提交 | SHA-256 |
| --- | --- | --- |
| `agent-v16.cwb` | `bbc32a184e5dcbdb202d96e4af7184719fbb2dbe` | `8c5d8f1206d1c622b0d13002a518c6da3989451e79a23b3e98080f0111b7eeb4` |
| `agent-v17.cwb` | `f5f9642b86890569d35160a4a69ed08d1c22dafd` | `7a45f9512ff985e8a2b754269ceb76efcd96408a0cb8bd32d112c1e5a60324b1` |
