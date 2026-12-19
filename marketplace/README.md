# Clever Workbench 工具广场

这个目录可用作 Git 仓库子目录，也可以复制到独立仓库的根目录。客户端从 [registry.json](registry.json) 读取列表，按需下载 [packages/](packages/) 中的离线包。

| 工具 | 离线功能 | 可调用动作 |
| --- | --- | --- |
| [编解码与 JWT 解析](tools/jwt-codec/manifest.json) | UTF-8 Base64、Base64URL、URL、Unicode 转换，解析 JWT 声明和时间。只解析内容，不验证签名。 | `decode-jwt`、`base64`、`url`、`open` |
| [正则调试器](tools/regex-tester/manifest.json) | 高亮匹配、捕获组、替换预览、常用表达式。 | `match`、`replace`、`open` |

## 使用

在“工具 → 工具广场 → 管理源”中填写仓库地址、实际分支或标签，以及包含索引的子目录。本项目使用 `master` 分支，子目录填写 `marketplace`，索引放在仓库根目录时留空。测试连接后保存，选择工具并核对权限。只需要离线使用时，直接在“我的工具”中导入单个 `.cwbtool` 即可。

## 维护

1. 为每个工具创建 `tools/<id>/manifest.json` 与 `tools/<id>/dist/`，把预构建网页和可选的无头动作模块放入 `dist/`。公共样式 [shared/tool.css](shared/tool.css) 会复制到每个包。更新版本和 [marketplace.json](marketplace.json) 中的变更说明。
2. 在安装了开发依赖的 Clever Workbench 项目根目录执行下列命令。维护独立仓库时，用 `-- /path/to/catalog` 指向索引所在目录。
3. 检查生成的包和索引，实际试装后将两者一起发布到目标分支。仓库里已通过校验、文件内容也相同的包会原样保留，避免更换压缩器后改变已发布的摘要。不要在索引、包或 Git 地址中写入凭据。

```sh
npm run marketplace:build
npm run marketplace:check
```

完整清单格式、SDK、权限和可运行示例见工作台源码仓库的 [docs/tools.md](../docs/tools.md)。
