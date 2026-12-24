import type { FileSource } from './stream';
import fs from 'node:fs';
import path from 'node:path';
import { marked } from 'marked';
import type { DocumentSummary } from '../../src/document-types';
import type { SystemExportIssue } from '../../src/export-types';
import type { Store } from '../store';
import { portableMarkdown } from '../export-markdown';
import {
  assertVersion,
  describe,
  digest,
  localImageLink,
  maxFileBytes,
  maxNoteBytes,
  resolveFile,
  safeName,
  validRelative,
} from './files';

export type ExportLimits = { single: number; total: number };
export const defaultLimits: ExportLimits = { single: maxFileBytes, total: 512 * 1024 * 1024 };
type Original = FileSource & { name: string };
export type FileBundle = {
  name: string;
  originals: Original[];
  images: Map<string, Buffer>;
  markdown?: string;
};

export function exportNote(
  store: Store,
  item: DocumentSummary,
  folder: string,
  remaining: number,
  limits: ExportLimits,
  includeCopy = true,
) {
  const note = store.document(item.id);
  if (!item.spaceId)
    return { markdown: note.markdown, images: new Map<string, Buffer>(), originals: [] };
  const { doc } = store.knowledge.file(item.id);
  if (note.fileError) throw Error('笔记内容无法读取，请先在本机检查编码和大小。');
  assertVersion({ contentHash: note.contentHash!, fileMtime: note.fileMtime! }, doc);
  const images = new Map<string, Buffer>();
  const aliases = new Map<string, string>();
  const originals = new Map<string, Original>();
  let convertible = true;
  if (['md', 'markdown'].includes(doc.extension))
    marked.walkTokens(marked.lexer(note.markdown), (token) => {
      if (token.type === 'html' && !/^<br\s*\/?\s*>$/i.test(token.raw.trim())) convertible = false;
      if (token.type !== 'image' || aliases.has(token.href)) return;
      const relative = localImageLink(token.href);
      if (!relative) return;
      const ext = describe(relative).extension.replace(/^jpeg$/, 'jpg');
      const name = folder + '/' + relative;
      let file = originals.get(name);
      if (!file) {
        const resolve = () => {
          const { root, doc: current } = store.knowledge.file(item.id);
          if (current.relativePath !== doc.relativePath || current.spaceId !== doc.spaceId)
            throw Error('笔记位置已变化。');
          return resolveFile(root, path.posix.join(path.posix.dirname(doc.relativePath), relative));
        };
        const size = fs.statSync(resolve()).size;
        if (size > limits.single || size > 20 * 1024 * 1024)
          throw Error('相对图片超过单文件大小限制。');
        if (size > remaining) throw Error('相对图片会使原件总量超过上限。');
        remaining -= size;
        const image = store.knowledge.image(item.id, relative);
        if (size !== image.fileSize) throw Error('相对图片已发生变化。');
        file = {
          name,
          resolve,
          hash: image.contentHash,
          size: image.fileSize,
          mtime: image.fileMtime,
        };
        originals.set(name, file);
        if (includeCopy) images.set(image.contentHash + '.' + ext, image.bytes);
      }
      if (!['png', 'jpg', 'gif', 'webp'].includes(ext)) convertible = false;
      aliases.set(token.href, file.hash + '.' + ext);
    });
  const markdown =
    !includeCopy || !convertible
      ? undefined
      : aliases.size
        ? portableMarkdown(note.markdown, 'workbench-asset://image/', true, aliases)
        : note.markdown;
  return { markdown, images, originals: [...originals.values()] };
}

export function planFiles(
  store: Store,
  records: DocumentSummary[],
  limits = defaultLimits,
  includeCopy = false,
) {
  const issues: SystemExportIssue[] = [];
  const bundles = new Map<string, FileBundle>();
  let remaining = limits.total;
  for (const [index, item] of records.entries()) {
    if (!item.spaceId) continue;
    try {
      if (!store.knowledge.spaces.get(item.spaceId).ready)
        throw Error('知识空间未绑定或目录不可用。');
      const { doc, filename } = store.knowledge.file(item.id);
      const stats = fs.statSync(filename);
      if (stats.size > limits.single) throw Error('超过单文件大小上限。');
      if (stats.size > remaining) throw Error('原件总量超过上限。');
      if (['md', 'markdown'].includes(doc.extension) && stats.size > maxNoteBytes)
        throw Error('笔记超过 10 MB，无法核对相对路径图片。请拆分笔记后再导出。');
      if (stats.size !== doc.fileSize || stats.mtimeMs !== doc.fileMtime)
        throw Error('原文件已变化，请刷新后再导出。');
      const folder = '原文件/' + String(index + 1).padStart(3, '0') + '-' + safeName(item.title);
      const name = folder + '/' + path.posix.basename(validRelative(doc.relativePath));
      const entry: Original = {
        name,
        size: doc.fileSize,
        mtime: doc.fileMtime,
        hash: doc.contentHash,
        resolve: () => {
          const current = store.knowledge.file(item.id);
          if (current.filename !== filename || current.doc.contentHash !== doc.contentHash)
            throw Error('原文件已变化，请重新导出。');
          return current.filename;
        },
      };
      const extras =
        doc.mediaKind === 'note' && doc.fileSize <= maxNoteBytes
          ? exportNote(store, item, folder, remaining - doc.fileSize, limits, includeCopy)
          : { images: new Map<string, Buffer>(), originals: [] };
      const originals = [entry, ...extras.originals];
      if (
        new Set(originals.map((o) => o.name.normalize('NFC').toLowerCase())).size !==
        originals.length
      )
        throw Error('图片文件名在其他设备上可能冲突，请先改名。');
      remaining -= originals.reduce((total, o) => total + o.size, 0);
      bundles.set(item.id, { ...extras, name, originals });
    } catch (cause) {
      const reason =
        cause instanceof Error && !('code' in cause)
          ? cause.message
          : '文件或相对图片不可读，请检查权限与文件位置。';
      const key = digest(
        Buffer.from(JSON.stringify([item.id, item.relativePath, item.contentHash, reason])),
      );
      issues.push({
        id: item.id,
        key,
        title: item.title || '未命名文档',
        relativePath: item.relativePath ?? '',
        reason,
      });
    }
  }
  return { issues, bundles };
}
