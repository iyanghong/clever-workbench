import type { JSONContent } from '@tiptap/core';
import {
  isRemoteEndpointUrl,
  type AgentAPI,
  type AgentEmbeddingDraft,
  type AgentEvent,
  type AgentPageContext,
  type AgentRerankerDraft,
  type AgentSession,
  type AgentSessionSummary,
  type AgentSettings,
  type AgentSettingsPatch,
  type AgentState,
  type KnowledgeAuditReport,
  type KnowledgeIndexStatus,
  type ModelProvider,
  type ModelProviderDraft,
  type ModelProviderTestResult,
} from '../../src/agent-types';
import type { GuidanceCatalog } from '../../src/guidance/types';
import type { Store } from '../store';
import type { Vault } from '../vault';
import type { ActionBroker, ActionRegistry } from '../marketplace/actions';
import { hostCaller } from '../marketplace/actions';
import type { ActionUI } from '../marketplace/action-ui';
import type { AgentExecutionScope, HostActions } from '../marketplace/host-actions';
import { builtinActions } from '../tools/actions.generated';
import { AgentLocalDb } from './local-db';
import { runLocalKnowledgeAudit } from './audit';
import { AgentOrchestrator, type OrchestratorOptions } from './orchestrator';
import { AgentPolicyStore } from './policy';
import { ModelProviderStore, rerankProviderDocuments } from './providers';
import { defaultRagWorkerPath, KnowledgeIndex } from './rag';

import {
  spaceContext,
  directoryAllowed,
  matchesDirectory,
  writableTargets,
  type NoteTarget,
} from '../../src/knowledge-types';
import { validRelative } from '../knowledge/files';
import { EnhancedParser } from '../knowledge/enhanced';
import { LocalMcp, mcpAgent, type Device } from './mcp';
export type AgentServiceDependencies = {
  mcpDevice?: Device;
  imports?: () => import('../ledger-import').LocalLedgerImports;
  raster?: (url: string, page: number, signal: AbortSignal) => Promise<Uint8Array>;
  onProgress?: (progress: import('../../src/knowledge-types').ParseProgress) => void;
  store: Store;
  vault: Vault;
  registry: ActionRegistry;
  broker: ActionBroker;
  ui: ActionUI;
  hostActions: HostActions;
  flushRenderer?: () => Promise<void>;
  getGuidance: () => Promise<GuidanceCatalog | null>;
  parseMarkdown?: (markdown: string) => Promise<JSONContent>;
  sendFetch?: typeof fetch;
  onEvent?: (event: AgentEvent) => void;
  guardConfigWrite?: () => void;
  resourcesDir?: string;
  orchestratorOptions?: OrchestratorOptions;
};

type RegisterIpc = (channel: string, handler: (...args: any[]) => unknown) => void;

const BUILTIN_TOOL_IDS = new Set(builtinActions.map((t) => t.id));
const CHAT_AGENT_ID = 'workbench-chat';

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 128)
    throw new Error(`${label}无效。`);
  return value.trim();
}

function validatePageContext(raw: unknown): AgentPageContext | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('页面上下文参数无效。');
  const obj = raw as Record<string, unknown>;
  if (!['system', 'document', 'task', 'space', 'directory'].includes(String(obj.kind)))
    throw new Error('页面上下文类型无效。');
  const id =
    obj.kind === 'directory' && typeof obj.id === 'string' && obj.id.length <= 4200
      ? obj.id
      : requireId(obj.id, '页面对象标识');
  if (obj.kind === 'space' || obj.kind === 'directory') {
    const value = spaceContext(id);
    if (!value.spaceId || (obj.kind === 'space' && value.directory))
      throw Error('知识空间标识无效。');
    if (obj.kind === 'directory') validRelative(value.directory);
  }
  if (typeof obj.title !== 'string' || obj.title.length > 500)
    throw new Error('页面对象标题无效。');
  return {
    kind: obj.kind as AgentPageContext['kind'],
    id,
    title: obj.title
      .replace(/[\r\n\0]/g, ' ')
      .trim()
      .slice(0, 200),
  };
}

