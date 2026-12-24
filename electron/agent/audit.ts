import type { KnowledgeAuditItem, KnowledgeAuditReport } from '../../src/agent-types';
import type { Store } from '../store';
import type { AgentPolicyStore } from './policy';
import { stripLocalImages } from './rag-core';

const SHORT_DOC_THRESHOLD = 30;
const LONG_TASK_THRESHOLD = 60;

function normalizeTitleKey(raw: string): string {
  return raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function compactLength(markdown: string): number {
  return stripLocalImages(markdown).replace(/\s+/g, '').length;
}

/**
 * Zero-Token, strictly offline local structural audit of the workbench knowledge base.
 * Automatically skips deleted items and Agent-excluded systems/documents.
 */
export function runLocalKnowledgeAudit(
  store: Store,
  policy: AgentPolicyStore,
): KnowledgeAuditReport {
  const settings = policy.get();
  const excludedSystems = new Set(settings.excludedSystemIds);
  const excludedDocs = new Set(settings.excludedDocumentIds);
  const snap = store.snapshot();

  const visibleSystems = snap.systems.filter((s) => !excludedSystems.has(s.id));
  const sysMap = new Map(visibleSystems.map((s) => [s.id, s]));

  const visibleDocs = snap.documents.filter(
    (d) =>
      d.deletedAt === null &&
      !excludedDocs.has(d.id) &&
      !(d.systemId && excludedSystems.has(d.systemId)),
  );
  const visibleTasks = snap.tasks.filter(
    (t) => t.deletedAt === null && !(t.systemId && excludedSystems.has(t.systemId)),
  );

  // Collect document reference ownership across visible systems
  const svcMap = new Map(snap.services.map((s) => [s.id, s]));
  const referencedDocIds = new Set<string>();
  const systemHasDocRef = new Set<string>();
  for (const svc of snap.services) {
    if (!sysMap.has(svc.systemId)) continue;
    for (const docId of svc.documentIds ?? []) {
      if (excludedDocs.has(docId)) continue;
      referencedDocIds.add(docId);
      systemHasDocRef.add(svc.systemId);
    }
  }
  for (const node of snap.deploymentNodes) {
    const svc = svcMap.get(node.serviceId);
    if (!svc || !sysMap.has(svc.systemId)) continue;
    for (const docId of node.documentIds ?? []) {
      if (excludedDocs.has(docId)) continue;
      referencedDocIds.add(docId);
      systemHasDocRef.add(svc.systemId);
    }
  }
  for (const op of snap.operations) {
    if (!sysMap.has(op.systemId) || !op.documentId || excludedDocs.has(op.documentId)) continue;
    referencedDocIds.add(op.documentId);
    systemHasDocRef.add(op.systemId);
  }

  const systemOwnedDocCount = new Map<string, number>();
  const systemDocTitleNorms = new Map<string, string[]>();
  for (const d of visibleDocs) {
    if (d.systemId) {
      systemOwnedDocCount.set(d.systemId, (systemOwnedDocCount.get(d.systemId) ?? 0) + 1);
      const list = systemDocTitleNorms.get(d.systemId) ?? [];
      list.push(normalizeTitleKey(d.title));
      systemDocTitleNorms.set(d.systemId, list);
    }
  }

  const items: KnowledgeAuditItem[] = [];

  // 1 & 2. System-level checks: missing operations/backup strategies, missing documents/doc refs
  for (const sys of visibleSystems) {
    const ops = snap.operations.filter((o) => o.systemId === sys.id);
    const hasBackup = ops.some((o) => o.kind === 'backup');
    if (ops.length === 0) {
      items.push({
        id: `missing_ops:${sys.id}`,
        category: 'missing_operations',
        severity: 'medium',
        title: `系统「${sys.name}」尚未登记运维清单`,
        description: '该系统目前没有运行作业或备份策略记录，建议补齐关键运维与备份安排。',
        target: {
          kind: 'system',
          id: sys.id,
          title: sys.name,
          systemId: sys.id,
          systemName: sys.name,
        },
        suggestedAction: 'open',
      });
    } else if (!hasBackup) {
      items.push({
        id: `missing_backup:${sys.id}`,
        category: 'missing_operations',
        severity: 'medium',
        title: `系统「${sys.name}」缺少备份策略`,
        description: `该系统已登记 ${ops.length} 项运行作业，但尚未记录数据备份策略与恢复验证安排。`,
        target: {
          kind: 'system',
          id: sys.id,
          title: sys.name,
          systemId: sys.id,
          systemName: sys.name,
        },
        suggestedAction: 'open',
      });
    }

    const ownedDocs = systemOwnedDocCount.get(sys.id) ?? 0;
    if (ownedDocs === 0 && !systemHasDocRef.has(sys.id)) {
      items.push({
        id: `missing_docs:${sys.id}`,
        category: 'missing_documents',
        severity: 'medium',
        title: `系统「${sys.name}」尚无知识文档与文档引用`,
        description: '该系统既没有归属的系统文档，也没有任何服务、部署节点或运维记录引用通用手册。',
        target: {
          kind: 'system',
          id: sys.id,
          title: sys.name,
          systemId: sys.id,
          systemName: sys.name,
        },
        suggestedAction: 'ai_audit',
      });
    }
  }

  // 3 & 4. Document-level checks: orphan general docs, empty/very short docs, duplicate titles
  const linkedSpaces = new Set(snap.knowledgeSpaces?.filter((s) => s.ready).map((s) => s.id));
  const docsByTitle = new Map<string, typeof visibleDocs>();
  for (const docSummary of visibleDocs) {
    const key = normalizeTitleKey(docSummary.title || '');
    if (key) {
      const list = docsByTitle.get(key) ?? [];
      list.push(docSummary);
      docsByTitle.set(key, list);
    }

    const full = docSummary;
    const title = full.title || '未命名文档';
    const sysName = full.systemId ? sysMap.get(full.systemId)?.name : undefined;
    const report = (
      category: KnowledgeAuditItem['category'],
      severity: KnowledgeAuditItem['severity'],
      issue: string,
      description: string,
      suggestedAction: KnowledgeAuditItem['suggestedAction'] = 'open',
    ) => {
      items.push({
        id: category + ':' + full.id,
        category,
        severity,
        title: `「${title}」${issue}`,
        description,
        target: {
          kind: 'document',
          id: full.id,
          title,
          systemId: full.systemId,
          systemName: sysName,
        },
        suggestedAction,
      });
    };
    if (full.spaceId) {
      if (full.missingAt || !linkedSpaces.has(full.spaceId)) {
        report(
          'missing_file',
          'high',
          '无法连接原文件',
          linkedSpaces.has(full.spaceId)
            ? '请重新定位文件或检查引用后解除关联。'
            : '请重新绑定该知识空间的本地目录。',
        );
        continue;
      }
      if (full.sensitivityStatus === 'pending-review')
        report(
          'sensitive_file',
          'high',
          '疑似含有凭据',
          '外发已暂停。请在本机核对原文件，决定放行或排除。',
        );
      if (
        full.scanSuspected &&
        full.contentHash &&
        store.knowledge.cache.summary(full.id, full.contentHash)?.parserKind === 'pure-js'
      )
        report(
          'unenhanced_scan',
          'medium',
          '疑似为扫描件或图片',
          '可使用已配置的增强解析器提取可检索文字。',
          full.sensitivityStatus === 'pending-review' ? 'open' : 'enhance',
        );
      const missing = [
        ...(!full.systemId ? ['系统归属'] : []),
        ...(!full.tags?.length ? ['标签'] : []),
      ];
      if (missing.length)
        report(
          'missing_metadata',
          'low',
          '缺少' + missing.join('和'),
          '按需补充分类，通用文档可保留无系统归属。',
        );
    }

    if (full.systemId === null && !referencedDocIds.has(full.id)) {
      items.push({
        id: `orphan_doc:${full.id}`,
        category: 'orphan_general_docs',
        severity: 'low',
        title: `通用文档「${title}」尚未被任何系统关联`,
        description:
          '该文档未归属特定系统，也未被任何服务、部署节点或运维记录引用，建议确认归属或建立文档引用。',
        target: { kind: 'document', id: full.id, title, systemId: null },
        suggestedAction: 'open',
      });
    }

    if (full.spaceId && full.mediaKind !== 'note') continue;
    if (full.fileSize !== undefined && full.fileSize > 256 * 1024) continue;
    const note = store.document(full.id);
    if (note.fileError) continue;
    const bodyLen = compactLength(note.markdown);
    if (bodyLen < SHORT_DOC_THRESHOLD) {
      items.push({
        id: `short_doc:${full.id}`,
        category: 'empty_or_duplicate_docs',
        severity: 'low',
        title: `知识文档「${title}」正文内容为空或过短`,
        description:
          bodyLen === 0
            ? '该文档目前没有正文内容，建议补充完整或清理空草稿。'
            : `该文档正文仅 ${bodyLen} 字，可能尚未整理完成。`,
        target: {
          kind: 'document',
          id: full.id,
          title,
          systemId: full.systemId,
          ...(sysName ? { systemName: sysName } : {}),
        },
        suggestedAction: 'open',
      });
    }
  }

  for (const [, dupDocs] of docsByTitle) {
    if (dupDocs.length < 2) continue;
    for (const doc of dupDocs) {
      const title = doc.title || '未命名文档';
      const sysName = doc.systemId ? sysMap.get(doc.systemId)?.name : undefined;
      items.push({
        id: `dup_doc:${doc.id}`,
        category: 'empty_or_duplicate_docs',
        severity: 'medium',
        title: `发现疑似重名知识文档「${title}」`,
        description: `工作台内存在 ${dupDocs.length} 篇同名文档，建议核对是否重复记录或合并维护。`,
        target: {
          kind: 'document',
          id: doc.id,
          title,
          systemId: doc.systemId,
          ...(sysName ? { systemName: sysName } : {}),
        },
        suggestedAction: 'ai_audit',
      });
    }
  }

  // 5. Completed long tasks that appear uncaptured into system documentation
  const allDocTitles = visibleDocs.map((d) => normalizeTitleKey(d.title));
  for (const taskSummary of visibleTasks) {
    if (taskSummary.completedAt === null) continue;
    const full = store.task(taskSummary.id);
    if (compactLength(full.markdown) < LONG_TASK_THRESHOLD) continue;

    const normTaskTitle = normalizeTitleKey(full.title);
    const candidateTitles = full.systemId
      ? (systemDocTitleNorms.get(full.systemId) ?? [])
      : allDocTitles;
    const hasSimilarDoc = candidateTitles.some(
      (dt) =>
        dt &&
        normTaskTitle &&
        (dt.includes(normTaskTitle) || normTaskTitle.includes(dt)),
    );
    if (!hasSimilarDoc) {
      const sysName = full.systemId ? sysMap.get(full.systemId)?.name : undefined;
      items.push({
        id: `uncaptured_task:${full.id}`,
        category: 'uncaptured_completed_tasks',
        severity: 'low',
        title: `已完结任务「${full.title}」疑似尚未沉淀为知识文档`,
        description: sysName
          ? `该任务包含较详细的排查正文，所属系统「${sysName}」下尚未发现相近标题文档，可一键沉淀复用。`
          : '该任务包含较详细的排查正文，尚未发现相近标题的知识文档，可一键沉淀复用。',
        target: {
          kind: 'task',
          id: full.id,
          title: full.title,
          systemId: full.systemId ?? null,
          ...(sysName ? { systemName: sysName } : {}),
        },
        suggestedAction: 'capture_doc',
      });
    }
  }

  const severityOrder = { high: 0, medium: 1, low: 2 } as const;
  items.sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);

  return {
    generatedAt: Date.now(),
    scanned: {
      systems: visibleSystems.length,
      documents: visibleDocs.length,
      tasks: visibleTasks.length,
    },
    items,
  };
}
