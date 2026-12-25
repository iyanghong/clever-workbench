import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  AGENT_PREFERENCE_CATEGORIES,
  isRemoteEndpointUrl,
  type AgentCapabilities,
  type AgentConventionItem,
  type AgentEmbeddingConfig,
  type AgentEmbeddingDraft,
  type AgentPreferenceCategory,
  type AgentPreferences,
  type AgentRerankerConfig,
  type AgentRerankerDraft,
  type AgentSettings,
  type AgentSettingsPatch,
} from '../../src/agent-types';
import type { Store } from '../store';
import type { Vault } from '../vault';
import { portable } from './portable';
import { defaultAgentSettings, validateAgentPreferences } from './migration';
import { validateProviderUrl, type ModelProviderStore } from './providers';

import {
  directoryAllowed,
  directoryOf,
  type EnhancedParserDraft,
  type EnhancedParserConfig,
} from '../../src/knowledge-types';
import {
  spacePermissions,
  initialParser,
  parserSecret,
  validateParser,
} from '../knowledge/settings';
import { inspectCredentials } from '../knowledge/sensitive';
import { statSync } from 'node:fs';

const SETTINGS_KEY = 'config';
const EMBEDDING_SECRET_SCOPE = 'embedding-custom';
const RERANKER_SECRET_SCOPE = 'reranker-custom';

function cleanIds(value: unknown, max = 500): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 128 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= max) break;
  }
  return result;
}

export class AgentPolicyStore {
  constructor(
    private store: Store,
    private vault: Vault,
    private providers: ModelProviderStore,
  ) {}

  private get db(): DatabaseSync {
    return this.store.db;
  }

