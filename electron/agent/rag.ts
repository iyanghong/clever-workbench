import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  isRemoteEndpointUrl,
  type KnowledgeIndexStatus,
  type KnowledgeSearchHit,
} from '../../src/agent-types';
import { resourceConnectionText } from '../../src/ledger-fields';
import type { GuidanceCatalog } from '../../src/guidance/types';
import type { Store } from '../store';
import type { AgentLocalDb, StoredChunk } from './local-db';
import type { AgentPolicyStore } from './policy';
import {
  embedProviderTexts,
  type EmbedCompatibilityMode,
  type EmbedRateGate,
} from './providers';
import {
  buildAllChunks,
  CURRENT_CHUNK_SCHEMA_VERSION,
  extractSnippet,
  rankHybridCandidates,
  rankHybridResults,
  stripLocalImages,
  type IndexSourceItem,
  type RankedChunkCandidate,
} from './rag-core';

const EMBED_BATCH_SIZE = 10;
const DEBOUNCE_MS = 1200;

function formatDateTag(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 1_000_000_000) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class KnowledgeIndex {
  private paused = false;
  private clearedByUser = false;
  private dirty = true;
  private state: KnowledgeIndexStatus['state'] = 'idle';
  private error: string | null = null;
  private activeController: AbortController | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private activePromise: Promise<void> | null = null;
  private activeTestController: AbortController | null = null;
  private terminating = new Set<Promise<unknown>>();
  private detectedEmbedMode: { sig: string; mode: EmbedCompatibilityMode } | null = null;

  constructor(
    private store: Store,
    private localDb: AgentLocalDb,
    private policy: AgentPolicyStore,
    private getGuidance: () => Promise<GuidanceCatalog | null>,
    private send: typeof fetch = fetch,
    private onStatusChanged: (status: KnowledgeIndexStatus) => void = () => {},
    private workerScript?: string,
  ) {}

  private runWorker<T>(workerData: unknown, signal?: AbortSignal, fallback?: () => T): Promise<T> {
    if (!this.workerScript || !fs.existsSync(this.workerScript)) {
      return Promise.resolve(fallback!());
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('索引任务已中止。'));
      const worker = new Worker(this.workerScript!, {
        workerData,
        resourceLimits: { maxOldGenerationSizeMb: 128 },
      });
      let finished = false;
      const done = (err?: Error, val?: T) => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener('abort', onAbort);
        const stopping = worker.terminate().catch(() => {});
        this.terminating.add(stopping);
        void stopping.finally(() => this.terminating.delete(stopping));
        if (err) reject(err);
        else resolve(val!);
      };
      const onAbort = () => done(new Error('索引任务已中止。'));
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.once('message', (msg) =>
        done(msg?.error ? new Error(String(msg.error)) : undefined, msg?.value as T),
      );
      worker.once('error', () => done(new Error('索引计算工作线程失败。')));
      worker.once('exit', () => done(new Error('索引计算工作线程已终止。')));
    });
  }

  private embeddingSignature(cfg: {
    source: string;
    baseUrl: string;
    model: string;
  }): string {
    return `${cfg.source}|${cfg.baseUrl}|${cfg.model}`;
  }

  private hasLegacyChunkSchema(): boolean {
    const stored = this.localDb.getMeta('chunkSchemaVersion');
    if (stored === String(CURRENT_CHUNK_SCHEMA_VERSION)) return false;
    const counts = this.localDb.knowledgeCounts();
    return counts.chunkCount > 0 || stored !== null;
  }

  status(): KnowledgeIndexStatus {
    const counts = this.localDb.knowledgeCounts();
    const cfg = this.policy.get().embedding;
    const activeSig = this.localDb.getMeta('embeddingSig');
    const activeModel = this.localDb.getMeta('embeddingModel');
    const dimsRaw = this.localDb.getMeta('embeddingDims');
    const lastAtRaw = this.localDb.getMeta('lastIndexedAt');
    const storedSchema = Number(
      this.localDb.getMeta('chunkSchemaVersion') ?? CURRENT_CHUNK_SCHEMA_VERSION,
    );
    const rebuildFlag = this.localDb.getMeta('needsVectorRebuild');
    const needsVectorRebuild = Boolean(cfg.enabled && (rebuildFlag || this.hasLegacyChunkSchema()));

    let expectedSig: string | null = null;
    try {
      const resolved = this.policy.resolveEmbedding();
      expectedSig = resolved ? this.embeddingSignature(resolved) : null;
    } catch {
      expectedSig = null;
    }
    const hybridReady =
      cfg.enabled &&
      !this.paused &&
      !needsVectorRebuild &&
      Boolean(cfg.model) &&
      counts.vectorCount > 0 &&
      activeModel === cfg.model &&
      (!expectedSig || activeSig === expectedSig);
    return {
      mode: hybridReady ? 'hybrid' : 'keyword',
      state: this.paused ? 'paused' : this.state,
      chunkCount: counts.chunkCount,
      vectorCount: counts.vectorCount,
      documentCount: counts.documentCount,
      embeddingModel: cfg.enabled ? cfg.model || null : null,
      dimensions: dimsRaw ? Number(dimsRaw) : null,
      lastIndexedAt: lastAtRaw ? Number(lastAtRaw) : null,
      error: this.error,
      chunkSchemaVersion: Number.isFinite(storedSchema)
        ? storedSchema
        : CURRENT_CHUNK_SCHEMA_VERSION,
      needsVectorRebuild,
      rebuildReason: needsVectorRebuild
        ? '索引分块结构已升级，点击一键重算向量（重算前自动使用关键词检索）。'
        : null,
    };
  }

  private emit() {
    this.onStatusChanged(this.status());
  }

  private async collectSources(): Promise<IndexSourceItem[]> {
    if (!this.store.knowledge.options.workerFile) await this.store.knowledge.parsePending();
    const settings = this.policy.get();
    const excludedSystems = new Set(settings.excludedSystemIds);
    const snap = this.store.snapshot();
    const items: IndexSourceItem[] = [];

    const sysMap = new Map(snap.systems.map((s) => [s.id, s]));
    const envMap = new Map(snap.environments.map((e) => [e.id, e.name]));
    const resMap = new Map(snap.resources.map((r) => [r.id, r]));
    const svcMap = new Map(snap.services.map((s) => [s.id, s]));
    const tagMap = new Map((snap.taskTags ?? []).map((t) => [t.id, t.name]));
    const scopeMap = new Map(snap.scopes.map((s) => [`${s.kind}:${s.ownerId}`, s]));

    const scopeSummary = (kind: string, ownerId: string, fallbackEnvId?: string | null) => {
      const s = scopeMap.get(`${kind}:${ownerId}`);
      const envIds = s ? s.environmentIds : fallbackEnvId ? [fallbackEnvId] : [];
      const envs = envIds.map((eid) => envMap.get(eid) ?? eid).filter(Boolean);
      const tags = s?.tags ?? [];
      const parts: string[] = [];
      if (envs.length) parts.push(`环境：${envs.join('、')}`);
      if (tags.length) parts.push(`标签：${tags.join('、')}`);
      return parts.join(' | ');
    };

    // Build reverse document reference labels (excluding excluded systems)
    const docRefMap = new Map<string, string[]>();
    const addDocRef = (docId: string, label: string) => {
      const list = docRefMap.get(docId) ?? [];
      if (!list.includes(label)) list.push(label);
      docRefMap.set(docId, list);
    };
    for (const svc of snap.services) {
      if (excludedSystems.has(svc.systemId)) continue;
      const sysName = sysMap.get(svc.systemId)?.name ?? '';
      for (const did of svc.documentIds ?? []) {
        addDocRef(did, sysName ? `${sysName}/${svc.name}` : svc.name);
      }
    }
    for (const node of snap.deploymentNodes) {
      const svc = svcMap.get(node.serviceId);
      if (!svc || excludedSystems.has(svc.systemId)) continue;
      const sysName = sysMap.get(svc.systemId)?.name ?? '';
      for (const did of node.documentIds ?? []) {
        addDocRef(did, sysName ? `${sysName}/${svc.name}/${node.name}` : node.name);
      }
    }
    for (const op of snap.operations) {
      if (excludedSystems.has(op.systemId) || !op.documentId) continue;
      const sysName = sysMap.get(op.systemId)?.name ?? '';
      addDocRef(op.documentId, sysName ? `${sysName}/运维:${op.name}` : `运维:${op.name}`);
    }

    // File-derived values live exclusively on removable document chunks. In particular,
    // ledger vectors must never retain a linked title once its directory is revoked.
    if (settings.capabilities.documentsRead) {
      const spaces = new Map(snap.knowledgeSpaces?.map((s) => [s.id, s.name]));
      for (const doc of snap.documents) {
        if (
          !doc.spaceId ||
          !doc.relativePath ||
          !doc.contentHash ||
          doc.deletedAt !== null ||
          this.policy.isDocumentExcluded(doc.id, doc.systemId, settings)
        )
          continue;
        const parsed = this.store.knowledge.cache.get(doc.id, doc.contentHash);
        const systemName = doc.systemId ? sysMap.get(doc.systemId)?.name : undefined;
        const refs = docRefMap.get(doc.id) ?? [];
        const header = [
          '类型：知识文档 · ' + doc.extension?.toUpperCase(),
          '知识空间：' + spaces.get(doc.spaceId),
          '路径：' + doc.relativePath,
          doc.tags?.length ? '标签：' + doc.tags.join('、') : '',
          systemName ? '所属系统：' + systemName : '归属：通用文档',
          doc.environmentId ? '环境：' + envMap.get(doc.environmentId) : '',
          doc.resourceId ? '资源：' + resMap.get(doc.resourceId)?.name : '',
          refs.length ? '被引用：' + refs.slice(0, 6).join('、') : '',
          '更新：' + formatDateTag(doc.updatedAt),
        ]
          .filter(Boolean)
          .join(' | ')
          .replace(/[\r\n]/g, ' ')
          .slice(0, 800);
        const base = {
          kind: 'document' as const,
          objectId: doc.id,
          systemId: doc.systemId,
          systemName,
          sourceHash: doc.contentHash,
          title: doc.title || '未命名文档',
          updatedAt: doc.updatedAt,
        };
        if (!parsed) {
          const original = this.store.document(doc.id);
          if (original.contentHash === doc.contentHash && !original.fileError)
            items.push({ ...base, contextHeader: header, text: original.markdown });
          continue;
        }
        for (const [i, part] of parsed.sections.entries()) {
          const locator = part.locator;
          items.push({
            ...base,
            subId: 'part-' + i,
            contextHeader: header + ' | 位置：' + locator.label,
            locator,
            text: part.text + (part.notes ? '\n\n讲稿\n' + part.notes : ''),
          });
        }
        if (!parsed.sections.length)
          items.push({ ...base, contextHeader: header, text: parsed.markdown });
      }
    }
    if (settings.capabilities.ledgerDetailRead) {
      for (const sys of snap.systems) {
        if (excludedSystems.has(sys.id)) continue;
        const dateTag = formatDateTag(sys.updatedAt);
        const envs = snap.environments.filter((e) => e.systemId === sys.id);

        // 2a. System overview
        const overviewLines = [
          `系统：${sys.name}`,
          sys.url ? `地址：${sys.url}` : '',
          sys.notes ? `说明：${sys.notes}` : '',
          envs.length ? `环境：${envs.map((e) => e.name).join('、')}` : '',
        ].filter(Boolean);
        items.push({
          kind: 'ledger',
          objectId: sys.id,
          subId: 'overview',
          systemId: sys.id,
          systemName: sys.name,
          contextHeader: [
            '类型：系统台账概览',
            `所属系统：${sys.name}`,
            dateTag ? `更新：${dateTag}` : '',
          ]
            .filter(Boolean)
            .join(' | '),
          title: `${sys.name} · 系统概览`,
          text: overviewLines.join('\n'),
          updatedAt: sys.updatedAt,
        });

        // 2b. Services & their deployment nodes
        for (const svc of snap.services.filter((s) => s.systemId === sys.id)) {
          const svcLines = [
            `服务：${svc.name}`,
            svc.repository ? `仓库：${svc.repository}` : '',
            svc.notes ? `说明：${svc.notes}` : '',
          ].filter(Boolean);
          const nodes = snap.deploymentNodes.filter((n) => n.serviceId === svc.id);
          for (const node of nodes) {
            const server = node.serverId ? resMap.get(node.serverId) : undefined;
            const fields = Object.entries(node.fields ?? {})
              .map(([k, v]) => `${k}:${v}`)
              .join(' ');
            svcLines.push(
              `部署节点：${node.name} 环境:${envMap.get(node.environmentId) ?? ''} 地址:${node.address || server?.address || ''} 端口:${node.port} ${node.notes} ${fields}`.trim(),
            );
          }
          const scopeText = scopeSummary('service', svc.id);
          items.push({
            kind: 'ledger',
            objectId: sys.id,
            subId: `service:${svc.id}`,
            systemId: sys.id,
            systemName: sys.name,
            contextHeader: [
              '类型：服务与部署节点',
              `所属系统：${sys.name}`,
              scopeText,
              dateTag ? `更新：${dateTag}` : '',
            ]
              .filter(Boolean)
              .join(' | '),
            title: `${sys.name} · 服务 ${svc.name}`,
            text: svcLines.join('\n'),
            updatedAt: sys.updatedAt,
          });
        }

        // 2c. Resources (databases, redis, servers, middleware, etc.)
        for (const res of snap.resources.filter((r) => r.systemId === sys.id)) {
          const conn = resourceConnectionText(res, snap.resources);
          const fields = Object.entries(res.fields)
            .map(([k, v]) => `${k}:${v}`)
            .join(' ');
          const resLines = [
            `资源(${res.kind})：${res.name}`,
            res.address ? `地址：${res.address}` : '',
            res.port ? `端口：${res.port}` : '',
            conn ? `连接：${conn}` : '',
            fields ? `字段：${fields}` : '',
            res.notes ? `说明：${res.notes}` : '',
          ].filter(Boolean);
          const scopeText = scopeSummary('resource', res.id, res.environmentId);
          items.push({
            kind: 'ledger',
            objectId: sys.id,
            subId: `resource:${res.id}`,
            systemId: sys.id,
            systemName: sys.name,
            contextHeader: [
              `类型：台账资源(${res.kind})`,
              `所属系统：${sys.name}`,
              scopeText,
              dateTag ? `更新：${dateTag}` : '',
            ]
              .filter(Boolean)
              .join(' | '),
            title: `${sys.name} · ${res.name}`,
            text: resLines.join('\n'),
            updatedAt: sys.updatedAt,
          });
        }

        // 2d. Access entries
        for (const acc of snap.accessEntries.filter((a) => a.systemId === sys.id)) {
          const urls = acc.addresses.map((a) => `${a.label}:${a.url}`).join('\n');
          const scopeText = scopeSummary('access', acc.id, acc.environmentId);
          items.push({
            kind: 'ledger',
            objectId: sys.id,
            subId: `access:${acc.id}`,
            systemId: sys.id,
            systemName: sys.name,
            contextHeader: [
              '类型：访问入口',
              `所属系统：${sys.name}`,
              scopeText,
              dateTag ? `更新：${dateTag}` : '',
            ]
              .filter(Boolean)
              .join(' | '),
            title: `${sys.name} · 访问入口 ${acc.name}`,
            text: [`访问入口：${acc.name}`, urls, acc.notes ? `说明：${acc.notes}` : '']
              .filter(Boolean)
              .join('\n'),
            updatedAt: sys.updatedAt,
          });
        }

        // 2e. Operations (jobs & backup strategies)
        for (const op of snap.operations.filter((o) => o.systemId === sys.id)) {
          const scopeText = scopeSummary('operation', op.id, op.environmentId);
          const fields = Object.entries(op.fields ?? {})
            .map(([k, v]) => `${k}:${v}`)
            .join(' ');
          items.push({
            kind: 'ledger',
            objectId: sys.id,
            subId: `operation:${op.id}`,
            systemId: sys.id,
            systemName: sys.name,
            contextHeader: [
              `类型：运维清单(${op.kind})`,
              `所属系统：${sys.name}`,
              scopeText,
              dateTag ? `更新：${dateTag}` : '',
            ]
              .filter(Boolean)
              .join(' | '),
            title: `${sys.name} · 运维 ${op.name}`,
            text: [
              `运维(${op.kind})：${op.name}`,
              op.frequency ? `频率：${op.frequency}` : '',
              op.status ? `状态：${op.status}` : '',
              fields ? `字段：${fields}` : '',
              op.notes ? `说明：${op.notes}` : '',
            ]
              .filter(Boolean)
              .join('\n'),
            updatedAt: sys.updatedAt,
          });
        }

        // 2f. Non-secret account directory (strictly NO Vault plaintext!)
        const accounts = snap.accounts.filter((a) => a.systemId === sys.id);
        if (accounts.length) {
          const acctLines = accounts.map((acct) => {
            const kinds = acct.secretKinds.length
              ? `已存凭据类型:${acct.secretKinds.join(',')}`
              : '';
            const ownerRes = acct.resourceId ? resMap.get(acct.resourceId)?.name : '';
            const ownerEnv = acct.environmentId ? envMap.get(acct.environmentId) : '';
            return [
              `账号：${acct.name}`,
              acct.username ? `用户名:${acct.username}` : '',
              ownerRes ? `所属资源:${ownerRes}` : '',
              ownerEnv ? `环境:${ownerEnv}` : '',
              kinds,
              acct.notes,
            ]
              .filter(Boolean)
              .join(' ');
          });
          items.push({
            kind: 'ledger',
            objectId: sys.id,
            subId: 'accounts',
            systemId: sys.id,
            systemName: sys.name,
            contextHeader: [
              '类型：非凭据账号目录',
              `所属系统：${sys.name}`,
              dateTag ? `更新：${dateTag}` : '',
            ]
              .filter(Boolean)
              .join(' | '),
            title: `${sys.name} · 账号目录`,
            text: acctLines.join('\n'),
            updatedAt: sys.updatedAt,
          });
        }
      }
    }

    // 3. Work tasks (non-deleted, respecting system exclusions)
    if (settings.capabilities.tasksRead) {
      for (const taskSummary of snap.tasks) {
        if (taskSummary.deletedAt !== null) continue;
        if (taskSummary.systemId && excludedSystems.has(taskSummary.systemId)) continue;
        const full = this.store.task(taskSummary.id);
        const sysName = full.systemId ? sysMap.get(full.systemId)?.name : undefined;
        const tags = (full.tagIds ?? []).map((id) => tagMap.get(id)).filter(Boolean);
        const updatedAt = full.completedAt ?? full.startedAt;
        const headerParts = [
          '类型：工作任务',
          sysName ? `所属系统：${sysName}` : '未关联系统',
          full.completedAt !== null ? '状态：已完成' : '状态：进行中',
          tags.length ? `标签：${tags.join('、')}` : '',
          formatDateTag(updatedAt) ? `时间：${formatDateTag(updatedAt)}` : '',
        ].filter(Boolean);
        items.push({
          kind: 'task',
          objectId: full.id,
          systemId: full.systemId ?? null,
          systemName: sysName,
          contextHeader: headerParts.join(' | '),
          title: full.title,
          text: stripLocalImages(full.markdown || full.title),
          updatedAt,
        });
      }
    }

    // 4. Built-in operation guidance
    if (settings.capabilities.guidanceRead) {
      const catalog = await this.getGuidance().catch(() => null);
      if (catalog) {
        for (const feature of catalog.features) {
          const text = [
            feature.purpose,
            feature.entry?.label ? `入口：${feature.entry.label}` : '',
            ...(feature.prerequisites?.items ?? []),
            ...feature.steps.map((s) => `${s.title}：${s.action}（预期：${s.expectedResult}）`),
            feature.completion,
            ...(feature.faq?.items ?? []).map((q) => `问：${q.question} 答：${q.answer}`),
          ]
            .filter(Boolean)
            .join('\n');
          items.push({
            kind: 'guidance',
            objectId: feature.id,
            systemId: null,
            contextHeader: '类型：工作台内置操作指引',
            title: feature.title,
            text,
            updatedAt: 1,
          });
        }
      }
    }

    return items;
  }

  removeExcludedImmediately(documentsOnly = false) {
    const settings = this.policy.get();
    const denied = this.localDb
      .indexedDocuments()
      .filter(
        ({ objectId, sourceHash }) =>
          !sourceHash || this.policy.isDocumentExcluded(objectId, null, settings, sourceHash),
      )
      .map((row) => row.objectId);
    if (documentsOnly && !denied.length) return;
    this.abort();
    this.localDb.deleteExcludedChunks(settings.excludedSystemIds, denied);
    this.dirty = true;
    this.emit();
  }

  scheduleIncremental(options?: { allowCloudReembed?: boolean }) {
    this.dirty = true;
    this.clearedByUser = false;
    if (this.paused) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.sync({
        forceRebuild: false,
        allowCloudReembed: options?.allowCloudReembed,
      }).catch(() => {});
    }, DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }

  abort() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.activeController?.abort();
    this.activeController = null;
    this.activeTestController?.abort();
    this.activeTestController = null;
    if (this.state === 'indexing') this.state = 'idle';
  }

  pause(paused: boolean): KnowledgeIndexStatus {
    this.paused = paused;
    if (paused) this.abort();
    this.emit();
    if (!paused) this.scheduleIncremental();
    return this.status();
  }

  clear(): KnowledgeIndexStatus {
    this.abort();
    this.clearedByUser = true;
    this.dirty = false;
    this.localDb.clearKnowledge();
    this.error = null;
    this.state = 'idle';
    this.emit();
    return this.status();
  }

  resetGenerationState() {
    this.abort();
    this.paused = false;
    this.clearedByUser = false;
    this.dirty = true;
    this.error = null;
    this.state = 'idle';
  }

  /**
   * Called on startup or generation switch when upgrading from an older chunk schema:
   * - Always rebuilds local text + FTS5 index for free.
   * - Auto-recomputes vectors if local Ollama/loopback Embedding is enabled.
   * - Never silently calls paid cloud Embedding; instead flags `needsVectorRebuild` for one-click rebuild.
   */
  async ensureSchemaUpgraded(): Promise<KnowledgeIndexStatus> {
    if (this.activePromise || this.paused || !this.hasLegacyChunkSchema()) return this.status();
    const isRemote = this.policy.isConfiguredEmbeddingRemote();
    const cfg = this.policy.get().embedding;
    // For cloud embedding or disabled embedding: rebuild local text/FTS5 fast synchronously;
    // for local Ollama: rebuild text/FTS5 fast now, then schedule vector recomputation in background so agent-state never stalls!
    if (cfg.enabled && !isRemote) {
      const generation = this.store.generation;
      this.localDb.clearVectors();
      const sources = await this.collectSources();
      if (generation !== this.store.generation) return this.status();
      const chunks = await this.runWorker<StoredChunk[]>(
        { op: 'chunk', items: sources },
        undefined,
        () => buildAllChunks(sources),
      );
      if (generation !== this.store.generation) return this.status();
      this.localDb.replaceChunks(chunks);
      this.localDb.setMeta('chunkSchemaVersion', String(CURRENT_CHUNK_SCHEMA_VERSION));
      this.localDb.setMeta('needsVectorRebuild', null);
      this.dirty = false;
      this.emit();
      this.scheduleIncremental({ allowCloudReembed: false });
      return this.status();
    }
    return this.sync({ forceRebuild: false, allowCloudReembed: false });
  }

  async sync(
    options: { forceRebuild?: boolean; allowCloudReembed?: boolean; resume?: boolean } = {},
  ): Promise<KnowledgeIndexStatus> {
    if (this.paused && !options.forceRebuild && !options.resume) return this.status();
    if (options.forceRebuild || options.resume) {
      this.paused = false;
      this.clearedByUser = false;
    }
    this.abort();

    const controller = new AbortController();
    this.activeController = controller;
    const generation = this.store.generation;
    const isSchemaUpgrade = this.hasLegacyChunkSchema();
    this.state = 'indexing';
    this.error = null;
    this.emit();

    const run = (async () => {
      try {
        if (options.forceRebuild) {
          this.localDb.clearKnowledge();
        } else if (isSchemaUpgrade) {
          // Stale vectors from old naive chunking cannot match new entity/structured chunk IDs.
          this.localDb.clearVectors();
        }

        const sources = await this.collectSources();
        if (controller.signal.aborted || generation !== this.store.generation) return;

        const chunks = await this.runWorker<StoredChunk[]>(
          { op: 'chunk', items: sources },
          controller.signal,
          () => buildAllChunks(sources),
        );
        if (controller.signal.aborted || generation !== this.store.generation) return;

        // A scan or a mount change can finish while the chunk worker is running.
        const visible = new Map<string, boolean>();
        this.localDb.replaceChunks(
          chunks.filter((chunk) => {
            if (chunk.kind !== 'document') return true;
            if (!visible.has(chunk.objectId)) visible.set(chunk.objectId, this.isVisible(chunk));
            return visible.get(chunk.objectId);
          }),
        );
        this.localDb.setMeta('chunkSchemaVersion', String(CURRENT_CHUNK_SCHEMA_VERSION));
        this.dirty = false;

        // Check remote-cloud deferral BEFORE calling resolveEmbedding() (which may require Vault unlock)!
        const rawEmbedCfg = this.policy.get().embedding;
        const isRemoteEmbed = this.policy.isConfiguredEmbeddingRemote();
        const alreadyNeedsRebuild = Boolean(this.localDb.getMeta('needsVectorRebuild'));
        if (
          rawEmbedCfg.enabled &&
          !options.forceRebuild &&
          !options.allowCloudReembed &&
          isRemoteEmbed &&
          (isSchemaUpgrade || alreadyNeedsRebuild)
        ) {
          this.localDb.clearVectors();
          this.localDb.setMeta('needsVectorRebuild', 'chunk-schema-upgrade');
          this.localDb.setMeta('lastIndexedAt', String(Date.now()));
          this.state = 'idle';
          this.error = null;
          this.emit();
          return;
        }

        const embedCfg = this.policy.resolveEmbedding();
        if (embedCfg) {
          this.localDb.setMeta('needsVectorRebuild', null);
          const sig = this.embeddingSignature(embedCfg);
          const previousSig = this.localDb.getMeta('embeddingSig');
          if (previousSig && previousSig !== sig) {
            this.localDb.clearVectors();
            this.localDb.setMeta('embeddingDims', null);
          }
          const pending = this.localDb.chunksMissingVectors(embedCfg.model);
          let detectedDims: number | null = null;
          const rateGate: EmbedRateGate = {
            nextAllowedAt: 0,
            cooldownUntil: 0,
            extraIntervalMs: 0,
          };
          for (let i = 0; i < pending.length; ) {
            if (controller.signal.aborted || generation !== this.store.generation) return;
            const activeMode =
              this.detectedEmbedMode?.sig === sig ? this.detectedEmbedMode.mode : undefined;
            const batchSize =
              activeMode && activeMode !== 'standard' ? 5 : EMBED_BATCH_SIZE;
            const batch = pending.slice(i, i + batchSize).filter((c) => this.isVisible(c));
            i += batchSize;
            if (!batch.length) continue;
            const vectors = await embedProviderTexts(
              {
                protocol: embedCfg.protocol,
                baseUrl: embedCfg.baseUrl,
                apiKey: embedCfg.apiKey,
                model: embedCfg.model,
                texts: batch.map((c) => `${c.title}\n${c.section}\n${c.content}`.trim() || c.title || ' '),
                signal: controller.signal,
                modeHint: activeMode,
                onModeDetected: (mode) => {
                  this.detectedEmbedMode = { sig, mode };
                },
                rateGate,
              },
              this.send,
            );
            if (controller.signal.aborted || generation !== this.store.generation) return;
            if (vectors.length && detectedDims === null) {
              detectedDims = vectors[0].length;
              this.localDb.clearVectorsExceptModel(embedCfg.model, detectedDims);
            }
            this.localDb.saveVectors(
              embedCfg.model,
              batch.flatMap((c, idx) =>
                this.isVisible(c) ? [{ chunkId: c.id, vector: vectors[idx] }] : [],
              ),
            );
            this.localDb.setMeta('embeddingSig', sig);
            this.localDb.setMeta('embeddingModel', embedCfg.model);
            if (detectedDims !== null) this.localDb.setMeta('embeddingDims', String(detectedDims));
            this.emit();
          }
          if (!pending.length) {
            this.localDb.setMeta('embeddingSig', sig);
            this.localDb.setMeta('embeddingModel', embedCfg.model);
          }
        } else {
          this.localDb.setMeta('needsVectorRebuild', null);
          this.localDb.setMeta('embeddingSig', null);
          this.localDb.setMeta('embeddingModel', null);
          this.localDb.setMeta('embeddingDims', null);
        }

        if (controller.signal.aborted || generation !== this.store.generation) return;
        this.localDb.setMeta('lastIndexedAt', String(Date.now()));
        this.state = 'idle';
        this.error = null;
        this.emit();
      } catch (cause) {
        if (controller.signal.aborted || generation !== this.store.generation) return;
        this.state = 'error';
        this.error = cause instanceof Error ? cause.message : '知识索引更新失败。';
        this.emit();
      } finally {
        if (this.activeController === controller) this.activeController = null;
      }
    })();

    this.activePromise = run;
    await run;
    if (this.activePromise === run) this.activePromise = null;
    return this.status();
  }

  private isVisible(chunk: StoredChunk) {
    if (chunk.kind === 'document')
      return (
        !!chunk.sourceHash &&
        !this.policy.isDocumentExcluded(chunk.objectId, chunk.systemId, undefined, chunk.sourceHash)
      );
    return !chunk.systemId || !this.policy.isSystemExcluded(chunk.systemId);
  }

  async search(
    query: string,
    options?: {
      kind?: StoredChunk['kind'];
      systemId?: string;
      focusSystemIds?: string[];
      allowedChunkFilter?: (chunk: StoredChunk) => boolean;
      limit?: number;
      maxPerObject?: number;
      signal?: AbortSignal;
      rerank?: (
        query: string,
        candidates: RankedChunkCandidate[],
        limit: number,
        signal?: AbortSignal,
      ) => Promise<RankedChunkCandidate[] | null>;
    },
  ): Promise<{ mode: 'hybrid' | 'keyword'; hits: KnowledgeSearchHit[] }> {
    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    if (!cleanQuery) return { mode: this.status().mode, hits: [] };
    const limit = Math.max(1, Math.min(options?.limit ?? 10, 30));

    // Refresh local text chunks for free when dirty or upgrading chunk schema (never triggers paid cloud embedding).
    const generation = this.store.generation;
    const legacySchema = this.hasLegacyChunkSchema();
    if (!this.paused && !this.clearedByUser && (this.dirty || legacySchema)) {
      const rawEmbed = this.policy.get().embedding;
      const isRemote = this.policy.isConfiguredEmbeddingRemote();
      const sources = await this.collectSources();
      if (generation !== this.store.generation) return { mode: 'keyword', hits: [] };
      const chunks = await this.runWorker<StoredChunk[]>(
        { op: 'chunk', items: sources },
        options?.signal,
        () => buildAllChunks(sources),
      );
      if (generation !== this.store.generation) return { mode: 'keyword', hits: [] };
      if (legacySchema) {
        this.localDb.clearVectors();
        if (rawEmbed.enabled && isRemote) {
          this.localDb.setMeta('needsVectorRebuild', 'chunk-schema-upgrade');
        }
      }
      this.localDb.replaceChunks(chunks);
      this.localDb.setMeta('chunkSchemaVersion', String(CURRENT_CHUNK_SCHEMA_VERSION));
      this.dirty = false;
      if (legacySchema) {
        this.emit();
        if (rawEmbed.enabled && !isRemote) {
          this.scheduleIncremental({ allowCloudReembed: false });
        }
      }
    }

    const settings = this.policy.get();
    const excludedSystems = new Set(settings.excludedSystemIds);
    const excludedDocs = new Set(settings.excludedDocumentIds);
    if (options?.systemId && excludedSystems.has(options.systemId)) {
      return { mode: this.status().mode, hits: [] };
    }

    const filter = { kind: options?.kind, systemId: options?.systemId };
    const allowChunk = (chunk: StoredChunk) =>
      !(chunk.systemId && excludedSystems.has(chunk.systemId)) &&
      !(
        chunk.kind === 'document' &&
        (excludedDocs.has(chunk.objectId) ||
          !chunk.sourceHash ||
          this.policy.isDocumentExcluded(
            chunk.objectId,
            chunk.systemId,
            settings,
            chunk.sourceHash,
          ))
      ) &&
      (!options?.allowedChunkFilter || options.allowedChunkFilter(chunk));

    const keywordHits = this.localDb
      .searchFts(cleanQuery, filter, Math.max(limit * 4, 40))
      .filter(({ chunk }) => allowChunk(chunk));

    let vectorQuery: Float32Array | null = null;
    let vectors: Array<{ chunk: StoredChunk; vector: Float32Array }> = [];
    let usedVector = false;
    const pendingRebuild = Boolean(this.localDb.getMeta('needsVectorRebuild'));

    if (!this.paused && !pendingRebuild) {
      let embedCfg: ReturnType<AgentPolicyStore['resolveEmbedding']> = null;
      try {
        embedCfg = this.policy.resolveEmbedding();
      } catch {
        embedCfg = null;
      }
      if (embedCfg) {
        const storedVectors = this.localDb
          .loadVectorsForSearch(embedCfg.model, filter)
          .filter(({ chunk }) => allowChunk(chunk));
        if (storedVectors.length) {
          try {
            const sig = this.embeddingSignature(embedCfg);
            const [qVec] = await embedProviderTexts(
              {
                protocol: embedCfg.protocol,
                baseUrl: embedCfg.baseUrl,
                apiKey: embedCfg.apiKey,
                model: embedCfg.model,
                texts: [cleanQuery],
                signal: options?.signal ?? AbortSignal.timeout(30_000),
                modeHint:
                  this.detectedEmbedMode?.sig === sig ? this.detectedEmbedMode.mode : undefined,
                onModeDetected: (mode) => {
                  this.detectedEmbedMode = { sig, mode };
                },
              },
              this.send,
            );
            if (qVec) {
              vectorQuery = qVec;
              vectors = storedVectors;
              usedVector = true;
            }
          } catch {
            usedVector = false;
          }
        }
      }
    }

    const systemNames = Object.fromEntries(
      this.store.snapshot().systems.map((s) => [s.id, s.name]),
    );
    const candidateLimit = options?.rerank ? Math.max(limit * 2, 20) : limit;
    const rankParams = {
      query: cleanQuery,
      keywordHits,
      vectorQuery,
      vectors,
      limit: candidateLimit,
      maxPerObject: options?.maxPerObject ?? 3,
      focusSystemIds: options?.focusSystemIds,
      now: Date.now(),
      systemNames,
    };

    if (options?.rerank) {
      const ranked = await this.runWorker<RankedChunkCandidate[]>(
        { op: 'rank-candidates', params: rankParams },
        options?.signal,
        () => rankHybridCandidates(rankParams),
      );
      const candidates = ranked.filter(
        (item) => generation === this.store.generation && this.isVisible(item.chunk),
      );
      let finalCandidates = candidates.slice(0, limit);
      if (candidates.length > 1) {
        try {
          const reranked = await options.rerank(cleanQuery, candidates, limit, options.signal);
          if (reranked && reranked.length) finalCandidates = reranked.slice(0, limit);
        } catch {
          // Gracefully degrade to improved local hybrid scoring on any reranker error.
        }
      }
      const hits: KnowledgeSearchHit[] = finalCandidates
        .filter((item) => generation === this.store.generation && this.isVisible(item.chunk))
        .map((item) => ({
          kind: item.chunk.kind,
          objectId: item.chunk.objectId,
          systemId: item.chunk.systemId,
          ...(item.chunk.systemId && systemNames[item.chunk.systemId]
            ? { systemName: systemNames[item.chunk.systemId] }
            : {}),
          title: item.chunk.title,
          ...(item.chunk.locatorJson ? { locator: JSON.parse(item.chunk.locatorJson) } : {}),
          ...(item.chunk.section ? { section: item.chunk.section } : {}),
          snippet: extractSnippet(item.chunk.content, cleanQuery),
          score: Number(item.score.toFixed(6)),
          matchMode: item.matchMode,
          updatedAt: item.chunk.updatedAt,
        }));
      return { mode: usedVector ? 'hybrid' : 'keyword', hits };
    }

    const hits = await this.runWorker<KnowledgeSearchHit[]>(
      { op: 'rank', params: rankParams },
      options?.signal,
      () => rankHybridResults(rankParams),
    );
    return {
      mode: usedVector ? 'hybrid' : 'keyword',
      hits:
        generation !== this.store.generation
          ? []
          : hits.filter((hit) =>
              hit.kind === 'document'
                ? !this.policy.isDocumentExcluded(hit.objectId, hit.systemId)
                : !this.policy.isSystemExcluded(hit.systemId),
            ),
    };
  }

  async testEmbedding(draft: Parameters<AgentPolicyStore['resolveEmbedding']>[0]) {
    const cfg = this.policy.resolveEmbedding(draft);
    if (!cfg) throw new Error('请填写有效的 Embedding 服务与模型。');
    const controller = new AbortController();
    this.activeTestController = controller;
    const started = Date.now();
    try {
      const [vec] = await embedProviderTexts(
        {
          protocol: cfg.protocol,
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model,
          texts: ['Clever Workbench 向量连通测试'],
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
        },
        this.send,
      );
      return { dimensions: vec.length, latencyMs: Date.now() - started };
    } finally {
      if (this.activeTestController === controller) this.activeTestController = null;
    }
  }

  async whenIdle(): Promise<void> {
    const active = this.activePromise;
    if (active) {
      await Promise.race([
        active.catch(() => {}),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5000);
          timer.unref?.();
        }),
      ]);
    }
    if (this.terminating.size) {
      await Promise.race([
        Promise.allSettled([...this.terminating]),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          timer.unref?.();
        }),
      ]);
    }
  }
}

export function defaultRagWorkerPath(resourcesDir: string) {
  return path.join(resourcesDir, 'agent-rag-worker.cjs');
}
