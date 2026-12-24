import { useEffect, useState } from 'react';
import { Button, Select, Tag } from 'antd';
import { ArrowClockwiseIcon, ArrowUpRightIcon, SparkleIcon, XIcon } from '@phosphor-icons/react';
import type {
  AgentPageContext,
  KnowledgeAuditCategory,
  KnowledgeAuditItem,
  KnowledgeAuditReport,
} from '../../agent-types';
import type { Snapshot } from '../../types';
import { cleanIpcError } from '../../shared/ipc-error';

const categoryLabels: Record<KnowledgeAuditCategory, string> = {
  missing_file: '失联文档',
  sensitive_file: '敏感待审',
  unenhanced_scan: '待增强解析',
  missing_metadata: '缺少归属或标签',
  missing_operations: '运维/备份缺口',
  missing_documents: '缺少文档',
  orphan_general_docs: '孤立通用文档',
  empty_or_duplicate_docs: '空文档/重名',
  uncaptured_completed_tasks: '待沉淀任务',
};

const severityColor: Record<KnowledgeAuditItem['severity'], string> = {
  high: 'red',
  medium: 'orange',
  low: 'default',
};

export function buildDeepAuditPrompt(targets: AgentPageContext[]): string {
  const names = targets
    .map(
      (t) =>
        `${t.kind === 'system' ? '系统' : t.kind === 'document' ? '知识文档' : '工作任务'}「${t.title}」`,
    )
    .join('、');
  return [
    `请对已挂载的 ${names} 执行一次深度语义知识库体检：`,
    '1. 先读取相关知识文档正文与最新技术台账详情（如有缺失设施可按需核对），严禁编造信息。',
    '2. 重点核查：① 文档中的 IP、端口、仓库或访问地址是否与最新台账冲突/过时；② 文档中的运维命令或 SQL 是否存在逻辑写反或高风险缺陷；③ 多篇文档之间是否存在步骤矛盾或重复维护。',
    '3. 按【高风险与冲突 → 建议修订项 → 建议补齐项】输出简洁清单，每项附上站内引用 [[ref:编号]]，并告诉我可直接对哪篇文档发起受控局部修订或新建核查任务（请先输出体检清单，等我指示后再提交写审批）。',
  ].join('\n');
}

export function buildTaskCapturePrompt(task: AgentPageContext, systemName?: string): string {
  return [
    `请将已挂载的工作任务「${task.title}」${systemName ? `（所属系统：${systemName}）` : ''}沉淀为可复用的原生笔记：`,
    '1. 先调用 host.tasks.get 读取该任务完整正文，再用 host.knowledge.search / host.documents.list 检查是否已有主题相近的现有知识文档。',
    '2. 若已有相近文档，优先通过 host.documents.patch 发起受控局部修订/追加；若无相近文档，通过 host.documents.create 提议新建结构清晰的知识文档（含现象、根因、处理步骤、验证与回滚要点）。',
    '3. 若适合挂接到对应服务或部署节点，可顺带提议 host.ledger.link-document 建立文档引用。全部写入均通过待确认卡片交由我审批。',
  ].join('\n');
}

