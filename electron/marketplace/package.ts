import { crc32 } from 'node:zlib';
import { XMLValidator } from 'fast-xml-parser';
import { ZipFile } from 'yazl';
import type { ToolManifest } from '../../src/marketplace-types.ts';
import {
  manifest as parseManifest,
  safePath,
  record,
  list,
  stringField,
  version,
  toolId,
} from './validation.ts';
import { createHash } from 'node:crypto';
import { fromBufferPromise } from 'yauzl';
import { buffer } from 'node:stream/consumers';
// Only the small, strictly static subset below can become an <img> in the trusted UI.
export function staticIcon(data?: Buffer) {
  if (!data || data.length > 64 * 1024) return;
  try {
    const source = utf8(data).trim();
    if (
      !/^<svg\b/.test(source) ||
      /[&\\]|<!|<\?|url\s*\(/i.test(source) ||
      XMLValidator.validate(source) !== true
    )
      return;
    if (
      source
        .replace(
          /<\/?(?:svg|g|path|circle|ellipse|rect|line|polyline|polygon)\b(?:\s+(?:viewBox|xmlns|width|height|fill|fill-rule|opacity|stroke|stroke-width|stroke-linecap|stroke-linejoin|d|x|y|cx|cy|r|rx|ry|x1|x2|y1|y2|points|transform)\s*=\s*(?:"[^"<>]*"|'[^'<>]*'))*\s*\/?>/g,
          '',
        )
        .trim()
    )
      return;
    return 'data:image/svg+xml;base64,' + data.toString('base64');
  } catch {
    return;
  }
}

export const packageLimit = 20 * 1024 ** 2;
export const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
export const utf8 = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);

async function archive(bytes: Buffer, limit: number, expanded: number, count: number) {
  if (bytes.length > limit) throw Error('压缩包超过大小限制。');
  const zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
  try {
    const files = new Map<string, Buffer>();
    const seen = new Map<string, { path: string; dir: boolean; explicit: boolean }>();
    let total = 0;
    if (zip.entryCount > count) throw Error('压缩包文件数量超限。');
    for await (const entry of zip.eachEntry()) {
      if ((total += entry.uncompressedSize) > expanded) throw Error('解压后大小超限。');
      const directory = entry.fileName.endsWith('/');
      const name = safePath(directory ? entry.fileName.slice(0, -1) : entry.fileName);
      const kind = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (
        (kind !== 0 && kind !== (directory ? 0o040000 : 0o100000)) ||
        entry.externalFileAttributes & 0x400 ||
        entry.isEncrypted() ||
        ![0, 8].includes(entry.compressionMethod) ||
        (directory && entry.uncompressedSize)
      )
        throw Error('工具包不允许链接、特殊文件或加密项目。');
      const header = await zip.readLocalFileHeaderPromise(entry);
      if (
        utf8(entry.fileNameRaw) !== entry.fileName ||
        !header.fileName.equals(entry.fileNameRaw) ||
        header.compressionMethod !== entry.compressionMethod ||
        header.generalPurposeBitFlag !== entry.generalPurposeBitFlag
      )
        throw Error('工具包文件名或压缩信息不一致。');
      let path = '';
      for (const part of name.split('/')) {
        path = path ? path + '/' + part : part;
        const key = path.normalize('NFC').toLowerCase(),
          dir = directory || path !== name,
          old = seen.get(key);
        if (old && (old.path !== path || old.dir !== dir || (old.explicit && path === name)))
          throw Error('工具包包含重名或冲突路径。');
        seen.set(key, { path, dir, explicit: !!old?.explicit || path === name });
      }
      if (directory) continue;
      const data = await buffer(await zip.openReadStreamPromise(entry));
      if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc32)
        throw Error('工具包文件校验失败。');
      files.set(entry.fileName, data);
    }
    return files;
  } finally {
    zip.close();
  }
}

export async function inspectToolPackage(bytes: Buffer, appVersion?: string) {
  const files = await archive(bytes, packageLimit, 50 * 1024 ** 2, 500);
  const content = files.get('manifest.json');
  if (!content) throw Error('工具包缺少 manifest.json。');
  if (content.length > 512 * 1024) throw Error('工具清单过大。');
  const manifest = parseManifest(JSON.parse(utf8(content)), appVersion);
  if (manifest.actionsEntry && !files.has(manifest.actionsEntry))
    throw Error('工具包缺少无头入口。');
  if (!files.has(manifest.entry)) throw Error('工具包缺少界面入口。');
  utf8(files.get(manifest.entry)!);
  return {
    manifest,
    files,
    hash: sha256(bytes),
    bytes,
    iconData: staticIcon(files.get(manifest.icon ?? '')),
  };
}
export type CheckedTool = Awaited<ReturnType<typeof inspectToolPackage>>;