function validateMountedContexts(raw: unknown): AgentPageContext[] {
  if (raw === null || raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 20) throw new Error('挂载上下文最多支持选择 20 个对象。');
  const seen = new Set<string>();
  const out: AgentPageContext[] = [];
  for (const item of raw) {
    const valid = validatePageContext(item);
    if (!valid) continue;
    const key = `${valid.kind}:${valid.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(valid);
  }
  return out;
}

import { Attachments } from './attachments';
import { capabilitiesFor } from '../../src/agent-v2';
import { gitInput } from './git';
import { cleanContext } from '../../src/agent-v2';
import { validateActionData } from '../marketplace/validation';
export class AgentService implements Omit<AgentAPI, 'onEvent'> {
  readonly providers: ModelProviderStore;
  readonly policy: AgentPolicyStore;
  readonly localDb: AgentLocalDb;
  private readonly mcp?: LocalMcp;
  private attachments: Attachments;
  readonly index: KnowledgeIndex;
  readonly parser: EnhancedParser;
  readonly orchestrator: AgentOrchestrator;
  private readonly sendFetch: typeof fetch;
  private readonly emit: (event: AgentEvent) => void;
  private readonly guardConfigWrite: () => void;
  private readonly unsubscribeUiChanges: () => void;
  private activeTestControllers = new Set<AbortController>();

  constructor(private deps: AgentServiceDependencies) {
    this.sendFetch = deps.sendFetch ?? fetch;
    this.emit = deps.onEvent ?? (() => {});
    this.guardConfigWrite = deps.guardConfigWrite ?? (() => {});
    this.providers = new ModelProviderStore(deps.store, deps.vault, this.sendFetch);
    this.policy = new AgentPolicyStore(deps.store, deps.vault, this.providers);
    this.parser = new EnhancedParser(deps.store, this.policy, {
      send: this.sendFetch,
      raster:
        deps.raster ??
        (async () => {
          throw Error('未连接页面渲染器。');
        }),
      notify: (p) => deps.onProgress?.(p),
      writable: this.guardConfigWrite,
    });
    if (deps.mcpDevice)
      this.mcp = new LocalMcp(
        deps.broker,
        deps.store.root,
        deps.mcpDevice,
        () => this.policy.get().mcp.write,
      );
    this.attachments = new Attachments(deps.store.directory);
    this.localDb = new AgentLocalDb(deps.store.directory);
    this.index = new KnowledgeIndex(
      deps.store,
      this.localDb,
      this.policy,
      deps.getGuidance,
      this.sendFetch,
      (status) => this.emit({ kind: 'index-changed', status }),
      deps.resourcesDir ? defaultRagWorkerPath(deps.resourcesDir) : undefined,
    );
    this.orchestrator = new AgentOrchestrator(
      deps.broker,
      this.localDb,
      this.policy,
      this.sendFetch,
      this.emit,
      () => deps.store.generation,
      {
        agentId: CHAT_AGENT_ID,
        ...deps.orchestratorOptions,
        buildScope: (mounted, locked) => this.buildExecutionScope(mounted, locked),
        checkContextExcluded: (ctx) => this.isContextExcluded(ctx),
      },
    );

    this.unsubscribeUiChanges = deps.ui.onChanged(() => this.onWorkspaceMutated());

    // Wire decoupled hooks into ActionBroker, ActionUI, and HostActions
    deps.broker.setAgentHandlers({
      prepareGit: (input) =>
        gitInput(deps.store, this.policy.get(), input, this.orchestrator.activeScope?.locked),
      agentPolicy: (agentId, permission, action) =>
        (agentId !== mcpAgent ||
          (!!this.mcp?.running &&
            action?.mode === 'headless' &&
            (action.effect === 'read' || this.policy.get().mcp.write))) &&
        this.policy.allows(agentId, permission, BUILTIN_TOOL_IDS, action),
      confirmWrite: async (action, input, ctx) => {
        const actors = [...ctx.caller.parents, ctx.caller];
        const isChatAgent = actors.some((p) => p.kind === 'agent' && p.id === CHAT_AGENT_ID);
        const chain = actors
          .filter((p) => p.kind !== 'host')
          .map((p) => (p.kind === 'agent' && p.id === CHAT_AGENT_ID ? '工作台 Agent' : p.id));
        const preview = JSON.stringify(input, null, 2).slice(0, 4000);
        if (isChatAgent) {
          await this.orchestrator.requestInlineApproval(
            {
              actionId: action.id,
              title: action.title,
              chain: [...chain, action.title],
              subject: `${action.providerId} · ${action.title}`,
              inputPreview: preview,
            },
            ctx,
          );
          return;
        }
        // Non-chat agents (e.g. Phase 2 local MCP server) fall back to the global ActionUI modal.
        await deps.ui.confirm(
          {
            actionId: action.id,
            title: action.title,
            chain: [...chain, action.title],
            subject: `${action.providerId} · ${action.title}`,
            markdown: preview,
          },
          ctx,
        );
      },
    });

    deps.ui.setAgentHandler(CHAT_AGENT_ID, {
      confirm: async (details, ctx) => {
        const actionId = details.actionId ?? 'host.write';
        await this.orchestrator.requestInlineApproval(
          {
            actionId,
            title: details.title,
            chain: details.chain.map((step) => (step === CHAT_AGENT_ID ? '工作台 Agent' : step)),
            subject: details.subject,
            markdown: details.markdown,
            system: details.system,
            inputPreview: details.markdown || details.subject,
            diffLines: details.diffLines,
            noteExtension: details.noteExtension,
            noteTarget: details.noteTarget,
            selectNoteTarget: details.selectNoteTarget,
          },
          ctx,
        );
      },
      queueUi: (card) => {
        this.orchestrator.recordUiCard(card);
      },
    });

    deps.hostActions.setExtensions({
      attachLedgerUndo: (undo) => this.orchestrator.attachLedgerUndo(undo),
      imports: deps.imports,
      spaces: () => this.policy.get().authorizedSpaces,
      noteTargets: () =>
        writableTargets(deps.store.knowledge.spaces.list(), this.policy.get().authorizedSpaces),
      isExcluded: (kind, id, systemId) =>
        kind === 'system'
          ? this.policy.isSystemExcluded(id)
          : this.policy.isDocumentExcluded(id, systemId),
      allowsCategory: (category) => {
        const caps = this.policy.get().capabilities;
        if (category === 'document') return caps.documentsRead;
        if (category === 'task') return caps.tasksRead;
        return caps.ledgerDetailRead;
      },
      getActiveScope: () => this.orchestrator.activeScope,
      getGuidance: deps.getGuidance,
      upsertPreference: (input) => {
        const { item } = this.policy.upsertConvention(input);
        this.emit({ kind: 'state-changed' });
        return { id: item.id, category: item.category, content: item.content };
      },
      validatePreferenceUpsert: (input) => {
        const cur = this.policy.get().preferences.conventions;
        const valid = ['术语别名', '排查习惯', '输出格式', '通用约定'];
        if (!valid.includes(input.category)) throw new Error('常用约定分类无效。');
        const trimmed = input.content.trim();
        if (!trimmed || trimmed.length > 200) throw new Error('常用约定内容应为 1 至 200 字。');
        const exists = input.id
          ? cur.some((c) => c.id === input.id)
          : cur.some((c) => c.category === input.category && c.content === trimmed);
        if (!exists && cur.length >= 30) {
          throw new Error('常用约定条目已达上限（最多 30 条），请先清理旧条目。');
        }
      },
      flushRenderer: deps.flushRenderer,
      onDocumentPatched: (undo) => {
        this.orchestrator.attachDocumentUndo(undo);
      },
      knowledgeSearch: (query, opts) =>
        this.index.search(query, {
          ...opts,
          rerank: async (q, candidates, limit, signal) => {
            let rerankCfg: ReturnType<AgentPolicyStore['resolveReranker']> = null;
            try {
              rerankCfg = this.policy.resolveReranker();
            } catch {
              return null;
            }
            if (!rerankCfg) return null;
            const docs = candidates.map((c) =>
              `${c.chunk.title}${c.chunk.section ? ` / ${c.chunk.section}` : ''}\n${c.chunk.content}`.slice(
                0,
                2000,
              ),
            );
            const ranked = await rerankProviderDocuments(
              {
                baseUrl: rerankCfg.baseUrl,
                apiKey: rerankCfg.apiKey,
                model: rerankCfg.model,
                query: q,
                documents: docs,
                topN: limit,
                signal: signal ?? AbortSignal.timeout(25_000),
              },
              this.sendFetch,
            );
            return ranked.map((r) => ({
              ...candidates[r.index],
              score: r.score,
            }));
          },
        }),
    });
  }

  registerIpc(register: RegisterIpc) {
    register('agent-state', () => this.state());
    register('agent-provider-save', (draft) => this.saveProvider(draft));
    register('agent-provider-delete', (id) => this.deleteProvider(id));
    register('agent-provider-test', (draft) => this.testProvider(draft));
    register('agent-provider-consent', (id) => this.confirmProviderConsent(id));
    register('agent-settings-update', (patch) => this.updateSettings(patch));
    register('agent-excluded-set', (kind, id, excluded) => this.setExcluded(kind, id, excluded));
    register('agent-embedding-save', (draft) => this.saveEmbedding(draft));
    register('agent-embedding-test', (draft) => this.testEmbedding(draft));
    register('agent-reranker-save', (draft) => this.saveReranker(draft));
    register('agent-reranker-test', (draft) => this.testReranker(draft));
    register('agent-index-pause', (paused) => this.pauseIndex(paused));
    register('agent-index-rebuild', (_e, options) => this.rebuildIndex(options));
    register('agent-index-clear', () => this.clearIndex());
    register('agent-audit-local', () => this.runLocalAudit());
    register('agent-sessions-list', (query) => this.listSessions(query));
    register('agent-session-get', (id) => this.getSession(id));
    register('agent-session-create', (input) => this.createSession(input));
    register('agent-session-rename', (id, title) => this.renameSession(id, title));
    register('agent-session-model', (id, providerId, model) =>
      this.updateSessionModel(id, providerId, model),
    );
    register('agent-session-delete', (id) => this.deleteSession(id));
    register('agent-sessions-clear', () => this.clearSessions());
    register('agent-mcp', (action, client) => this.mcpControl(action, client));
    register('agent-attach', (id, name, bytes) => this.attach(id, name, bytes));
    register('agent-attachment-remove', (id, key) => this.removeAttachment(id, key));
    register('agent-message-send', (input) => this.sendMessage(input));
    register('agent-turn-continue', (sessionId) => this.continueTurn(sessionId));
    register('agent-turn-stop', (sessionId) => this.stopTurn(sessionId));
    register('agent-answer', (id, answers) => this.answerQuestions(id, answers));
    register('agent-approval-preview', (token, edits) => this.previewApproval(token, edits));
    register('agent-message-retry', (id, msg, text, keep, allow) =>
      this.retryMessage(id, msg, text, keep, allow),
    );
    register('agent-approval-respond', (token, approved, target, edits) =>
      this.respondApproval(token, approved, target, edits),
    );
    register('agent-ledger-undo', (id, token) => this.undoLedger(id, token));
    register('agent-doc-patch-undo', (sessionId, token) =>
      this.undoDocumentPatch(sessionId, token),
    );
    register('agent-ui-card-activate', (sessionId, cardId, current) =>
      this.activateUiCard(sessionId, cardId, current),
    );
  }

  get busy(): boolean {
    return this.orchestrator.runningSessionId !== null;
  }

  onWorkspaceMutated(documentsChanged = true) {
    if (documentsChanged) this.index.removeExcludedImmediately(true);
    this.index.scheduleIncremental();
  }

  onExternalToolUninstalled(toolId: string) {
    this.policy.pruneExternalTool(toolId);
    this.emit({ kind: 'state-changed' });
  }

  onDocumentPurged(docId: string) {
    this.policy.pruneDocument(docId);
    this.index.removeExcludedImmediately();
    this.emit({ kind: 'state-changed' });
  }

  onVaultLocked() {
    this.abortAll('凭据已锁定，正在进行的模型请求已中止。');
    this.emit({ kind: 'state-changed' });
  }

  abortAll(reason = '操作已中止。', dispose = false) {
    this.parser.abortAll();
    this.mcp?.stop();
    this.orchestrator.interrupt(reason, dispose);
    this.index.abort();
    for (const controller of this.activeTestControllers) controller.abort(new Error(reason));
    this.activeTestControllers.clear();
  }

  resetForGeneration() {
    this.abortAll('资料代次已切换，操作已中止。');
    this.index.resetGenerationState();
    this.attachments.clear();
    this.attachments = new Attachments(this.deps.store.directory);
    this.localDb.reopen(this.deps.store.directory);
    this.emit({ kind: 'state-changed' });
    this.emit({ kind: 'index-changed', status: this.index.status() });
  }

  dispose() {
    this.unsubscribeUiChanges();
    this.abortAll('应用正在关闭。', true);
    this.localDb.close();
  }

  async mcpControl(
    action: 'start' | 'stop' | 'rotate' | 'copy',
    client?: import('../../src/agent-v2').McpClient,
  ) {
    this.guardConfigWrite();
    if (!this.mcp) throw Error('本机加密存储不可用。');
    if (action === 'stop') this.mcp.stop();
    else {
      if (!this.deps.vault.status().unlocked) throw Error('请先解锁工作台。');
      if (action === 'start') await this.mcp.start(this.policy.get().mcp.port);
      else if (action === 'rotate') this.mcp.rotate();
      else if (action === 'copy' && client) await this.mcp.copy(client);
      else throw Error('MCP 操作无效。');
    }
    this.emit({ kind: 'state-changed' });
  }
  async state(): Promise<AgentState> {
    await this.index.ensureSchemaUpgraded().catch(() => {});
    return {
      mcpRunning: this.mcp?.running ?? false,
      providers: this.providers.list(),
      settings: this.policy.get(),
      indexStatus: this.index.status(),
      runningSessionId: this.orchestrator.runningSessionId,
    };
  }

  async saveProvider(draft: ModelProviderDraft): Promise<ModelProvider> {
    this.guardConfigWrite();
    const saved = this.providers.save(draft);
    const settings = this.policy.get();
    if (!settings.defaultProviderId && saved.enabled) {
      this.policy.update({ defaultProviderId: saved.id, defaultModel: saved.defaultModel });
    }
    this.emit({ kind: 'state-changed' });
    return saved;
  }

  async deleteProvider(id: string): Promise<void> {
    this.guardConfigWrite();
    const cleanId = requireId(id, '模型服务标识');
    this.providers.delete(cleanId);
    this.policy.pruneProvider(cleanId);
    this.emit({ kind: 'state-changed' });
  }

  async testProvider(draft: ModelProviderDraft): Promise<ModelProviderTestResult> {
    const controller = new AbortController();
    this.activeTestControllers.add(controller);
    try {
      return await this.providers.test(
        draft,
        AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
      );
    } finally {
      this.activeTestControllers.delete(controller);
    }
  }

  async confirmProviderConsent(id: string): Promise<ModelProvider> {
    this.guardConfigWrite();
    const updated = this.providers.confirmConsent(requireId(id, '模型服务标识'));
    this.emit({ kind: 'state-changed' });
    return updated;
  }

  async updateSettings(patch: AgentSettingsPatch): Promise<AgentSettings> {
    this.guardConfigWrite();
    const oldMcp = this.policy.get().mcp;
    const updated = this.policy.update(patch);
    if (updated.mcp.port !== oldMcp.port) this.mcp?.stop();
    else if (oldMcp.write && !updated.mcp.write) this.mcp?.cancel();
    if (
      patch.authorizedSpaces ||
      patch.excludedDocumentIds ||
      patch.excludedSystemIds ||
      patch.capabilities
    )
      this.index.removeExcludedImmediately();
    this.index.scheduleIncremental();
    this.emit({ kind: 'state-changed' });
    return updated;
  }

  async setExcluded(
    kind: 'system' | 'document',
    id: string,
    excluded: boolean,
  ): Promise<AgentSettings> {
    this.guardConfigWrite();
    const updated = this.policy.setExcluded(kind, id, excluded);
    if (excluded) this.index.removeExcludedImmediately();
    else this.index.scheduleIncremental();
    this.emit({ kind: 'state-changed' });
    return updated;
  }

  saveParser(draft: import('../../src/knowledge-types').EnhancedParserDraft) {
    this.guardConfigWrite();
    const result = this.policy.saveParser(draft);
    this.parser.abortAll();
    this.emit({ kind: 'state-changed' });
    return result;
  }
  async saveEmbedding(draft: AgentEmbeddingDraft): Promise<AgentSettings> {
    this.guardConfigWrite();
    const updated = this.policy.saveEmbedding(draft);
    if (updated.embedding.enabled) this.index.scheduleIncremental({ allowCloudReembed: true });
    else this.index.abort();
    this.emit({ kind: 'state-changed' });
    this.emit({ kind: 'index-changed', status: this.index.status() });
    return updated;
  }

  async testEmbedding(
    draft: AgentEmbeddingDraft,
  ): Promise<{ dimensions: number; latencyMs: number }> {
    return this.index.testEmbedding(draft);
  }

  async saveReranker(draft: AgentRerankerDraft): Promise<AgentSettings> {
    this.guardConfigWrite();
    const updated = this.policy.saveReranker(draft);
    // Changing reranker NEVER clears or rebuilds vector index!
    this.emit({ kind: 'state-changed' });
    return updated;
  }

  async testReranker(
    draft: AgentRerankerDraft,
  ): Promise<{ latencyMs: number; topIndex: number; score: number }> {
    const cfg = this.policy.resolveReranker(draft);
    if (!cfg) throw new Error('请填写有效的重排服务与模型名称。');
    const controller = new AbortController();
    this.activeTestControllers.add(controller);
    const started = Date.now();
    try {
      const ranked = await rerankProviderDocuments(
        {
          baseUrl: cfg.baseUrl,
          apiKey: cfg.apiKey,
          model: cfg.model,
          query: 'MySQL 主从延迟排查步骤',
          documents: ['今日天气晴朗', '检查 MySQL Seconds_Behind_Master 与慢查询日志'],
          topN: 2,
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        },
        this.sendFetch,
      );
      return {
        latencyMs: Date.now() - started,
        topIndex: ranked[0].index,
        score: ranked[0].score,
      };
    } finally {
      this.activeTestControllers.delete(controller);
    }
  }

  async pauseIndex(paused: boolean): Promise<KnowledgeIndexStatus> {
    this.guardConfigWrite();
    if (typeof paused !== 'boolean') throw new Error('索引暂停参数无效。');
    return this.index.pause(paused);
  }

  async rebuildIndex(options?: { resume?: boolean }): Promise<KnowledgeIndexStatus> {
    this.guardConfigWrite();
    if (options !== undefined) {
      if (!options || typeof options !== 'object' || Array.isArray(options))
        throw new Error('索引重建参数无效。');
      if (options.resume !== undefined && typeof options.resume !== 'boolean')
        throw new Error('索引续算参数无效。');
    }
    if (options?.resume) {
      return this.index.sync({ forceRebuild: false, allowCloudReembed: true, resume: true });
    }
    return this.index.sync({ forceRebuild: true });
  }

  async clearIndex(): Promise<KnowledgeIndexStatus> {
    this.guardConfigWrite();
    return this.index.clear();
  }

  async runLocalAudit(): Promise<KnowledgeAuditReport> {
    return runLocalKnowledgeAudit(this.deps.store, this.policy);
  }

  async listSessions(query?: string): Promise<AgentSessionSummary[]> {
    if (query !== undefined && (typeof query !== 'string' || query.length > 200))
      throw new Error('会话搜索词无效。');
    return this.localDb.listSessions(query);
  }

  async getSession(id: string): Promise<AgentSession> {
    return this.localDb.getSession(requireId(id, '对话会话标识'));
  }

  async createSession(input?: {
    providerId?: string | null;
    model?: string;
    title?: string;
  }): Promise<AgentSession> {
    this.guardConfigWrite();
    if (
      input !== undefined &&
      (typeof input !== 'object' || input === null || Array.isArray(input))
    )
      throw new Error('会话参数无效。');
    if (input?.title !== undefined && (typeof input.title !== 'string' || input.title.length > 200))
      throw new Error('会话标题无效。');
    if (input?.model !== undefined && (typeof input.model !== 'string' || input.model.length > 200))
      throw new Error('模型名称无效。');
    const settings = this.policy.get();
    let providerId: string | null = settings.defaultProviderId;
    if (input?.providerId !== undefined) {
      if (input.providerId === null || input.providerId === '') providerId = null;
      else providerId = this.providers.get(requireId(input.providerId, '模型服务标识')).id;
    }
    let model = input?.model?.trim() ?? '';
    if (providerId) {
      try {
        const prov = this.providers.get(providerId);
        if (model) {
          if (!prov.models.includes(model)) throw new Error('所选模型不属于该模型服务。');
        } else {
          model =
            settings.defaultModel && prov.models.includes(settings.defaultModel)
              ? settings.defaultModel
              : prov.defaultModel;
        }
      } catch (cause) {
        if (input?.providerId) throw cause;
        model = '';
      }
    }
    return this.localDb.createSession({ providerId, model, title: input?.title });
  }

  async renameSession(id: string, title: string): Promise<AgentSessionSummary> {
    this.guardConfigWrite();
    if (typeof title !== 'string') throw new Error('请输入会话标题。');
    return this.localDb.renameSession(requireId(id, '对话会话标识'), title);
  }

  async updateSessionModel(
    id: string,
    providerId: string | null,
    model: string,
  ): Promise<AgentSessionSummary> {
    this.guardConfigWrite();
    const sessionId = requireId(id, '对话会话标识');
    if (typeof model !== 'string' || model.length > 200) throw new Error('模型名称无效。');
    const cleanModel = model.trim();
    let cleanProviderId: string | null = null;
    if (providerId !== null && providerId !== '') {
      const prov = this.providers.get(requireId(providerId, '模型服务标识'));
      if (!prov.enabled) throw new Error('所选模型服务已停用。');
      if (cleanModel && !prov.models.includes(cleanModel))
        throw new Error('所选模型不在该服务可用列表中。');
      if (isRemoteEndpointUrl(prov.baseUrl) && !prov.cloudConsentAt)
        throw new Error('请先确认该云端模型服务的数据外发告知。');
      cleanProviderId = prov.id;
    }
    return this.localDb.updateSessionModel(sessionId, cleanProviderId, cleanModel);
  }

  async deleteSession(id: string): Promise<void> {
    this.guardConfigWrite();
    const sessionId = requireId(id, '对话会话标识');
    if (this.orchestrator.runningSessionId === sessionId) this.orchestrator.stop(sessionId);
    this.orchestrator.refs.clear(sessionId);
    this.localDb.deleteSession(sessionId);
    this.attachments.clear(sessionId);
  }

  async clearSessions(): Promise<void> {
    this.guardConfigWrite();
    this.orchestrator.stop();
    this.orchestrator.refs.clear();
    this.localDb.clearSessions();
    this.attachments.clear();
  }

  private helper() {
    const helper = this.policy.get().helper;
    if (helper)
      try {
        const { provider, apiKey } = this.providers.resolveCredentials(helper.providerId);
        if (
          provider.enabled &&
          provider.models.includes(helper.model) &&
          (!isRemoteEndpointUrl(provider.baseUrl) || provider.cloudConsentAt)
        )
          return { provider, apiKey, model: helper.model };
      } catch {
        /* A removed or locked provider must never block chat. */
      }
  }
  private resolveSessionProvider(session: AgentSession) {
    const settings = this.policy.get();
    const providerId = session.providerId ?? settings.defaultProviderId;
    if (!providerId) throw new Error('请先在“设置 → 工作台 Agent”中配置并选择一个模型服务。');
    const { provider, apiKey } = this.providers.resolveCredentials(providerId);
    if (!provider.enabled) throw new Error('当前模型服务已停用，请先启用或切换其他模型服务。');
    if (isRemoteEndpointUrl(provider.baseUrl) && !provider.cloudConsentAt) {
      throw new Error(
        `首次使用云端模型服务「${provider.name}」前，请先确认文档、台账非凭据详情与工具结果外发告知。`,
      );
    }
    const model = session.model || settings.defaultModel || provider.defaultModel;
    return { provider, apiKey, model };
  }

  private isContextExcluded(ctx: AgentPageContext): boolean {
    if (ctx.kind === 'space' || ctx.kind === 'directory') {
      const config = this.policy.get(),
        { spaceId, directory } = spaceContext(ctx.id);
      const space = this.deps.store.knowledge.spaces.list().find((s) => s.id === spaceId);
      if (!config.capabilities.documentsRead || !space?.ready) return true;
      if (ctx.kind === 'space') return !Object.hasOwn(config.authorizedSpaces, spaceId);
      return (
        !space.directories.includes(directory) ||
        !directoryAllowed(config.authorizedSpaces, spaceId, directory)
      );
    }
    if (ctx.kind === 'system') return this.policy.isSystemExcluded(ctx.id);
    if (ctx.kind === 'document') {
      try {
        const doc = this.deps.store.document(ctx.id);
        if (doc.deletedAt !== null) return true;
        return this.policy.isDocumentExcluded(doc.id, doc.systemId);
      } catch {
        return this.policy.isDocumentExcluded(ctx.id);
      }
    }
    try {
      const task = this.deps.store.task(ctx.id);
      if (task.deletedAt !== null) return true;
      return Boolean(task.systemId && this.policy.isSystemExcluded(task.systemId));
    } catch {
      return false;
    }
  }

  private buildExecutionScope(
    mounted: AgentPageContext[],
    locked: boolean,
  ): AgentExecutionScope | null {
    if (!mounted.length && !locked) return null;
    const systemIds = new Set<string>();
    const documentIds = new Set<string>();
    const taskIds = new Set<string>();
    const allowedSystemRefDocIds = new Set<string>();
    const folders: Array<{ spaceId: string; directory: string }> = [];

    for (const item of mounted) {
      if (this.isContextExcluded(item)) continue;
      if (item.kind === 'space' || item.kind === 'directory') folders.push(spaceContext(item.id));
      else if (item.kind === 'system') systemIds.add(item.id);
      else if (item.kind === 'document') documentIds.add(item.id);
      else if (item.kind === 'task') taskIds.add(item.id);
    }

    if (systemIds.size) {
      const snap = this.deps.store.snapshot();
      const svcToSys = new Map(snap.services.map((s) => [s.id, s.systemId]));
      for (const svc of snap.services) {
        if (!systemIds.has(svc.systemId)) continue;
        for (const docId of svc.documentIds ?? []) {
          if (!this.policy.isDocumentExcluded(docId)) allowedSystemRefDocIds.add(docId);
        }
      }
      for (const node of snap.deploymentNodes) {
        const sysId = svcToSys.get(node.serviceId);
        if (!sysId || !systemIds.has(sysId)) continue;
        for (const docId of node.documentIds ?? []) {
          if (!this.policy.isDocumentExcluded(docId)) allowedSystemRefDocIds.add(docId);
        }
      }
      for (const op of snap.operations) {
        if (!systemIds.has(op.systemId) || !op.documentId) continue;
        if (!this.policy.isDocumentExcluded(op.documentId))
          allowedSystemRefDocIds.add(op.documentId);
      }
    }

    const includesFile = (id: string) => {
      if (!folders.length) return false;
      try {
        const { doc } = this.deps.store.knowledge.file(id);
        return folders.some(
          (entry) =>
            entry.spaceId === doc.spaceId && matchesDirectory(doc.relativePath, entry.directory),
        );
      } catch {
        return false;
      }
    };
    return {
      locked,
      systemIds,
      documentIds,
      taskIds,
      allowedSystemRefDocIds,
      includesFile,
      folders,
    };
  }

  async attach(id: string, name: string, bytes: Uint8Array) {
    this.guardConfigWrite();
    this.localDb.getSession(id);
    return this.attachments.add(id, name, bytes);
  }
  async removeAttachment(sessionId: string, id: string) {
    this.guardConfigWrite();
    const session = this.localDb.getSession(sessionId);
    if (session.messages.some((m) => m.attachments?.some((a) => a.id === id)))
      throw Error('已发送的附件随会话删除。');
    this.attachments.remove(sessionId, id);
  }
  async sendMessage(input: {
    attachmentIds?: string[];
    allowSensitive?: boolean;
    toolContext?: import('../../src/agent-v2').ToolContext;
    sessionId: string;
    content: string;
    pageContext?: AgentPageContext | null;
    mountedContexts?: AgentPageContext[];
    scopeLocked?: boolean;
  }): Promise<AgentSession> {
    this.guardConfigWrite();
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new Error('发送消息参数无效。');
    const sessionId = requireId(input.sessionId, '对话会话标识');
    if (
      typeof input.content !== 'string' ||
      !input.content.trim() ||
      input.content.length > 200_000
    )
      throw new Error('请输入 1 至 200000 字的消息内容。');
    const pageContext = validatePageContext(input.pageContext);
    const mountedContexts = validateMountedContexts(input.mountedContexts);
    const scopeLocked = Boolean(input.scopeLocked && mountedContexts.length > 0);
    const session = this.localDb.getSession(sessionId);
    const { provider, apiKey, model } = this.resolveSessionProvider(session);
    return this.orchestrator.runTurn({
      sessionId: session.id,
      userContent: input.content,
      files: this.attachments.load(
        sessionId,
        input.attachmentIds,
        capabilitiesFor(model, provider.capabilities).vision,
        isRemoteEndpointUrl(provider.baseUrl),
        input.allowSensitive,
      ),
      toolContext:
        input.toolContext && !scopeLocked
          ? {
              toolId: requireId(input.toolContext.toolId, '工具'),
              title: String(input.toolContext.title).slice(0, 120),
              data: cleanContext(input.toolContext.data),
            }
          : undefined,
      pageContext,
      mountedContexts,
      scopeLocked,
      provider,
      apiKey,
      model,
      helper: this.helper(),
      indexMode: this.index.status().mode,
    });
  }

  async continueTurn(sessionId: string): Promise<AgentSession> {
    this.guardConfigWrite();
    const session = this.localDb.getSession(requireId(sessionId, '对话会话标识'));
    const { provider, apiKey, model } = this.resolveSessionProvider(session);
    return this.orchestrator.runTurn({
      sessionId: session.id,
      provider,
      apiKey,
      model,
      helper: this.helper(),
      indexMode: this.index.status().mode,
      continueExisting: true,
    });
  }

  async stopTurn(sessionId: string): Promise<void> {
    this.orchestrator.stop(requireId(sessionId, '对话会话标识'));
  }

  async answerQuestions(id: string, answers: string[][] | null) {
    this.guardConfigWrite();
    this.orchestrator.answerQuestions(id, answers);
  }
  previewApproval(token: string, edits: Record<string, unknown>) {
    return this.orchestrator.previewApproval(token, edits);
  }
  async retryMessage(
    id: string,
    msgId: string,
    content: string,
    keepWrites: boolean,
    allowSensitive = false,
  ) {
    this.guardConfigWrite();
    if (
      this.orchestrator.runningSessionId ||
      typeof content !== 'string' ||
      !content.trim() ||
      content.length > 100000
    )
      throw Error('请等待本轮结束并填写有效消息。');
    const session = this.localDb.getSession(id);
    const { model, provider } = this.resolveSessionProvider(session);
    const index = session.messages.findIndex((m) => m.id === msgId && m.role === 'user');
    if (index < 0) throw Error('原消息已失效。');
    if (
      keepWrites !== true &&
      session.messages
        .slice(index)
        .some((m) => m.approvals?.some((c) => c.status === 'approved' && !c.error))
    )
      throw Error('请确认保留已写入工作台的改动。');
    const original = session.messages[index];
    if (original.scopeLocked && original.mountedContexts?.some((c) => this.isContextExcluded(c)))
      throw Error('原作用域已变化，请新建消息。');
    const attachmentIds = original.attachments?.map((a) => a.id);
    this.attachments.load(
      id,
      attachmentIds,
      capabilitiesFor(model, provider.capabilities).vision,
      isRemoteEndpointUrl(provider.baseUrl),
      allowSensitive,
    );
    this.orchestrator.refs.clear(id);
    this.localDb.truncate(id, msgId);
    return this.sendMessage({
      sessionId: id,
      content,
      attachmentIds,
      allowSensitive,
      pageContext: original.pageContext,
      mountedContexts: original.mountedContexts,
      scopeLocked: original.scopeLocked,
    });
  }
  async respondApproval(
    token: string,
    approved: boolean,
    target?: NoteTarget,
    edits?: Record<string, unknown>,
  ): Promise<void> {
    if (typeof approved !== 'boolean') throw new Error('审批结果无效。');
    await this.orchestrator.respondApproval(requireId(token, '审批令牌'), approved, target, edits);
  }

  async undoDocumentPatch(sessionId: string, token: string): Promise<AgentSession> {
    this.guardConfigWrite();
    const generation = this.deps.store.generation;
    const cleanSessionId = requireId(sessionId, '对话会话标识');
    const cleanToken = requireId(token, '审批令牌');
    const session = this.localDb.getSession(cleanSessionId);
    let targetMsg: AgentSession['messages'][number] | undefined;
    let targetCard: NonNullable<AgentSession['messages'][number]['approvals']>[number] | undefined;
    for (const msg of session.messages) {
      const found = msg.approvals?.find((c) => c.token === cleanToken);
      if (found) {
        targetMsg = msg;
        targetCard = found;
        break;
      }
    }
    if (!targetMsg || !targetCard?.undo) throw new Error('该修订记录不支持撤销或已失效。');
    if (targetCard.undo.status === 'undone') throw new Error('此次修订已经撤销。');

    // Flush any pending unsaved editor buffer before verifying optimistic lock!
    await this.deps.flushRenderer?.();
    this.guardConfigWrite();
    if (this.deps.store.generation !== generation) throw new Error('资料代次已切换，撤销已取消。');

    const undo = targetCard.undo;
    const currentDoc = this.deps.store.document(undo.documentId);
    if (currentDoc.deletedAt !== null) throw new Error('文档已移入回收站，无法撤销此次修订。');
    const version = undo.appliedVersion;
    const isCurrent = (doc: typeof currentDoc) =>
      !!version &&
      doc.mediaKind === 'note' &&
      !doc.fileError &&
      doc.spaceId === version.spaceId &&
      doc.relativePath === version.relativePath &&
      doc.contentHash === version.contentHash &&
      doc.fileMtime === version.fileMtime &&
      doc.updatedAt === undo.appliedUpdatedAt;
    this.deps.store.knowledge.file(currentDoc.id, true);
    if (!isCurrent(currentDoc))
      throw Error('文档在此次修订后已被再次修改或版本不可用，已禁止自动撤销。');
    if (this.policy.isDocumentExcluded(currentDoc.id, currentDoc.systemId)) {
      throw new Error('该文档已被标记为禁止 Agent 访问，无法自动撤销。');
    }

    const restoredContent = this.deps.parseMarkdown
      ? await this.deps.parseMarkdown(undo.previousMarkdown)
      : await this.deps.hostActions.parseMarkdown(undo.previousMarkdown);

    // Re-check generation, write guard, exclusion, and optimistic lock after async parse
    this.guardConfigWrite();
    if (this.deps.store.generation !== generation) throw new Error('资料代次已切换，撤销已取消。');
    const latestDoc = this.deps.store.document(undo.documentId);
    if (
      latestDoc.deletedAt !== null ||
      this.policy.isDocumentExcluded(latestDoc.id, latestDoc.systemId) ||
      !isCurrent(latestDoc)
    ) {
      throw new Error('文档发生了并发修改，自动撤销已取消。');
    }

    this.deps.store.mutate({
      type: 'document.edit',
      id: latestDoc.id,
      title: latestDoc.title,
      markdown: undo.previousMarkdown,
      fileMtime: version!.fileMtime,
      contentHash: version!.contentHash,
      content: restoredContent,
      projectId: latestDoc.projectId,
      systemId: latestDoc.systemId,
      environmentId: latestDoc.environmentId,
      resourceId: latestDoc.resourceId,
    });

    const updatedCard = {
      ...targetCard,
      undo: { ...undo, status: 'undone' as const },
    };
    const updatedMsg = {
      ...targetMsg,
      approvals: (targetMsg.approvals ?? []).map((c) => (c.token === cleanToken ? updatedCard : c)),
    };
    this.localDb.updateMessage(updatedMsg);
    this.deps.ui.changed('documents', latestDoc.id);
    this.emit({
      kind: 'approval-updated',
      sessionId: cleanSessionId,
      messageId: updatedMsg.id,
      card: updatedCard,
    });
    return this.localDb.getSession(cleanSessionId);
  }

  async undoLedger(sessionId: string, token: string) {
    this.guardConfigWrite();
    await this.deps.flushRenderer?.();
    this.guardConfigWrite();
    return this.orchestrator.undoLedger(sessionId, token);
  }
  async activateUiCard(
    sessionId: string,
    cardId: string,
    current?: string,
  ): Promise<{ opened: boolean; reviewSystemId?: string; apply?: Record<string, unknown> }> {
    const cleanSessionId = requireId(sessionId, '对话会话标识');
    const cleanCardId = requireId(cardId, '卡片标识');
    const session = this.localDb.getSession(cleanSessionId);
    let targetCard:
      | { actionId: string; destination: import('../../src/marketplace-types').ActionDestination }
      | undefined;
    for (const msg of session.messages) {
      const found = msg.uiCards?.find((c) => c.id === cleanCardId);
      if (found) {
        targetCard = found;
        break;
      }
    }
    if (!targetCard) throw new Error('界面操作卡片不存在或已失效。');
    const { actionId, destination } = targetCard;
    const desc = this.deps.broker
      .list(this.deps.broker.agentCaller(CHAT_AGENT_ID))
      .find((d) => d.id === actionId && d.mode === 'ui');
    if (!desc) throw Error('该界面动作未获授权或已失效。');
    if (actionId === 'host.ledger.draft') {
      const imports = this.deps.imports?.();
      const job = imports?.snapshot().job;
      if (
        !imports?.pending ||
        !job ||
        job.id !== destination.launchTicket ||
        job.systemId !== destination.objectId ||
        this.policy.isSystemExcluded(job.systemId)
      )
        throw Error('导入草稿已失效或目标系统不可访问。请重新发起导入。');
      return { opened: false, reviewSystemId: job.systemId };
    }
    if (
      current &&
      destination.module === 'tools' &&
      destination.objectId === current &&
      desc.providerId === current
    ) {
      const apply = destination.toolLaunch ?? {};
      validateActionData(apply, desc.inputSchema);
      return { opened: false, apply };
    }
    if (actionId === 'host.ui.navigate') {
      const res = await this.deps.broker.invoke(hostCaller, 'host.ui.navigate', {
        module: destination.module,
        ...(destination.objectId ? { objectId: destination.objectId } : {}),
      });
      return res as { opened: boolean };
    }
    const res = await this.deps.broker.invoke(hostCaller, actionId, destination.toolLaunch ?? {});
    return res as { opened: boolean };
  }
}
