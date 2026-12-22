import type { DatabaseSync } from 'node:sqlite';
import type { AgentSettings } from '../../src/agent-types';
import { validateProviderUrl } from './providers';

export const agentTables = [
  'model_providers',
  'model_provider_secrets',
  'agent_settings',
  'agent_secrets',
];

export const defaultAgentSettings: AgentSettings = {
  defaultProviderId: null,
  defaultModel: '',
  maxSteps: 12,
  capabilities: {
    documentsRead: true,
    ledgerDetailRead: true,
    tasksRead: true,
    guidanceRead: true,
    builtinTools: true,
    hostWrite: true,
  },
  allowedExternalTools: [],
  excludedSystemIds: [],
  excludedDocumentIds: [],
  embedding: {
    enabled: false,
    source: 'provider',
    providerId: null,
    baseUrl: '',
    model: '',
    cloudConsentAt: null,
  },
};

export function migrateAgent(db: DatabaseSync) {
  if (Number(db.prepare('PRAGMA user_version').get()!.user_version) >= 15) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK(protocol IN ('openai-compatible','anthropic','ollama')),
      baseUrl TEXT NOT NULL,
      modelsJson TEXT NOT NULL,
      defaultModel TEXT NOT NULL,
      contextWindow INTEGER NOT NULL,
      enabled INTEGER NOT NULL,
      cloudConsentAt INTEGER,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_provider_secrets (
      providerId TEXT PRIMARY KEY REFERENCES model_providers(id) ON DELETE CASCADE,
      value TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_secrets (
      scope TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );
    PRAGMA user_version=15;
  `);
}

function isStringArray(value: unknown, maxItems: number, maxLen: number): boolean {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((v) => typeof v === 'string' && v.length > 0 && v.length <= maxLen)
  );
}

export function validateAgentTables(db: DatabaseSync) {
  const providers = db.prepare('SELECT * FROM model_providers').all();
  const providerIds = new Set<string>();
  for (const row of providers) {
    if (
      typeof row.id !== 'string' ||
      !row.id ||
      row.id.length > 64 ||
      typeof row.name !== 'string' ||
      !row.name.trim() ||
      row.name.length > 120 ||
      !['openai-compatible', 'anthropic', 'ollama'].includes(String(row.protocol)) ||
      typeof row.baseUrl !== 'string' ||
      typeof row.modelsJson !== 'string' ||
      typeof row.defaultModel !== 'string' ||
      row.defaultModel.length > 200 ||
      !Number.isSafeInteger(row.contextWindow) ||
      Number(row.contextWindow) < 2048 ||
      Number(row.contextWindow) > 2_000_000 ||
      ![0, 1].includes(Number(row.enabled)) ||
      (row.cloudConsentAt !== null && !Number.isSafeInteger(row.cloudConsentAt)) ||
      !Number.isSafeInteger(row.createdAt) ||
      !Number.isSafeInteger(row.updatedAt)
    )
      throw new Error('模型服务记录格式无效。');
    validateProviderUrl(row.baseUrl);
    const models = JSON.parse(String(row.modelsJson));
    if (
      !Array.isArray(models) ||
      !models.length ||
      models.length > 100 ||
      models.some((m) => typeof m !== 'string' || !m.trim() || m.length > 200) ||
      !models.includes(String(row.defaultModel))
    )
      throw new Error('模型列表或默认模型无效。');
    providerIds.add(String(row.id));
  }
  const secretRows = db.prepare('SELECT providerId FROM model_provider_secrets').all();
  for (const row of secretRows) {
    if (!providerIds.has(String(row.providerId)))
      throw new Error('模型服务凭据缺少对应服务配置。');
  }
  for (const row of db.prepare('SELECT key,value,updatedAt FROM agent_settings').all()) {
    if (
      String(row.key) !== 'config' ||
      typeof row.value !== 'string' ||
      Buffer.byteLength(row.value) > 512 * 1024 ||
      !Number.isSafeInteger(row.updatedAt)
    )
      throw new Error('Agent 配置格式无效。');
    const cfg = JSON.parse(String(row.value)) as Record<string, unknown>;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg))
      throw new Error('Agent 配置内容无效。');
    if (
      cfg.maxSteps !== undefined &&
      (!Number.isInteger(cfg.maxSteps) || Number(cfg.maxSteps) < 1 || Number(cfg.maxSteps) > 30)
    )
      throw new Error('Agent 步数配置无效。');
    if (cfg.capabilities !== undefined) {
      if (!cfg.capabilities || typeof cfg.capabilities !== 'object' || Array.isArray(cfg.capabilities))
        throw new Error('Agent 能力开关格式无效。');
      for (const [k, v] of Object.entries(cfg.capabilities as Record<string, unknown>)) {
        if (!Object.hasOwn(defaultAgentSettings.capabilities, k) || typeof v !== 'boolean')
          throw new Error('Agent 能力开关取值无效。');
      }
    }
    if (cfg.allowedExternalTools !== undefined && !isStringArray(cfg.allowedExternalTools, 500, 128))
      throw new Error('Agent 外部工具授权列表无效。');
    if (cfg.excludedSystemIds !== undefined && !isStringArray(cfg.excludedSystemIds, 1000, 128))
      throw new Error('Agent 系统排除列表无效。');
    if (cfg.excludedDocumentIds !== undefined && !isStringArray(cfg.excludedDocumentIds, 5000, 128))
      throw new Error('Agent 文档排除列表无效。');
    if (cfg.embedding !== undefined) {
      const emb = cfg.embedding as Record<string, unknown>;
      if (
        !emb ||
        typeof emb !== 'object' ||
        Array.isArray(emb) ||
        typeof emb.enabled !== 'boolean' ||
        !['provider', 'custom', 'ollama'].includes(String(emb.source)) ||
        typeof emb.model !== 'string' ||
        emb.model.length > 200 ||
        (emb.baseUrl !== undefined && typeof emb.baseUrl !== 'string')
      )
        throw new Error('Agent 向量配置格式无效。');
      if (typeof emb.baseUrl === 'string' && emb.baseUrl.trim()) {
        validateProviderUrl(emb.baseUrl);
      }
    }
  }
  for (const row of db.prepare('SELECT scope FROM agent_secrets').all()) {
    if (String(row.scope) !== 'embedding-custom')
      throw new Error('Agent 密钥范围无效。');
  }
}
