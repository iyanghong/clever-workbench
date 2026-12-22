# 06: 解耦 Embedding 配置与混合知识索引（RAG + 关键词降级）

**What to build:** 上线与对话模型解耦的 **Embedding 配置**与零原生依赖的混合**知识索引**（关键词全文索引 + 向量语义召回融合排序），覆盖普通工作台资料并严格尊重敏感排除，未配置或暂停 Embedding 时自动降级为关键词检索不阻塞对话。

**Blocked by:** 04: 细粒度台账详情、文档分段、操作指引与敏感对象排除

**Status:** ready-for-human

- [x] 在设置页提供独立于对话模型的 **Embedding 配置**：支持复用已配置的 OpenAI 兼容服务、单独指定 Embedding 服务或选用本机 Ollama Embedding，填写向量模型并测试可用性；开启云端 Embedding 索引前必须展示明确外发提示并经用户确认。
- [x] 在同代次独立本机数据库中建立**知识索引**表结构（来源分块表、SQLite 原生 FTS5 虚拟表、与模型和维度绑定的 Float32 二进制向量 BLOB），全程零原生 C++ 依赖；更换 Embedding 模型或维度时自动清理失效向量并触发重建。
- [x] 实现后台防抖增量索引 worker：资料保存或变更后增量切分**技术文档**（按标题/段落，跳过图片像素）、**技术台账**非凭据摘要、**工作任务**与内置**操作指引**，严格跳过已删除与敏感排除对象；支持在设置页查看索引状态与条数，并提供一键暂停、全量重建与清空索引，应用退出或切换资料代次时干净中止。
- [x] 升级面向 Agent 的检索动作为混合检索（并行 FTS5 关键词召回与内存 Float32 余弦相似度向量召回，采用倒数排名融合排序并支持按对象类型与系统过滤，返回带定位片段与归属的紧凑结果）；当未配置或暂停 Embedding 时自动无缝降级为关键词与结构化检索，并在对话面板标明当前检索模式。
- [x] 通过 Vitest（注入模拟 Embedding HTTP 传输）验证混合融合排序、精确词与语义召回、排除对象绝不入库与不外发、无 Embedding 降级、换模型重建与取消中止。

## 依据与验证

依据 [父规格](../spec.md) 与 [任务拆分](../task-breakdown.md)，覆盖用户故事 20–24。

## Comments

- 2026-12-22：依据规格通过 `$to-tickets` 创建。
- 2026-12-23：已完成解耦 Embedding、`host:knowledge:read` 权限隔离、FTS5 + Float32 RRF 混合检索、`agent-rag-worker.cjs` 打包及 Vitest 验收（`tests/agent-knowledge.test.ts` 4/4 通过，含中文自然句召回、排除即清与变更 URL 不泄露已存密钥），详情见 [implementation.md](../implementation.md)。