export function AgentAuditDrawer({
  snapshot,
  excludedSystemIds,
  excludedDocumentIds,
  canRead,
  disabled,
  onClose,
  onOpenTarget,
  onLaunchDeepAudit,
  onLaunchTaskCapture,
}: {
  snapshot: Snapshot | null;
  excludedSystemIds: string[];
  excludedDocumentIds: string[];
  canRead: (target: AgentPageContext) => boolean;
  disabled: boolean;
  onClose: () => void;
  onOpenTarget: (target: AgentPageContext) => void;
  onLaunchDeepAudit: (targets: AgentPageContext[], prompt: string) => void;
  onLaunchTaskCapture: (task: AgentPageContext, prompt: string) => void;
}) {
  const [report, setReport] = useState<KnowledgeAuditReport | null>(null);
  const [enhancing, setEnhancing] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedSystemId, setSelectedSystemId] = useState<string | undefined>(undefined);
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);

  async function runScan() {
    setLoading(true);
    setError('');
    try {
      setReport(await window.desktop.agent.runLocalAudit());
    } catch (cause) {
      setError(cleanIpcError(cause));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void runScan();
  }, []);

  const excludedSys = new Set(excludedSystemIds);
  const excludedDoc = new Set(excludedDocumentIds);

  const visibleSystems = (snapshot?.systems ?? []).filter((s) => !excludedSys.has(s.id));
  const visibleDocs = (snapshot?.documents ?? []).filter(
    (d) =>
      d.deletedAt === null &&
      !excludedDoc.has(d.id) &&
      canRead({ kind: 'document', id: d.id, title: d.title }) &&
      !(d.systemId && excludedSys.has(d.systemId)),
  );

  function triggerCustomDeepAudit() {
    const targets: AgentPageContext[] = [];
    if (selectedSystemId) {
      const sys = visibleSystems.find((s) => s.id === selectedSystemId);
      if (sys) targets.push({ kind: 'system', id: sys.id, title: sys.name });
    }
    for (const did of selectedDocIds.slice(0, 5)) {
      const doc = visibleDocs.find((d) => d.id === did);
      if (doc) targets.push({ kind: 'document', id: doc.id, title: doc.title || '未命名文档' });
    }
    if (!targets.length) return;
    onLaunchDeepAudit(targets, buildDeepAuditPrompt(targets));
  }

  return (
    <section className="agent-audit-drawer" aria-label="知识库体检">
      <div className="agent-audit-header">
        <div>
          <strong>知识库体检</strong>
          {report && (
            <small>
              本地扫描（零 Token）：{report.scanned.systems} 系统 · {report.scanned.documents} 文档
              · {report.scanned.tasks} 任务 · {report.items.length} 项建议
            </small>
          )}
        </div>
        <div style={{ display: 'flex', gap: 4 }}>
          <Button
            size="small"
            type="text"
            aria-label="重新执行本地体检"
            loading={loading}
            icon={<ArrowClockwiseIcon size={14} />}
            onClick={() => void runScan()}
          >
            重扫
          </Button>
          <Button
            size="small"
            type="text"
            aria-label="关闭知识体检"
            icon={<XIcon size={14} />}
            onClick={onClose}
          />
        </div>
      </div>

      {error && (
        <span className="error-text" role="alert">
          {error}
        </span>
      )}

      <div className="agent-audit-deep-box">
        <small>按需 AI 深度语义核查（选定 1 个系统或 1–5 篇文档，对照最新台账核查过期地址、高风险脚本与内容矛盾）：</small>
        <div className="agent-audit-pickers">
          <Select
            size="small"
            allowClear
            showSearch
            optionFilterProp="label"
            aria-label="选择体检系统"
            placeholder="选择 1 个系统（可选）"
            style={{ width: '100%' }}
            value={selectedSystemId}
            onChange={(val) => setSelectedSystemId(val)}
            options={visibleSystems.map((s) => ({ value: s.id, label: s.name }))}
          />
          <Select
            size="small"
            mode="multiple"
            maxCount={5}
            allowClear
            showSearch
            optionFilterProp="label"
            aria-label="选择体检文档"
            placeholder="或选择 1–5 篇知识文档（可选）"
            style={{ width: '100%' }}
            value={selectedDocIds}
            onChange={(vals) => setSelectedDocIds(vals.slice(0, 5))}
            options={visibleDocs.map((d) => ({ value: d.id, label: d.title || '未命名文档' }))}
          />
          <Button
            size="small"
            type="primary"
            icon={<SparkleIcon size={13} />}
            disabled={disabled || (!selectedSystemId && !selectedDocIds.length)}
            onClick={triggerCustomDeepAudit}
          >
            发起 AI 深度核查
          </Button>
        </div>
      </div>

      <div className="agent-audit-list">
        {!report ? (
          <small className="agent-composer-hint">正在扫描工作台结构…</small>
        ) : !report.items.length ? (
          <small className="agent-composer-hint">
            本地结构规则体检未发现明显缺口，知识库结构整洁。
          </small>
        ) : (
          report.items.map((item) => (
            <div key={item.id} className="agent-audit-item">
              <div className="agent-audit-item-top">
                <Tag color={severityColor[item.severity]}>{categoryLabels[item.category]}</Tag>
                <strong>{item.title}</strong>
              </div>
              <small>{item.description}</small>
              <div className="agent-audit-item-actions">
                <Button
                  size="small"
                  type="text"
                  icon={<ArrowUpRightIcon size={13} />}
                  onClick={() => onOpenTarget(item.target)}
                >
                  {item.category === 'missing_file'
                    ? '检查文件'
                    : item.category === 'sensitive_file'
                      ? '前往审核'
                      : '打开'}
                </Button>
                {item.suggestedAction === 'enhance' && (
                  <Button
                    size="small"
                    disabled={!!enhancing}
                    loading={enhancing === item.target.id}
                    onClick={async () => {
                      setError('');
                      setEnhancing(item.target.id);
                      try {
                        await window.desktop.knowledge.enhance(item.target.id);
                        await runScan();
                      } catch (cause) {
                        setError(cleanIpcError(cause));
                      } finally {
                        setEnhancing('');
                      }
                    }}
                  >
                    增强解析
                  </Button>
                )}
                {item.suggestedAction === 'capture_doc' && (
                  <Button
                    size="small"
                    disabled={disabled}
                    onClick={() =>
                      onLaunchTaskCapture(
                        item.target,
                        buildTaskCapturePrompt(item.target, item.target.systemName),
                      )
                    }
                  >
                    沉淀为文档
                  </Button>
                )}
                {item.suggestedAction === 'ai_audit' && canRead(item.target) && (
                  <Button
                    size="small"
                    disabled={disabled}
                    icon={<SparkleIcon size={13} />}
                    onClick={() =>
                      onLaunchDeepAudit([item.target], buildDeepAuditPrompt([item.target]))
                    }
                  >
                    深度核查
                  </Button>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
