import type { DatabaseSync } from 'node:sqlite';
import type { EnhancedParserConfig, SpacePermissions } from '../../src/knowledge-types';
import { isLoopbackUrl, validateProviderUrl } from '../agent/providers';
import { validRelative } from './files';

export const initialParser: EnhancedParserConfig = {
  enabled: false,
  kind: 'docling',
  providerId: null,
  baseUrl: '',
  model: '',
  cloudConsentAt: null,
  autoScanDirectories: {},
};
export const parserSecret = 'parser-custom';
export function spacePermissions(db: DatabaseSync, input: unknown): SpacePermissions {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).length > 1000
  )
    throw Error('知识空间授权无效。');
  const result: SpacePermissions = {};
  for (const [spaceId, scope] of Object.entries(input)) {
    if (
      !/^[a-zA-Z0-9-]{1,100}$/.test(spaceId) ||
      !db.prepare('SELECT 1 FROM knowledge_spaces WHERE id=?').get(spaceId)
    )
      throw Error('指定的知识空间不存在。');
    if (scope === 'all') result[spaceId] = 'all';
    else if (Array.isArray(scope) && scope.length > 0 && scope.length <= 500)
      result[spaceId] = [...new Set(scope.map((d) => validRelative(d)))];
    else throw Error('请选择已授权目录。');
  }
  if (Buffer.byteLength(JSON.stringify(result)) > 128 * 1024)
    throw Error('授权目录过多，请缩小范围。');
  return result;
}
export function validateParser(
  db: DatabaseSync,
  input: unknown,
): asserts input is EnhancedParserConfig {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !Object.hasOwn(initialParser, k))
  )
    throw Error('增强解析配置格式无效。');
  const cfg = input as EnhancedParserConfig;
  if (
    typeof cfg.enabled !== 'boolean' ||
    !['vlm', 'docling', 'mineru'].includes(cfg.kind) ||
    typeof cfg.baseUrl !== 'string' ||
    typeof cfg.model !== 'string' ||
    cfg.model.length > 200 ||
    /[\r\n\0]/.test(cfg.model) ||
    (cfg.providerId !== null &&
      (typeof cfg.providerId !== 'string' || cfg.providerId.length > 64)) ||
    (cfg.cloudConsentAt !== null &&
      (!Number.isSafeInteger(cfg.cloudConsentAt) || cfg.cloudConsentAt < 1))
  )
    throw Error('增强解析参数无效。');
  spacePermissions(db, cfg.autoScanDirectories);
  if (cfg.baseUrl) validateProviderUrl(cfg.baseUrl);
  if (cfg.enabled) {
    if (!cfg.baseUrl || (!isLoopbackUrl(cfg.baseUrl) && !cfg.cloudConsentAt))
      throw Error('请先确认增强解析的文件外发告知。');
    if (
      cfg.kind === 'vlm' &&
      (!cfg.model ||
        !cfg.providerId ||
        !db.prepare('SELECT 1 FROM model_providers WHERE id=?').get(cfg.providerId))
    )
      throw Error('请选择已配置的视觉模型。');
  }
}
