import { modelFlags, portable } from './portable';
import { defaults } from '../../src/agent-v2';
import type { DatabaseSync } from 'node:sqlite';
import { AGENT_PREFERENCE_CATEGORIES, type AgentSettings } from '../../src/agent-types';
import {
  initialParser,
  spacePermissions,
  validateParser,
  parserSecret,
} from '../knowledge/settings';
import { validateProviderUrl } from './providers';

export const agentTables = [
  'model_providers',
  'model_provider_secrets',
  'agent_settings',
  'agent_secrets',
];

export const defaultAgentSettings: AgentSettings = {
  ...defaults,
  authorizedSpaces: {},
  enhancedParser: initialParser,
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
    hostEdit: true,
    ledgerWrite: true,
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
  reranker: {
    enabled: false,
    source: 'provider',
    providerId: null,
    baseUrl: '',
    model: '',
    cloudConsentAt: null,
  },
  preferences: {
    guidelines: '',
    conventions: [],
  },
};

export function migrateAgent(db: DatabaseSync) {
  const currentVersion = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if (currentVersion >= 16) return;
  if (currentVersion < 15) {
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
  // v15 -> v16: agent_settings JSON supports hostEdit, reranker, preferences; agent_secrets supports 'reranker-custom'.
  db.exec('PRAGMA user_version=16;');
}

function isStringArray(value: unknown, maxItems: number, maxLen: number): boolean {
  return (
    Array.isArray(value) &&
    value.length <= maxItems &&
    value.every((v) => typeof v === 'string' && v.length > 0 && v.length <= maxLen)
  );
}

function validateServiceBlock(raw: unknown, label: string) {
  if (raw === undefined) return;
  const cfg = raw as Record<string, unknown>;
  if (
    !cfg ||
    typeof cfg !== 'object' ||
    Array.isArray(cfg) ||
    typeof cfg.enabled !== 'boolean' ||
    typeof cfg.source !== 'string' ||
    !['provider', 'custom', 'ollama'].includes(cfg.source) ||
    typeof cfg.model !== 'string' ||
    cfg.model.length > 200 ||
    (cfg.baseUrl !== undefined && typeof cfg.baseUrl !== 'string') ||
    (cfg.providerId !== undefined &&
      cfg.providerId !== null &&
      (typeof cfg.providerId !== 'string' || cfg.providerId.length > 64)) ||
    (cfg.cloudConsentAt !== undefined &&
      cfg.cloudConsentAt !== null &&
      !Number.isSafeInteger(cfg.cloudConsentAt))
  ) {
    throw new Error(`Agent ${label}配置格式无效。`);
  }
  if (typeof cfg.baseUrl === 'string' && cfg.baseUrl.trim()) {
    validateProviderUrl(cfg.baseUrl);
  }
}

export function validateAgentPreferences(raw: unknown) {
  if (raw === undefined) return;
  const prefs = raw as Record<string, unknown>;
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs))
    throw new Error('Agent 工作偏好格式无效。');
  if (typeof prefs.guidelines !== 'string' || prefs.guidelines.length > 1000)
    throw new Error('Agent 回答守则长度不能超过 1000 字。');
  if (!Array.isArray(prefs.conventions) || prefs.conventions.length > 30)
    throw new Error('Agent 常用约定条目最多支持 30 条。');
  const seen = new Set<string>();
  const validCategories = new Set<string>(AGENT_PREFERENCE_CATEGORIES);
  for (const item of prefs.conventions) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new Error('Agent 常用约定条目格式无效。');
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.id !== 'string' ||
      !obj.id ||
      obj.id.length > 64 ||
      seen.has(obj.id) ||
      typeof obj.category !== 'string' ||
      !validCategories.has(obj.category) ||
      typeof obj.content !== 'string' ||
      !obj.content.trim() ||
      obj.content.length > 200 ||
      !Number.isSafeInteger(obj.createdAt)
    ) {
      throw new Error('Agent 常用约定条目内容无效或超长。');
    }
    seen.add(obj.id);
  }
}

export function validateAgentTables(db: DatabaseSync) {
  if (
    !db
      .prepare('pragma table_info(model_providers)')
      .all()
      .some((r) => r.name === 'capabilitiesJson')
  )
    throw Error('备份缺少模型能力字段。');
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
    modelFlags(JSON.parse(String(row.capabilitiesJson)), models);
    providerIds.add(String(row.id));
  }
  const secretRows = db.prepare('SELECT providerId FROM model_provider_secrets').all();
  for (const row of secretRows) {
    if (!providerIds.has(String(row.providerId))) throw new Error('模型服务凭据缺少对应服务配置。');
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
      if (
        !cfg.capabilities ||
        typeof cfg.capabilities !== 'object' ||
        Array.isArray(cfg.capabilities)
      )
        throw new Error('Agent 能力开关格式无效。');
      for (const [k, v] of Object.entries(cfg.capabilities as Record<string, unknown>)) {
        if (!Object.hasOwn(defaultAgentSettings.capabilities, k) || typeof v !== 'boolean')
          throw new Error('Agent 能力开关取值无效。');
      }
    }
    if (
      cfg.allowedExternalTools !== undefined &&
      !isStringArray(cfg.allowedExternalTools, 500, 128)
    )
      throw new Error('Agent 外部工具授权列表无效。');
    if (cfg.excludedSystemIds !== undefined && !isStringArray(cfg.excludedSystemIds, 1000, 128))
      throw new Error('Agent 系统排除列表无效。');
    if (cfg.excludedDocumentIds !== undefined && !isStringArray(cfg.excludedDocumentIds, 5000, 128))
      throw new Error('Agent 文档排除列表无效。');
    if (cfg.authorizedSpaces !== undefined) spacePermissions(db, cfg.authorizedSpaces);
    if (cfg.enhancedParser !== undefined) validateParser(db, cfg.enhancedParser);
    validateServiceBlock(cfg.embedding, '向量');
    validateServiceBlock(cfg.reranker, '重排');
    portable(cfg);
    validateAgentPreferences(cfg.preferences);
  }
  for (const row of db.prepare('SELECT scope FROM agent_secrets').all()) {
    if (!['embedding-custom', 'reranker-custom', parserSecret].includes(String(row.scope)))
      throw new Error('Agent 密钥范围无效。');
  }
}
