import type { DatabaseSync } from 'node:sqlite';
import {
  isRemoteEndpointUrl,
  type AgentCapabilities,
  type AgentEmbeddingConfig,
  type AgentEmbeddingDraft,
  type AgentSettings,
  type AgentSettingsPatch,
} from '../../src/agent-types';
import type { Store } from '../store';
import type { Vault } from '../vault';
import { defaultAgentSettings } from './migration';
import { validateProviderUrl, type ModelProviderStore } from './providers';

const SETTINGS_KEY = 'config';
const EMBEDDING_SECRET_SCOPE = 'embedding-custom';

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
    const maxSteps =
      typeof stored.maxSteps === 'number' &&
      Number.isInteger(stored.maxSteps) &&
      stored.maxSteps >= 1 &&
      stored.maxSteps <= 30
        ? stored.maxSteps
        : defaultAgentSettings.maxSteps;
    return {
      defaultProviderId:
        typeof stored.defaultProviderId === 'string' && stored.defaultProviderId
          ? stored.defaultProviderId
          : null,
      defaultModel: typeof stored.defaultModel === 'string' ? stored.defaultModel : '',
      maxSteps,
      capabilities,
      allowedExternalTools: cleanIds(stored.allowedExternalTools, 500),
      excludedSystemIds: cleanIds(stored.excludedSystemIds, 1000),
      excludedDocumentIds: cleanIds(stored.excludedDocumentIds, 5000),
      embedding,
    };
  }

  private write(next: AgentSettings): AgentSettings {
    const { hasApiKey: _omit, ...embedding } = next.embedding;
    const payload = { ...next, embedding };
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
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
    const next: AgentSettings = {
      ...cur,
      defaultProviderId,
      defaultModel,
      maxSteps,
      capabilities,
      allowedExternalTools:
        patch.allowedExternalTools !== undefined
          ? cleanIds(patch.allowedExternalTools, 500)
          : cur.allowedExternalTools,
      excludedSystemIds:
        patch.excludedSystemIds !== undefined
          ? cleanIds(patch.excludedSystemIds, 1000)
          : cur.excludedSystemIds,
      excludedDocumentIds:
        patch.excludedDocumentIds !== undefined
          ? cleanIds(patch.excludedDocumentIds, 5000)
          : cur.excludedDocumentIds,
    };
    return this.write(next);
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

  saveEmbedding(draft: AgentEmbeddingDraft): AgentSettings {
    if (!draft || typeof draft !== 'object') throw new Error('Embedding 配置无效。');
    if (!['provider', 'custom', 'ollama'].includes(draft.source))
      throw new Error('Embedding 来源类型无效。');
    const cur = this.get();
    const model = typeof draft.model === 'string' ? draft.model.trim() : '';
    if (draft.enabled && (!model || model.length > 200))
      throw new Error('启用向量索引前请填写有效的 Embedding 模型名称。');

    let providerId: string | null = null;
    let baseUrl = '';
    let isRemote = false;

    if (draft.source === 'provider') {
      if (draft.providerId) {
        const prov = this.providers.get(draft.providerId);
        if (prov.protocol === 'anthropic')
          throw new Error('Anthropic 协议不提供 Embedding 接口，请选择 OpenAI 兼容服务或本机 Ollama。');
        providerId = prov.id;
        baseUrl = prov.baseUrl;
        isRemote = isRemoteEndpointUrl(prov.baseUrl);
      } else if (draft.enabled) {
        throw new Error('请选择一个支持 Embedding 接口的模型服务。');
      }
    } else if (draft.source === 'custom') {
      if (draft.baseUrl?.trim()) baseUrl = validateProviderUrl(draft.baseUrl);
      else if (draft.enabled) throw new Error('请填写自定义 Embedding 服务地址。');
      isRemote = isRemoteEndpointUrl(baseUrl);
    } else {
      baseUrl = draft.baseUrl?.trim()
        ? validateProviderUrl(draft.baseUrl)
        : 'http://127.0.0.1:11434';
      isRemote = isRemoteEndpointUrl(baseUrl);
    }

    const endpointChanged =
      cur.embedding.source !== draft.source ||
      cur.embedding.providerId !== providerId ||
      cur.embedding.baseUrl !== baseUrl;
    const now = Date.now();
    let cloudConsentAt = endpointChanged ? null : cur.embedding.cloudConsentAt;
    if (!isRemote) cloudConsentAt = now;
    else if (draft.confirmCloudConsent) cloudConsentAt = now;

    if (draft.enabled && isRemote && !cloudConsentAt)
      throw new Error('启用云端向量索引前，请先确认文档与台账摘要外发告知。');

    const apiKeyInput = typeof draft.apiKey === 'string' ? draft.apiKey.trim() : undefined;
    const sealed =
      draft.source === 'custom' && apiKeyInput
        ? this.vault.sealAgentSecret(EMBEDDING_SECRET_SCOPE, apiKeyInput)
        : null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (sealed) {
        this.db
          .prepare(
            'INSERT INTO agent_secrets VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
          )
          .run(EMBEDDING_SECRET_SCOPE, sealed, now);
      } else if (
        draft.clearApiKey ||
        draft.source !== 'custom' ||
        (endpointChanged && cur.embedding.source === 'custom')
      ) {
        this.db.prepare('DELETE FROM agent_secrets WHERE scope=?').run(EMBEDDING_SECRET_SCOPE);
      }
      const next: AgentSettings = {
        ...cur,
        embedding: {
          enabled: Boolean(draft.enabled),
          source: draft.source,
          providerId,
          baseUrl,
          model,
          cloudConsentAt,
        },
      };
      const { hasApiKey: _omit, ...embedPayload } = next.embedding;
      this.db
        .prepare(
          'INSERT INTO agent_settings VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
        )
        .run(SETTINGS_KEY, JSON.stringify({ ...next, embedding: embedPayload }), now);
      this.store.markChanged();
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
    return this.get();
  }

  resolveEmbedding(draft?: AgentEmbeddingDraft): {
    protocol: 'openai-compatible' | 'ollama';
    source: 'provider' | 'custom' | 'ollama';
    baseUrl: string;
    apiKey: string;
    model: string;
  } | null {
    if (draft !== undefined) {
      if (!draft || typeof draft !== 'object') throw new Error('Embedding 参数无效。');
      if (!['provider', 'custom', 'ollama'].includes(draft.source))
        throw new Error('Embedding 来源类型无效。');
      if (typeof draft.model !== 'string') throw new Error('Embedding 模型名称无效。');
    }
    const cur = this.get().embedding;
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
      if (provider.protocol === 'anthropic')
        throw new Error('Anthropic 协议不支持 Embedding 接口。');
      return {
        protocol: provider.protocol === 'ollama' ? 'ollama' : 'openai-compatible',
        source: 'provider',
        baseUrl: provider.baseUrl,
        apiKey,
        model: cfg.model,
      };
    }
    if (cfg.source === 'ollama') {
      const baseUrl = cfg.baseUrl ? validateProviderUrl(cfg.baseUrl) : 'http://127.0.0.1:11434';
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
            ? this.vault.agentSecret(EMBEDDING_SECRET_SCOPE)
            : '';
    return { protocol: 'openai-compatible', source: 'custom', baseUrl, apiKey, model: cfg.model };
  }

  pruneExternalTool(toolId: string): void {
    const cur = this.get();
    if (!cur.allowedExternalTools.includes(toolId)) return;
    this.write({
      ...cur,
      allowedExternalTools: cur.allowedExternalTools.filter((id) => id !== toolId),
    });
  }

  pruneProvider(providerId: string): void {
    const cur = this.get();
    let changed = false;
    const next = { ...cur, embedding: { ...cur.embedding } };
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
    if (changed) this.write(next);
  }

  isSystemExcluded(systemId: string | null | undefined): boolean {
    if (!systemId) return false;
    return this.get().excludedSystemIds.includes(systemId);
  }

  isDocumentExcluded(docId: string, systemId?: string | null): boolean {
    const cur = this.get();
    if (cur.excludedDocumentIds.includes(docId)) return true;
    if (systemId && cur.excludedSystemIds.includes(systemId)) return true;
    return false;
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

  allows(agentId: string, permission: string, builtinToolIds: Set<string>): boolean {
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
    if (permission === 'host:ledger:read' || permission === 'host:ledger:detail')
      return capabilities.ledgerDetailRead;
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

    if (permission.startsWith('tool:')) {
      const parts = permission.split(':');
      const toolId = parts[1];
      if (!toolId || toolId === 'zip-text') return false;
      if (builtinToolIds.has(toolId)) return capabilities.builtinTools;
      return allowedExternalTools.includes(toolId);
    }

    return false;
  }
}
