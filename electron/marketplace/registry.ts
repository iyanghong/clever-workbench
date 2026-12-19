import { isDeepStrictEqual } from 'node:util';
import type { RegistryTool, ToolRegistry } from '../../src/marketplace-types.ts';
import {
  childFilename,
  inspectToolPackage,
  packageLimit,
  sha256,
  utf8,
  type CheckedTool,
} from './package.ts';
import {
  actionList,
  list,
  metadata,
  metadataFields,
  record,
  safePath,
  stringField,
  summary,
} from './validation.ts';

export const registryLimit = 4 * 1024 ** 2;
function timestamp(value: unknown) {
  const date = stringField(value, 64);
  if (!/^\d{4}-\d\d-\d\dT/.test(date) || !Number.isFinite(Date.parse(date)))
    throw Error('广场更新时间无效。');
  return date;
}
export function packageLocation(value: unknown) {
  const location = stringField(value, 2048);
  if (!location.startsWith('https://')) return safePath(location);
  const url = new URL(location);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.hash ||
    location.includes('\\')
  )
    throw Error('广场包链接无效。');
  return location;
}
function registryTool(value: unknown): RegistryTool {
  const raw = record(value, [
    ...metadataFields,
    'package',
    'size',
    'sha256',
    'updatedAt',
    'changelog',
  ]);
  const { sdkVersion, size, sha256: hash, changelog = '' } = raw;
  if (
    typeof sdkVersion !== 'number' ||
    !Number.isSafeInteger(sdkVersion) ||
    sdkVersion < 1 ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > packageLimit ||
    typeof hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    typeof changelog !== 'string' ||
    changelog.length > 4000
  )
    throw Error('广场工具大小、摘要、版本或版本说明无效。');
  const actions = actionList(raw.actions ?? [], (value) =>
    summary(record(value, ['name', 'title', 'mode', 'effect'])),
  );
  return {
    ...metadata(raw),
    sdkVersion,
    actions,
    package: packageLocation(raw.package),
    sha256: hash,
    size,
    updatedAt: timestamp(raw.updatedAt),
    changelog,
  };
}
export function validateRegistry(value: unknown): ToolRegistry {
  const raw = record(value, ['schemaVersion', 'name', 'description', 'updatedAt', 'tools']);
  if (raw.schemaVersion !== 1) throw Error('不支持该工具广场索引版本。');
  const tools = list(raw.tools, 2000).map(registryTool);
  if (new Set(tools.map((t) => t.id)).size !== tools.length) throw Error('工具广场中存在重复 ID。');
  return {
    schemaVersion: 1,
    name: stringField(raw.name, 100),
    description: stringField(raw.description, 1000),
    updatedAt: timestamp(raw.updatedAt),
    tools,
  };
}
export function readRegistry(bytes: Buffer) {
  if (bytes.length > registryLimit) throw Error('工具广场索引过大。');
  try {
    return validateRegistry(JSON.parse(utf8(bytes)));
  } catch (cause) {
    if (cause instanceof SyntaxError || cause instanceof TypeError)
      throw Error('工具广场索引格式无效。');
    throw cause;
  }
}
export function registryEntry(pkg: CheckedTool, updatedAt: string, changelog = ''): RegistryTool {
  const { schemaVersion, actions, entry, actionsEntry, ...meta } = pkg.manifest;
  return {
    ...meta,
    actions: actions.map(summary),
    package: childFilename(meta.id, meta.version),
    sha256: pkg.hash,
    size: pkg.bytes.length,
    updatedAt,
    changelog,
  };
}
export async function verifyDownload(entry: RegistryTool, bytes: Buffer, appVersion?: string) {
  if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256)
    throw Error('下载的工具大小或 SHA-256 与索引不一致。');
  const pkg = await inspectToolPackage(bytes, appVersion);
  const expected = registryEntry(pkg, entry.updatedAt, entry.changelog);
  if (!isDeepStrictEqual(entry, { ...expected, package: entry.package }))
    throw Error('工具清单与广场索引不一致。');
  return pkg;
}
export async function limitedResponse(response: Response, limit: number) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('读取工具源失败（HTTP ' + response.status + '），请检查地址、权限与文件大小。');
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((total += value.byteLength) > limit) throw Error('下载文件超出大小限制。');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, total);
}