  private hasCustomEmbeddingKey(): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM agent_secrets WHERE scope=?')
      .get(EMBEDDING_SECRET_SCOPE);
  }

  private hasCustomRerankerKey(): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM agent_secrets WHERE scope=?')
      .get(RERANKER_SECRET_SCOPE);
  }

  get(): AgentSettings {
    const row = this.db
      .prepare('SELECT value FROM agent_settings WHERE key=?')
      .get(SETTINGS_KEY) as { value: string } | undefined;
    let stored: Partial<AgentSettings> = {};
    if (row) {
      try {
        stored = JSON.parse(row.value) as Partial<AgentSettings>;
      } catch {
        stored = {};
      }
    }
    const capabilities: AgentCapabilities = {
      ...defaultAgentSettings.capabilities,
      ...(stored.capabilities ?? {}),
    };
    const embedding: AgentEmbeddingConfig = {
      ...defaultAgentSettings.embedding,
      ...(stored.embedding ?? {}),
      hasApiKey: this.hasCustomEmbeddingKey(),
    };
    const reranker: AgentRerankerConfig = {
      ...defaultAgentSettings.reranker,
      ...(stored.reranker ?? {}),
      hasApiKey: this.hasCustomRerankerKey(),
    };
    const rawPrefs = stored.preferences;
    const validCategories = new Set<string>(AGENT_PREFERENCE_CATEGORIES);
    const preferences: AgentPreferences = {
      guidelines:
        typeof rawPrefs?.guidelines === 'string' ? rawPrefs.guidelines.slice(0, 1000) : '',
      conventions: Array.isArray(rawPrefs?.conventions)
        ? rawPrefs.conventions
            .filter(
              (c): c is AgentConventionItem =>
                Boolean(c) &&
                typeof c.id === 'string' &&
                validCategories.has(String(c.category)) &&
                typeof c.content === 'string' &&
                Boolean(c.content.trim()),
            )
            .slice(0, 30)
            .map((c) => ({
              id: c.id.slice(0, 64),
              category: c.category,
              content: c.content.trim().slice(0, 200),
              createdAt: Number.isSafeInteger(c.createdAt) ? c.createdAt : 0,
            }))
        : [],
    };
    const maxSteps =
      typeof stored.maxSteps === 'number' &&
      Number.isInteger(stored.maxSteps) &&
      stored.maxSteps >= 1 &&
      stored.maxSteps <= 30
        ? stored.maxSteps
        : defaultAgentSettings.maxSteps;
    return {
      ...portable(stored),
      defaultProviderId:
        typeof stored.defaultProviderId === 'string' && stored.defaultProviderId
          ? stored.defaultProviderId
          : null,
      defaultModel: typeof stored.defaultModel === 'string' ? stored.defaultModel : '',
      maxSteps,
      capabilities,
      authorizedSpaces: stored.authorizedSpaces ?? {},
      enhancedParser: {
        ...initialParser,
        ...stored.enhancedParser,
        hasApiKey: !!this.db.prepare('SELECT 1 FROM agent_secrets WHERE scope=?').get(parserSecret),
      },
      allowedExternalTools: cleanIds(stored.allowedExternalTools, 500),
      excludedSystemIds: cleanIds(stored.excludedSystemIds, 1000),
      excludedDocumentIds: cleanIds(stored.excludedDocumentIds, 5000),
      embedding,
      reranker,
      preferences,
    };
  }

  private write(next: AgentSettings, apply?: () => void): AgentSettings {
    const { hasApiKey: _omitEmb, ...embedding } = next.embedding;
    const { hasApiKey: _omitRerank, ...reranker } = next.reranker;
    const { hasApiKey: _parser, ...enhancedParser } = next.enhancedParser;
    const payload = { ...next, embedding, reranker, enhancedParser };
    if (Buffer.byteLength(JSON.stringify(payload)) > 512 * 1024)
      throw Error('Agent 配置过大，请减少授权目录或排除项。');
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      apply?.();
      this.db
        .prepare(
          'INSERT INTO agent_settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
        )
        .run(SETTINGS_KEY, JSON.stringify(payload), now);
      this.store.markChanged();
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
    return this.get();
  }

  update(patch: AgentSettingsPatch): AgentSettings {
    if (!patch || typeof patch !== 'object') throw new Error('Agent 配置参数无效。');
    const cur = this.get();
    let defaultProviderId = cur.defaultProviderId;
    if (patch.defaultProviderId !== undefined) {
      if (patch.defaultProviderId === null || patch.defaultProviderId === '') {
        defaultProviderId = null;
      } else {
        this.providers.get(patch.defaultProviderId);
        defaultProviderId = patch.defaultProviderId;
      }
    }
    let defaultModel = cur.defaultModel;
    if (patch.defaultModel !== undefined) {
      if (typeof patch.defaultModel !== 'string' || patch.defaultModel.length > 200)
        throw new Error('默认模型名称无效。');
      defaultModel = patch.defaultModel.trim();
    }
    let maxSteps = cur.maxSteps;
    if (patch.maxSteps !== undefined) {
      if (!Number.isInteger(patch.maxSteps) || patch.maxSteps < 1 || patch.maxSteps > 30)
        throw new Error('单轮最大步数应在 1 至 30 之间。');
      maxSteps = patch.maxSteps;
    }
    const capabilities: AgentCapabilities = { ...cur.capabilities };
    if (patch.capabilities && typeof patch.capabilities === 'object') {
      for (const key of Object.keys(defaultAgentSettings.capabilities) as Array<
        keyof AgentCapabilities
      >) {
        if (patch.capabilities[key] !== undefined) {
          if (typeof patch.capabilities[key] !== 'boolean') throw new Error('能力开关取值无效。');
          capabilities[key] = Boolean(patch.capabilities[key]);
        }
      }
    }
    let preferences = cur.preferences;
    if (patch.preferences !== undefined) {
      if (
        !patch.preferences ||
        typeof patch.preferences !== 'object' ||
        Array.isArray(patch.preferences)
      ) {
        throw new Error('Agent 工作偏好参数无效。');
      }
      if (typeof patch.preferences.guidelines !== 'string') {
        throw new Error('Agent 回答守则格式无效。');
      }
      if (!Array.isArray(patch.preferences.conventions)) {
        throw new Error('Agent 常用约定列表格式无效。');
      }
      const normalized: AgentPreferences = {
        guidelines: patch.preferences.guidelines.trim(),
        conventions: patch.preferences.conventions.map((item) => ({
          id: typeof item?.id === 'string' && item.id.trim() ? item.id.trim() : randomUUID(),
          category: item?.category,
          content: typeof item?.content === 'string' ? item.content.trim() : '',
          createdAt:
            typeof item?.createdAt === 'number' && Number.isSafeInteger(item.createdAt)
              ? item.createdAt
              : Date.now(),
        })),
      };
      validateAgentPreferences(normalized);
      preferences = normalized;
    }
    const next: AgentSettings = {
      ...cur,
      ...portable(patch, cur),
      defaultProviderId,
      defaultModel,
      maxSteps,
      capabilities,
      allowedExternalTools:
        patch.allowedExternalTools !== undefined
          ? cleanIds(patch.allowedExternalTools, 500)
          : cur.allowedExternalTools,
      authorizedSpaces:
        patch.authorizedSpaces === undefined
          ? cur.authorizedSpaces
          : spacePermissions(this.db, patch.authorizedSpaces),
      excludedSystemIds:
        patch.excludedSystemIds !== undefined
          ? cleanIds(patch.excludedSystemIds, 1000)
          : cur.excludedSystemIds,
      excludedDocumentIds:
        patch.excludedDocumentIds !== undefined
          ? cleanIds(patch.excludedDocumentIds, 5000)
          : cur.excludedDocumentIds,
      preferences,
    };
    return this.write(next);
  }

  upsertConvention(input: { id?: string; category: AgentPreferenceCategory; content: string }): {
    item: AgentConventionItem;
    settings: AgentSettings;
  } {
    const validCategories = new Set<string>(AGENT_PREFERENCE_CATEGORIES);
    if (!validCategories.has(input.category)) throw new Error('常用约定分类无效。');
    const content = typeof input.content === 'string' ? input.content.trim() : '';
    if (!content || content.length > 200) throw new Error('常用约定内容应为 1 至 200 字。');
    const cur = this.get();
    const list = [...cur.preferences.conventions];
    const now = Date.now();
    let target: AgentConventionItem;
    const existingIdx = input.id
      ? list.findIndex((c) => c.id === input.id)
      : list.findIndex((c) => c.category === input.category && c.content === content);
    if (existingIdx >= 0) {
      target = { ...list[existingIdx], category: input.category, content };
      list[existingIdx] = target;
    } else {
      if (list.length >= 30)
        throw new Error('常用约定条目已达上限（最多 30 条），请先清理旧条目。');
      target = { id: randomUUID(), category: input.category, content, createdAt: now };
      list.push(target);
    }
    const updated = this.update({
      preferences: { ...cur.preferences, conventions: list },
    });
    return { item: target, settings: updated };
  }

  setExcluded(kind: 'system' | 'document', id: string, excluded: boolean): AgentSettings {
    if (typeof id !== 'string' || !id || id.length > 128) throw new Error('对象标识无效。');
    if (typeof excluded !== 'boolean') throw new Error('排除状态取值无效。');
    if (kind !== 'system' && kind !== 'document') throw new Error('排除类型无效。');
    if (excluded) {
      if (kind === 'system') this.store.ledger.system(id);
      else this.store.document(id);
    }
    const cur = this.get();
    const list = kind === 'system' ? cur.excludedSystemIds : cur.excludedDocumentIds;
    const set = new Set(list);
    if (excluded) set.add(id);
    else set.delete(id);
    return this.write(
      kind === 'system'
        ? { ...cur, excludedSystemIds: [...set] }
        : { ...cur, excludedDocumentIds: [...set] },
    );
  }

  pruneDocument(docId: string): void {
    const cur = this.get();
    if (!cur.excludedDocumentIds.includes(docId)) return;
    this.write({
      ...cur,
      excludedDocumentIds: cur.excludedDocumentIds.filter((id) => id !== docId),
    });
  }

  private saveAuxiliaryService(
    kind: 'embedding' | 'reranker',
    draft: AgentEmbeddingDraft | AgentRerankerDraft,
  ): AgentSettings {
    const isEmbed = kind === 'embedding';
    const label = isEmbed ? 'Embedding' : '重排';
    const scope = isEmbed ? EMBEDDING_SECRET_SCOPE : RERANKER_SECRET_SCOPE;
    const defaultOllamaUrl = isEmbed ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:11434/v1';

    if (!draft || typeof draft !== 'object' || Array.isArray(draft))
      throw new Error(`${label}配置无效。`);
    if (
      typeof draft.source !== 'string' ||
      !['provider', 'custom', 'ollama'].includes(draft.source)
    )
      throw new Error(`${label}来源类型无效。`);
    if (draft.baseUrl !== undefined && typeof draft.baseUrl !== 'string')
      throw new Error(`${label}接口地址无效。`);

    const cur = this.get();
    const curCfg = isEmbed ? cur.embedding : cur.reranker;
    const model = typeof draft.model === 'string' ? draft.model.trim() : '';
    if (draft.enabled && (!model || model.length > 200))
      throw new Error(`启用${label}前请填写有效的${label}模型名称。`);

    let providerId: string | null = null;
    let baseUrl = '';
    let isRemote = false;

    if (draft.source === 'provider') {
      if (draft.providerId) {
        const prov = this.providers.get(draft.providerId);
        if (prov.protocol === 'anthropic') {
          throw new Error(
            isEmbed
              ? 'Anthropic 协议不提供 Embedding 接口，请选择 OpenAI 兼容服务或本机 Ollama。'
              : 'Anthropic 协议不提供 /rerank 接口，请选择 OpenAI 兼容或自定义重排服务。',
          );
        }
        providerId = prov.id;
        baseUrl = prov.baseUrl;
        isRemote = isRemoteEndpointUrl(prov.baseUrl);
      } else if (draft.enabled) {
        throw new Error(`请选择一个支持${label}接口的模型服务。`);
      }
    } else if (draft.source === 'custom') {
      if (draft.baseUrl?.trim()) baseUrl = validateProviderUrl(draft.baseUrl);
      else if (draft.enabled) throw new Error(`请填写自定义${label}服务地址。`);
      isRemote = isRemoteEndpointUrl(baseUrl);
    } else {
      baseUrl = draft.baseUrl?.trim() ? validateProviderUrl(draft.baseUrl) : defaultOllamaUrl;
      isRemote = isRemoteEndpointUrl(baseUrl);
    }

    const endpointChanged =
      curCfg.source !== draft.source ||
      curCfg.providerId !== providerId ||
      curCfg.baseUrl !== baseUrl;
    const now = Date.now();
    let cloudConsentAt = endpointChanged ? null : curCfg.cloudConsentAt;
    if (!isRemote) cloudConsentAt = now;
    else if (draft.confirmCloudConsent) cloudConsentAt = now;

    if (draft.enabled && isRemote && !cloudConsentAt) {
      throw new Error(
        isEmbed
          ? '启用云端向量索引前，请先确认文档与台账摘要外发告知。'
          : '启用云端重排服务前，请先确认候选文本切片外发告知。',
      );
    }

    const apiKeyInput = typeof draft.apiKey === 'string' ? draft.apiKey.trim() : undefined;
    const sealed =
      draft.source === 'custom' && apiKeyInput
        ? this.vault.sealAgentSecret(scope, apiKeyInput)
        : null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (sealed) {
        this.db
          .prepare(
            'INSERT INTO agent_secrets VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
          )
          .run(scope, sealed, now);
      } else if (
        draft.clearApiKey ||
        draft.source !== 'custom' ||
        (endpointChanged && curCfg.source === 'custom')
      ) {
        this.db.prepare('DELETE FROM agent_secrets WHERE scope=?').run(scope);
      }
      const savedBlock = {
        enabled: Boolean(draft.enabled),
        source: draft.source,
        providerId,
        baseUrl,
        model,
        cloudConsentAt,
      };
      const next: AgentSettings = isEmbed
        ? { ...cur, embedding: savedBlock }
        : { ...cur, reranker: savedBlock };
      const { hasApiKey: _omitEmb, ...embedPayload } = next.embedding;
      const { hasApiKey: _omitRerank, ...rerankPayload } = next.reranker;
      this.db
        .prepare(
          'INSERT INTO agent_settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
        )
        .run(
          SETTINGS_KEY,
          JSON.stringify({
            ...next,
            embedding: embedPayload,
            reranker: rerankPayload,
            enhancedParser: { ...next.enhancedParser, hasApiKey: undefined },
          }),
          now,
        );
      this.store.markChanged();
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
    return this.get();
  }

  private resolveAuxiliaryService(
    kind: 'embedding' | 'reranker',
    draft?: AgentEmbeddingDraft | AgentRerankerDraft,
  ): {
    protocol: 'openai-compatible' | 'ollama';
    source: 'provider' | 'custom' | 'ollama';
    baseUrl: string;
    apiKey: string;
    model: string;
  } | null {
    const isEmbed = kind === 'embedding';
    const label = isEmbed ? 'Embedding' : '重排';
    const scope = isEmbed ? EMBEDDING_SECRET_SCOPE : RERANKER_SECRET_SCOPE;
    const defaultOllamaUrl = isEmbed ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:11434/v1';

    if (draft !== undefined) {
      if (!draft || typeof draft !== 'object' || Array.isArray(draft))
        throw new Error(`${label}参数无效。`);
      if (
        typeof draft.source !== 'string' ||
        !['provider', 'custom', 'ollama'].includes(draft.source)
      )
        throw new Error(`${label}来源类型无效。`);
      if (typeof draft.model !== 'string') throw new Error(`${label}模型名称无效。`);
      if (draft.baseUrl !== undefined && typeof draft.baseUrl !== 'string')
        throw new Error(`${label}接口地址无效。`);
    }
    const cur = isEmbed ? this.get().embedding : this.get().reranker;
    const cfg = draft
      ? {
          enabled: draft.enabled,
          source: draft.source,
          providerId: draft.providerId,
          baseUrl: typeof draft.baseUrl === 'string' ? draft.baseUrl : '',
          model: draft.model.trim(),
        }
      : cur;
    if (!draft && !cfg.enabled) return null;
    if (!cfg.model) return null;

    if (cfg.source === 'provider') {
      if (!cfg.providerId) return null;
      const { provider, apiKey } = this.providers.resolveCredentials(cfg.providerId);
      if (provider.protocol === 'anthropic') {
        throw new Error(
          isEmbed ? 'Anthropic 协议不支持 Embedding 接口。' : 'Anthropic 协议不支持 /rerank 接口。',
        );
      }
      if (!draft) {
        if (!provider.enabled) return null;
        if (
          isRemoteEndpointUrl(provider.baseUrl) &&
          provider.baseUrl !== cur.baseUrl &&
          !provider.cloudConsentAt
        ) {
          return null;
        }
      }
      return {
        protocol: provider.protocol === 'ollama' ? 'ollama' : 'openai-compatible',
        source: 'provider',
        baseUrl: provider.baseUrl,
        apiKey,
        model: cfg.model,
      };
    }
    if (cfg.source === 'ollama') {
      const baseUrl = cfg.baseUrl ? validateProviderUrl(cfg.baseUrl) : defaultOllamaUrl;
      return { protocol: 'ollama', source: 'ollama', baseUrl, apiKey: '', model: cfg.model };
    }
    const baseUrl = validateProviderUrl(cfg.baseUrl);
    const sameSavedEndpoint = cur.source === 'custom' && cur.baseUrl === baseUrl;
    const apiKey =
      typeof draft?.apiKey === 'string' && draft.apiKey.trim()
        ? draft.apiKey.trim()
        : draft?.clearApiKey
          ? ''
          : sameSavedEndpoint
            ? this.vault.agentSecret(scope)
            : '';
    return { protocol: 'openai-compatible', source: 'custom', baseUrl, apiKey, model: cfg.model };
  }

  /** Inspect whether the currently configured Embedding target is a remote endpoint WITHOUT unlocking Vault secrets. */
  isConfiguredEmbeddingRemote(): boolean {
    const cfg = this.get().embedding;
    if (!cfg.enabled || !cfg.model) return false;
    if (cfg.source === 'provider') {
      if (!cfg.providerId) return false;
      try {
        return isRemoteEndpointUrl(this.providers.get(cfg.providerId).baseUrl);
      } catch {
        return isRemoteEndpointUrl(cfg.baseUrl);
      }
    }
    const url = cfg.baseUrl || (cfg.source === 'ollama' ? 'http://127.0.0.1:11434' : '');
    return isRemoteEndpointUrl(url);
  }

  saveEmbedding(draft: AgentEmbeddingDraft): AgentSettings {
    return this.saveAuxiliaryService('embedding', draft);
  }

  resolveEmbedding(draft?: AgentEmbeddingDraft) {
    return this.resolveAuxiliaryService('embedding', draft);
  }

  saveReranker(draft: AgentRerankerDraft): AgentSettings {
    return this.saveAuxiliaryService('reranker', draft);
  }

  resolveReranker(draft?: AgentRerankerDraft) {
    const resolved = this.resolveAuxiliaryService('reranker', draft);
    if (!resolved) return null;
    const { protocol: _omit, ...rest } = resolved;
    return rest;
  }

  pruneExternalTool(toolId: string): void {
    const cur = this.get();
    const actionGrants = Object.fromEntries(
      Object.entries(cur.actionGrants).filter(([id]) => !id.startsWith('tool.' + toolId + '.')),
    );
    if (
      !cur.allowedExternalTools.includes(toolId) &&
      Object.keys(actionGrants).length === Object.keys(cur.actionGrants).length
    )
      return;
    this.write({
      ...cur,
      actionGrants,
      allowedExternalTools: cur.allowedExternalTools.filter((id) => id !== toolId),
    });
  }

  pruneProvider(providerId: string): void {
    const cur = this.get();
    let changed = false;
    const next = { ...cur, embedding: { ...cur.embedding } };
    if (next.helper?.providerId === providerId) {
      next.helper = null;
      changed = true;
    }
    if (next.defaultProviderId === providerId) {
      next.defaultProviderId = null;
      next.defaultModel = '';
      changed = true;
    }
    if (next.embedding.source === 'provider' && next.embedding.providerId === providerId) {
      next.embedding.enabled = false;
      next.embedding.providerId = null;
      next.embedding.baseUrl = '';
      changed = true;
    }
    if (next.reranker.source === 'provider' && next.reranker.providerId === providerId) {
      next.reranker.enabled = false;
      next.reranker.providerId = null;
      next.reranker.baseUrl = '';
      changed = true;
    }
    if (next.enhancedParser.providerId === providerId) {
      next.enhancedParser = { ...initialParser, kind: 'vlm' };
      changed = true;
    }
    if (changed) this.write(next);
  }

  private normalizeParser(input: EnhancedParserDraft) {
    if (
      !input ||
      typeof input.enabled !== 'boolean' ||
      !['vlm', 'mineru', 'docling'].includes(input.kind) ||
      (input.apiKey !== undefined &&
        (typeof input.apiKey !== 'string' || !/^$|^[!-~]{1,8192}$/.test(input.apiKey)))
    )
      throw Error('增强解析设置无效。');
    const cur = this.get().enhancedParser;
    const visual = input.kind === 'vlm';
    const provider = visual && input.providerId ? this.providers.get(input.providerId) : undefined;
    if (
      visual &&
      input.enabled &&
      (!provider?.enabled ||
        provider.protocol === 'ollama' ||
        !provider.models.includes(input.model))
    )
      throw Error('请选择已启用的 OpenAI 兼容或 Anthropic 视觉模型。');
    const baseUrl = visual
      ? (provider?.baseUrl ?? '')
      : input.baseUrl
        ? validateProviderUrl(input.baseUrl)
        : '';
    const same =
      cur.kind === input.kind &&
      cur.providerId === (provider?.id ?? null) &&
      cur.baseUrl === baseUrl;
    const remote = isRemoteEndpointUrl(baseUrl);
    const cfg: EnhancedParserConfig = {
      kind: input.kind,
      enabled: input.enabled,
      baseUrl,
      providerId: provider?.id ?? null,
      model: visual ? input.model : '',
      autoScanDirectories: input.autoScanDirectories ?? cur.autoScanDirectories,
      cloudConsentAt: remote
        ? input.confirmCloudConsent === true
          ? Date.now()
          : same
            ? cur.cloudConsentAt
            : null
        : null,
    };
    validateParser(this.db, cfg);
    return { cfg, same };
  }

  configureSpace(
    command: Extract<import('../../src/knowledge-types').KnowledgeCommand, { type: 'configure' }>,
  ) {
    const { spaceId, name, accessMode, isDefault, rules } = command;
    if (!rules) throw Error('请指定授权范围。');
    const current = this.get();
    const update = (existing: AgentSettings['authorizedSpaces'], scope: 'all' | string[]) => {
      const next = { ...existing };
      if (Array.isArray(scope) && scope.length === 0) delete next[spaceId];
      else next[spaceId] = scope;
      return spacePermissions(this.db, next);
    };
    const authorizedSpaces = update(current.authorizedSpaces, rules.agent);
    const autoScanDirectories = update(current.enhancedParser.autoScanDirectories, rules.automatic);
    this.write(
      {
        ...current,
        authorizedSpaces,
        enhancedParser: { ...current.enhancedParser, autoScanDirectories },
      },
      () =>
        this.store.knowledge.applyConfiguration(
          spaceId,
          name,
          accessMode,
          isDefault,
          rules.automatic === 'all',
        ),
    );
  }
  saveParser(input: EnhancedParserDraft) {
    const { cfg, same } = this.normalizeParser(input);
    const sealed =
      cfg.kind !== 'vlm' && input.apiKey
        ? this.vault.sealAgentSecret(parserSecret, input.apiKey)
        : undefined;
    return this.write({ ...this.get(), enhancedParser: cfg }, () => {
      if (sealed)
        this.db
          .prepare('INSERT OR REPLACE INTO agent_secrets VALUES(?,?,?)')
          .run(parserSecret, sealed, Date.now());
      else if (!same || cfg.kind === 'vlm' || input.clearApiKey)
        this.db.prepare('DELETE FROM agent_secrets WHERE scope=?').run(parserSecret);
      if (input.autoScanDirectories) {
        for (const space of this.store.knowledge.spaces.list())
          this.db
            .prepare('UPDATE knowledge_spaces SET autoEnhancedParse=? WHERE id=?')
            .run(Number(cfg.autoScanDirectories[space.id] === 'all'), space.id);
      }
    });
  }
  resolveParser(draft?: EnhancedParserDraft) {
    const current = this.get().enhancedParser;
    const { cfg, same } = draft
      ? this.normalizeParser({ ...draft, enabled: true })
      : { cfg: current, same: true };
    if (!cfg.enabled) throw Error('请先在设置中启用增强解析。');
    if (isRemoteEndpointUrl(cfg.baseUrl) && !cfg.cloudConsentAt)
      throw Error('请先确认增强解析的文件外发告知。');
    if (cfg.kind === 'vlm') {
      if (!cfg.providerId) throw Error('请重新选择视觉模型。');
      const { provider, apiKey } = this.providers.resolveCredentials(cfg.providerId);
      if (
        !provider.enabled ||
        provider.protocol === 'ollama' ||
        provider.baseUrl !== cfg.baseUrl ||
        !provider.models.includes(cfg.model)
      )
        throw Error('模型服务已变更，请重新确认服务和外发范围。');
      return { ...cfg, protocol: provider.protocol, apiKey };
    }
    const apiKey =
      draft?.apiKey ||
      (!draft?.clearApiKey && same && current.hasApiKey
        ? this.vault.agentSecret(parserSecret)
        : '');
    return { ...cfg, protocol: undefined, apiKey };
  }

  isSystemExcluded(systemId: string | null | undefined): boolean {
    if (!systemId) return false;
    return this.get().excludedSystemIds.includes(systemId);
  }

  isDocumentExcluded(
    docId: string,
    systemId?: string | null,
    cur = this.get(),
    sourceHash?: string,
  ): boolean {
    if (
      !cur.capabilities.documentsRead ||
      cur.excludedDocumentIds.includes(docId) ||
      (systemId && cur.excludedSystemIds.includes(systemId))
    )
      return true;
    const kb = this.store.knowledge;
    try {
      const { doc, filename } = kb.file(docId);
      if (
        (doc.systemId && cur.excludedSystemIds.includes(doc.systemId)) ||
        doc.sensitivityStatus === 'pending-review' ||
        !directoryAllowed(cur.authorizedSpaces, doc.spaceId, directoryOf(doc.relativePath)) ||
        (sourceHash && sourceHash !== doc.contentHash)
      )
        return true;
      const stat = statSync(filename);
      if (stat.size !== doc.fileSize || stat.mtimeMs !== doc.fileMtime) return true;
      const cache = kb.cache.summary(docId, doc.contentHash);
      if (cache) return cache.status !== 'ready';
      // Small, newly saved notes can be requested before the background queue runs.
      // Check the exact bytes locally. All other content waits for the parser.
      if (doc.mediaKind !== 'note' || doc.fileSize > 256 * 1024) return true;
      const current = kb.readNote(doc);
      return (
        current.contentHash !== doc.contentHash ||
        inspectCredentials(current.markdown.split(/\r?\n/)).length > 0
      );
    } catch {
      return true;
    }
  }

  private agentOverrides = new Map<
    string,
    { capabilities?: Partial<AgentCapabilities>; allowedExternalTools?: string[] }
  >();

  setAgentOverride(
    agentId: string,
    override: { capabilities?: Partial<AgentCapabilities>; allowedExternalTools?: string[] } | null,
  ) {
    if (override) this.agentOverrides.set(agentId, override);
    else this.agentOverrides.delete(agentId);
  }

  allows(
    agentId: string,
    permission: string,
    builtinToolIds: Set<string>,
    action?: import('../../src/marketplace-types').ActionDescriptor,
  ): boolean {
    const base = this.get();
    const override = this.agentOverrides.get(agentId);
    const capabilities: AgentCapabilities = {
      ...base.capabilities,
      ...(override?.capabilities ?? {}),
    };
    const allowedExternalTools = override?.allowedExternalTools ?? base.allowedExternalTools;

    // Never grant direct native clipboard/file/storage capability to Agent.
    if (['clipboard', 'file-read', 'file-write', 'storage'].includes(permission)) return false;

    if (permission === 'host:documents:read') return capabilities.documentsRead;
    if (permission === 'host:documents:references')
      return capabilities.documentsRead && capabilities.ledgerDetailRead;
    if (permission === 'host:ledger:read' || permission === 'host:ledger:detail')
      return capabilities.ledgerDetailRead;
    if (permission === 'host:ledger:write') return capabilities.ledgerWrite;
    if (permission === 'host:tasks:read') return capabilities.tasksRead;
    if (permission === 'host:guidance:read') return capabilities.guidanceRead;
    if (permission === 'host:search:read' || permission === 'host:knowledge:read')
      return (
        capabilities.documentsRead ||
        capabilities.ledgerDetailRead ||
        capabilities.tasksRead ||
        capabilities.guidanceRead
      );
    if (permission === 'host:ui:navigate') return true;
    if (permission === 'host:tasks:write' || permission === 'host:documents:write')
      return capabilities.hostWrite;
    if (
      permission === 'host:documents:edit' ||
      permission === 'host:tasks:edit' ||
      permission === 'host:ledger:edit'
    )
      return capabilities.hostEdit;
    if (permission === 'host:preferences:write')
      return capabilities.hostWrite || capabilities.hostEdit;

    if (permission.startsWith('tool:')) {
      const parts = permission.split(':');
      const toolId = parts[1];
      if (!toolId) return false;
      if (toolId === 'zip-text')
        return (
          capabilities.builtinTools &&
          !!action &&
          action.effect === 'read' &&
          ['git-branches', 'git-commits', 'git-preview'].includes(action.name)
        );
      if (builtinToolIds.has(toolId)) return capabilities.builtinTools;
      if (
        !override?.allowedExternalTools &&
        action &&
        Object.keys(base.actionGrants).some((id) => id.startsWith('tool.' + toolId + '.'))
      )
        return base.actionGrants[action.id] === action.effect;
      return allowedExternalTools.includes(toolId);
    }

    return false;
  }
}