export const bundleLimit = 200 * 1024 ** 2;
export async function makeZip(files: Map<string, Buffer>) {
  const zip = new ZipFile();
  const bytes = buffer(zip.outputStream);
  for (const [name, data] of files) {
    zip.addBuffer(data, safePath(name), {
      mtime: new Date(2020, 0, 1),
      forceDosTimestamp: true,
      compress: !name.endsWith('.cwbtool'),
    });
  }
  zip.end();
  return bytes;
}
export const childFilename = (id: string, version: string) =>
  'packages/' + id + '-' + version + '.cwbtool';
export async function createBundle(packages: Buffer[]) {
  if (
    !packages.length ||
    packages.length > 50 ||
    packages.reduce((total, b) => total + b.length, 0) > bundleLimit
  )
    throw Error('合集最多 50 项、总大小不超过 200 MB。');
  const files = new Map<string, Buffer>(),
    tools = [],
    seen = new Set<string>();
  for (const bytes of packages) {
    const {
      manifest: { id, name, version },
      hash,
    } = await inspectToolPackage(bytes);
    if (seen.has(id)) throw Error('合集内工具 ID 重复。');
    seen.add(id);
    const file = childFilename(id, version);
    tools.push({ id, name, version, file, sha256: hash, size: bytes.length });
    files.set(file, bytes);
  }
  files.set(
    'bundle.json',
    Buffer.from(JSON.stringify({ schemaVersion: 1, exportedAt: new Date().toISOString(), tools })),
  );
  const bytes = await makeZip(files);
  if (bytes.length > bundleLimit) throw Error('合集超过 200 MB，请分批导出。');
  return bytes;
}
export type PackageEntry = {
  id: string;
  name: string;
  version: string;
  sha256: string;
  size: number;
  manifest?: ToolManifest;
  bytes?: Buffer;
  error?: string;
};
export async function inspectBundle(bytes: Buffer, appVersion: string): Promise<PackageEntry[]> {
  const files = await archive(bytes, bundleLimit, bundleLimit + 512 * 1024, 52);
  const data = files.get('bundle.json');
  if (!data || data.length > 512 * 1024) throw Error('合集缺少有效的 bundle.json。');
  const root = record(JSON.parse(utf8(data)), ['schemaVersion', 'exportedAt', 'tools']);
  const items = list(root.tools, 50);
  if (
    root.schemaVersion !== 1 ||
    !Number.isFinite(Date.parse(stringField(root.exportedAt))) ||
    !items.length ||
    files.size !== items.length + 1
  )
    throw Error('合集清单或文件数量无效。');
  const seen = new Set<string>(),
    results: PackageEntry[] = [];
  for (const item of items) {
    const r = record(item, ['id', 'name', 'version', 'file', 'sha256', 'size']);
    const id = toolId(r.id),
      name = stringField(r.name, 100),
      v = version(r.version),
      file = safePath(r.file);
    if (seen.has(id) || file !== childFilename(id, v) || !files.has(file))
      throw Error('合集包含重复工具或文件路径与清单不符。');
    seen.add(id);
    const entry: PackageEntry = {
      id,
      name,
      version: v,
      sha256: stringField(r.sha256, 64),
      size: typeof r.size === 'number' ? r.size : 0,
    };
    try {
      const child = files.get(file)!;
      if (child.length !== r.size || sha256(child) !== r.sha256)
        throw Error('子包大小或 SHA-256 校验失败。');
      const pkg = await inspectToolPackage(child, appVersion);
      if (pkg.manifest.id !== id || pkg.manifest.name !== name || pkg.manifest.version !== v)
        throw Error('子包与合集清单不一致。');
      entry.manifest = pkg.manifest;
      entry.bytes = child;
    } catch (cause) {
      entry.error = cause instanceof Error ? cause.message : '子包无效。';
    }
    results.push(entry);
  }
  return results;
}
