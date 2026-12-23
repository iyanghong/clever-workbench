import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { KnowledgeIndexStatus, KnowledgeSearchHit } from '../../src/agent-types';
import { resourceConnectionText } from '../../src/ledger-fields';
import type { GuidanceCatalog } from '../../src/guidance/types';
import type { Store } from '../store';
import type { AgentLocalDb, StoredChunk } from './local-db';
import type { AgentPolicyStore } from './policy';
import { embedProviderTexts, type EmbedCompatibilityMode } from './providers';
import {
  buildAllChunks,
  rankHybridResults,
  stripLocalImages,
  type IndexSourceItem,
} from './rag-core';

const EMBED_BATCH_SIZE = 10;
const DEBOUNCE_MS = 1200;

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
        void worker.terminate();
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

  status(): KnowledgeIndexStatus {
    const counts = this.localDb.knowledgeCounts();
    const cfg = this.policy.get().embedding;
    const activeSig = this.localDb.getMeta('embeddingSig');
    const activeModel = this.localDb.getMeta('embeddingModel');
    const dimsRaw = this.localDb.getMeta('embeddingDims');
    const lastAtRaw = this.localDb.getMeta('lastIndexedAt');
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
    };
  }

  private emit() {
    this.onStatusChanged(this.status());
  }

  private async collectSources(): Promise<IndexSourceItem[]> {
    const settings = this.policy.get();
    const excludedSystems = new Set(settings.excludedSystemIds);
    const excludedDocs = new Set(settings.excludedDocumentIds);
    const snap = this.store.snapshot();
    const items: IndexSourceItem[] = [];

    // 1. Technical documents (respect capabilities + exclusions; skip deleted & image pixels)
    if (settings.capabilities.documentsRead) {
      for (const docSummary of snap.documents) {
        if (docSummary.deletedAt !== null) continue;
        if (excludedDocs.has(docSummary.id)) continue;
        if (docSummary.systemId && excludedSystems.has(docSummary.systemId)) continue;
        const full = this.store.document(docSummary.id);
        items.push({
          kind: 'document',
          objectId: full.id,
          systemId: full.systemId,
          title: full.title || '未命名文档',
          text: stripLocalImages(full.markdown),
          updatedAt: full.updatedAt,
        });
      }
    }

    // 2. Non-secret ledger summaries per system (NEVER Vault secrets!)
    if (settings.capabilities.ledgerDetailRead) {
      const envMap = new Map(snap.environments.map((e) => [e.id, e.name]));
      const resMap = new Map(snap.resources.map((r) => [r.id, r]));
      const docTitles = new Map(
        snap.documents
          .filter(
            (d) =>
              d.deletedAt === null &&
              !excludedDocs.has(d.id) &&
              !(d.systemId && excludedSystems.has(d.systemId)),
          )
          .map((d) => [d.id, d.title]),
      );
      for (const sys of snap.systems) {
        if (excludedSystems.has(sys.id)) continue;
        const lines: string[] = [
          `系统：${sys.name}`,
          sys.url ? `地址：${sys.url}` : '',
          sys.notes ? `说明：${sys.notes}` : '',
        ];
        const envs = snap.environments.filter((e) => e.systemId === sys.id);
        if (envs.length) lines.push(`环境：${envs.map((e) => e.name).join('、')}`);

        for (const svc of snap.services.filter((s) => s.systemId === sys.id)) {
          const docs = (svc.documentIds ?? [])
            .filter((id) => !excludedDocs.has(id))
            .map((id) => docTitles.get(id))
            .filter(Boolean)
            .join('、');
          lines.push(
            `服务：${svc.name}${svc.repository ? ` 仓库:${svc.repository}` : ''}${svc.notes ? ` ${svc.notes}` : ''}${docs ? ` 关联文档:${docs}` : ''}`,
          );
          for (const node of snap.deploymentNodes.filter((n) => n.serviceId === svc.id)) {
            const server = node.serverId ? resMap.get(node.serverId) : undefined;
            const fields = Object.entries(node.fields ?? {})
              .map(([k, v]) => `${k}:${v}`)
              .join(' ');
            lines.push(
              `部署节点：${node.name} 环境:${envMap.get(node.environmentId) ?? ''} 地址:${node.address || server?.address || ''} 端口:${node.port} ${node.notes} ${fields}`,
            );
          }
        }
        for (const res of snap.resources.filter((r) => r.systemId === sys.id)) {
          const conn = resourceConnectionText(res, snap.resources);
          const fields = Object.entries(res.fields)
            .map(([k, v]) => `${k}:${v}`)
            .join(' ');
          lines.push(
            `资源(${res.kind})：${res.name} 地址:${res.address} 端口:${res.port} ${conn} ${fields} ${res.notes}`,
          );
        }
        for (const acc of snap.accessEntries.filter((a) => a.systemId === sys.id)) {
          const urls = acc.addresses.map((a) => `${a.label}:${a.url}`).join(' ');
          lines.push(`访问入口：${acc.name} ${urls} ${acc.notes}`);
        }
        for (const op of snap.operations.filter((o) => o.systemId === sys.id)) {
          lines.push(`运维(${op.kind})：${op.name} 频率:${op.frequency} 状态:${op.status} ${op.notes}`);
        }
        for (const acct of snap.accounts.filter((a) => a.systemId === sys.id)) {
          const kinds = acct.secretKinds.length ? `已存凭据类型:${acct.secretKinds.join(',')}` : '';
          lines.push(`账号：${acct.name} 用户名:${acct.username} ${kinds} ${acct.notes}`);
        }
        items.push({
          kind: 'ledger',
          objectId: sys.id,
          systemId: sys.id,
          title: sys.name,
          text: lines.filter(Boolean).join('\n'),
          updatedAt: sys.updatedAt,
        });
      }
    }

    // 3. Work tasks (non-deleted, respecting system exclusions)
    if (settings.capabilities.tasksRead) {
      for (const taskSummary of snap.tasks) {
        if (taskSummary.deletedAt !== null) continue;
        if (taskSummary.systemId && excludedSystems.has(taskSummary.systemId)) continue;
        const full = this.store.task(taskSummary.id);
        items.push({
          kind: 'task',
          objectId: full.id,
          systemId: full.systemId ?? null,
          title: full.title,
          text: stripLocalImages(full.markdown || full.title),
          updatedAt: full.completedAt ?? full.startedAt,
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
            title: feature.title,
            text,
            updatedAt: 1,
          });
        }
      }
    }

    return items;
  }

  removeExcludedImmediately() {
    const settings = this.policy.get();
    this.localDb.deleteExcludedChunks(settings.excludedSystemIds, settings.excludedDocumentIds);
    this.dirty = true;
    this.emit();
  }

  scheduleIncremental() {
    this.dirty = true;
    this.clearedByUser = false;
    if (this.paused) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.sync({ forceRebuild: false }).catch(() => {});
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

  async sync(options: { forceRebuild?: boolean } = {}): Promise<KnowledgeIndexStatus> {
    if (this.paused && !options.forceRebuild) return this.status();
    if (options.forceRebuild) {
      this.paused = false;
      this.clearedByUser = false;
    }
    this.abort();

    const controller = new AbortController();
    this.activeController = controller;
    const generation = this.store.generation;
    this.state = 'indexing';
    this.error = null;
    this.emit();

    const run = (async () => {
      try {
        if (options.forceRebuild) this.localDb.clearKnowledge();
        const sources = await this.collectSources();
        if (controller.signal.aborted || generation !== this.store.generation) return;

        const chunks = await this.runWorker<StoredChunk[]>(
          { op: 'chunk', items: sources },
          controller.signal,
          () => buildAllChunks(sources),
        );
        if (controller.signal.aborted || generation !== this.store.generation) return;

        this.localDb.replaceChunks(chunks);
        this.dirty = false;

        const embedCfg = this.policy.resolveEmbedding();
        if (embedCfg) {
          const sig = this.embeddingSignature(embedCfg);
          const previousSig = this.localDb.getMeta('embeddingSig');
          if (previousSig && previousSig !== sig) {
            this.localDb.clearVectors();
            this.localDb.setMeta('embeddingDims', null);
          }
          const pending = this.localDb.chunksMissingVectors(embedCfg.model);
          let detectedDims: number | null = null;
          for (let i = 0; i < pending.length; i += EMBED_BATCH_SIZE) {
            if (controller.signal.aborted || generation !== this.store.generation) return;
            const batch = pending.slice(i, i + EMBED_BATCH_SIZE);
            const vectors = await embedProviderTexts(
              {
                protocol: embedCfg.protocol,
                baseUrl: embedCfg.baseUrl,
                apiKey: embedCfg.apiKey,
                model: embedCfg.model,
                texts: batch.map((c) => `${c.title}\n${c.section}\n${c.content}`.trim() || c.title || ' '),
                signal: controller.signal,
                modeHint:
                  this.detectedEmbedMode?.sig === sig ? this.detectedEmbedMode.mode : undefined,
                onModeDetected: (mode) => {
                  this.detectedEmbedMode = { sig, mode };
                },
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
              batch.map((c, idx) => ({ chunkId: c.id, vector: vectors[idx] })),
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

  async search(
    query: string,
    options?: {
      kind?: StoredChunk['kind'];
      systemId?: string;
      limit?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ mode: 'hybrid' | 'keyword'; hits: KnowledgeSearchHit[] }> {
    const cleanQuery = typeof query === 'string' ? query.trim() : '';
    if (!cleanQuery) return { mode: this.status().mode, hits: [] };
    const limit = Math.max(1, Math.min(options?.limit ?? 10, 30));

    // Only refresh text chunks via worker when dirty and neither paused nor explicitly cleared.
    if (!this.paused && !this.clearedByUser && this.dirty) {
      const sources = await this.collectSources();
      const chunks = await this.runWorker<StoredChunk[]>(
        { op: 'chunk', items: sources },
        options?.signal,
        () => buildAllChunks(sources),
      );
      this.localDb.replaceChunks(chunks);
      this.dirty = false;
    }

    const settings = this.policy.get();
    const excludedSystems = new Set(settings.excludedSystemIds);
    const excludedDocs = new Set(settings.excludedDocumentIds);
    if (options?.systemId && excludedSystems.has(options.systemId)) {
      return { mode: this.status().mode, hits: [] };
    }

    const filter = { kind: options?.kind, systemId: options?.systemId };
    const keywordHits = this.localDb
      .searchFts(cleanQuery, filter, limit * 3)
      .filter(
        ({ chunk }) =>
          !(chunk.systemId && excludedSystems.has(chunk.systemId)) &&
          !(chunk.kind === 'document' && excludedDocs.has(chunk.objectId)),
      );

    let vectorQuery: Float32Array | null = null;
    let vectors: Array<{ chunk: StoredChunk; vector: Float32Array }> = [];
    let usedVector = false;

    if (!this.paused) {
      let embedCfg: ReturnType<AgentPolicyStore['resolveEmbedding']> = null;
      try {
        embedCfg = this.policy.resolveEmbedding();
      } catch {
        embedCfg = null;
      }
      if (embedCfg) {
        const storedVectors = this.localDb
          .loadVectorsForSearch(embedCfg.model, filter)
          .filter(
            ({ chunk }) =>
              !(chunk.systemId && excludedSystems.has(chunk.systemId)) &&
              !(chunk.kind === 'document' && excludedDocs.has(chunk.objectId)),
          );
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
            // Gracefully degrade to keyword-only search if embedding endpoint fails during query.
            usedVector = false;
          }
        }
      }
    }

    const hits = await this.runWorker<KnowledgeSearchHit[]>(
      {
        op: 'rank',
        params: { query: cleanQuery, keywordHits, vectorQuery, vectors, limit },
      },
      options?.signal,
      () => rankHybridResults({ query: cleanQuery, keywordHits, vectorQuery, vectors, limit }),
    );
    return { mode: usedVector ? 'hybrid' : 'keyword', hits };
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

  whenIdle(): Promise<void> {
    return this.activePromise ?? Promise.resolve();
  }
}

export function defaultRagWorkerPath(resourcesDir: string) {
  return path.join(resourcesDir, 'agent-rag-worker.cjs');
}
