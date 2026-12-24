import fs from 'node:fs';
import { marked } from 'marked';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { KnowledgeLibrary } from './library';
import { digest, readBytes, resolveFile, safeName, unusedPath } from './files';

// Mark each occurrence in a temporary parse. Match by occurrence rather than
// URL: a code example and a real image may contain exactly the same link.
// Only replace the identified destinations in the original, byte-preserving text.
function migrateImageLinks(source: string, copy: (name: string) => string) {
  if (!source.includes('workbench-asset://image/')) return source;
  const pattern = /workbench-asset:\/\/image\/([a-f0-9]{64}\.(?:png|jpg|webp|gif))/g;
  const prefix = 'workbench-asset://' + randomUUID() + '/';
  const indices = new Map<string, number>();
  const indexed = source.replace(pattern, () => {
    const marker = prefix + indices.size;
    indices.set(marker, indices.size);
    return marker;
  });
  const destinations = new Set<number>();
  marked.walkTokens(marked.lexer(indexed), (token) => {
    if (token.type !== 'image' && token.type !== 'link') return;
    const index = indices.get(token.href);
    if (index !== undefined) destinations.add(index);
  });
  let index = 0;
  const copied = new Map<string, string>();
  return source.replace(pattern, (original, name: string) => {
    if (!destinations.has(index++)) return original;
    if (!copied.has(name)) copied.set(name, copy(name));
    return copied.get(name)!;
  });
}

export function migrateNotes(
  library: KnowledgeLibrary,
  folder: string,
  trash: 'export' | 'discard',
) {
  if (trash !== 'export' && trash !== 'discard') throw Error('请选择旧回收站文档的处理方式。');
  const db = library.db;
  const rows = db
    .prepare(
      `SELECT d.id,d.title,d.deletedAt,d.markdown,d.content,s.name AS systemName FROM documents d
    LEFT JOIN systems s ON d.systemId=s.id WHERE d.spaceId IS NULL ORDER BY d.rowid`,
    )
    .all();
  if (!rows.length) throw Error('已完成迁出。');
  return library.transaction(() => {
    const spaceId = library.spaces.add('迁出的笔记', 'read-write');
    library.spaces.bind(spaceId, folder);
    const root = library.spaces.root(spaceId, true);
    const ensure = (dir: string) => {
      const target = resolveFile(root, dir, true);
      if (!fs.existsSync(target)) library.changes.directory(target);
      else if (!fs.statSync(target).isDirectory())
        throw Error('迁出目录被文件占用，请选择其他目标。');
    };
    for (const row of rows) {
      const id = String(row.id);
      if (row.deletedAt !== null && trash === 'discard') {
        library.assertUnreferenced(id);
        db.prepare('DELETE FROM documents WHERE id=?').run(id);
        continue;
      }
      const group = row.deletedAt !== null ? '_migrated_trash/' : '';
      if (group) ensure('_migrated_trash');
      const dir = group + (row.systemName ? safeName(String(row.systemName)) : '通用');
      ensure(dir);
      const source = String(row.markdown);
      if (!source && /"(?:text|image)"/.test(String(row.content)))
        throw Error('历史文档缺少 Markdown 正文，请先检查原始备份。');
      const markdown = migrateImageLinks(source, (name) => {
        const images = dir + '/assets';
        ensure(images);
        let data: Buffer;
        try {
          const file = readBytes(
            resolveFile(fs.realpathSync.native(library.storage), 'assets/' + name),
            20 * 1024 * 1024,
          );
          if (digest(file.bytes) !== name.split('.')[0]) throw Error();
          data = file.bytes;
        } catch {
          throw Error(
            '“' + String(row.title) + '”的原图片缺失或损坏，已取消迁出，请检查附件后重试。',
          );
        }
        const dest = resolveFile(root, images + '/' + name, true);
        if (!fs.existsSync(dest)) library.changes.write(dest, data);
        else if (!readBytes(dest, 20 * 1024 * 1024).bytes.equals(data))
          throw Error('已有同名图片且内容不同，请改选目录。');
        return './assets/' + name;
      });
      const relative = unusedPath(root, dir + '/' + safeName(String(row.title)) + '.md');
      const version = library.changes.write(
        resolveFile(root, relative, true),
        Buffer.from(markdown),
      );
      library.bindDocument(id, spaceId, relative, version, Date.now());
    }
    return spaceId;
  });
}
