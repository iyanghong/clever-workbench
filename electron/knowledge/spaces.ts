import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { KnowledgeSpace, SpaceAccess } from '../../src/knowledge-types';
import { canonicalDirectory, inside } from './files';

export function validateSpace(name: unknown, mode: unknown) {
  if (typeof name !== 'string' || !name.trim() || name.length > 100 || /[\\/\x00-\x1f]/.test(name))
    throw Error('请填写知识空间名称，不能使用文件路径。');
  if (mode !== 'read-write' && mode !== 'read-only') throw Error('请选择只读或可读写模式。');
}
export class Spaces {
  readonly folders = new Map<string, string[]>();
  readonly issues = new Map<string, string>();
  constructor(
    readonly db: DatabaseSync,
    readonly storage: string,
    defaultSpace: string,
  ) {
    // Kept in this generation only. sqlite.backup copies main, never the attached device database.
    db.prepare('ATTACH DATABASE ? AS device').run(path.join(storage, 'knowledge-device.sqlite'));
    db.exec(
      'CREATE TABLE IF NOT EXISTS device.bindings(spaceId TEXT PRIMARY KEY, root TEXT NOT NULL)',
    );
    if (
      !db.prepare('SELECT 1 FROM knowledge_spaces LIMIT 1').get() &&
      !db.prepare('SELECT 1 FROM documents LIMIT 1').get()
    ) {
      const id = this.add('我的知识库', 'read-write');
      try {
        fs.mkdirSync(defaultSpace, { recursive: true });
        this.bind(id, defaultSpace);
      } catch {
        this.issues.set(id, '默认目录不可用，请选择其他文件夹。');
      }
    }
  }
  list(): KnowledgeSpace[] {
    return this.db
      .prepare(
        'SELECT s.*, b.root FROM knowledge_spaces s LEFT JOIN device.bindings b ON s.id=b.spaceId ORDER BY s.isDefault DESC,s.createdAt',
      )
      .all()
      .map((row) => {
        const id = String(row.id);
        let ready = false;
        try {
          ready = !!row.root && canonicalDirectory(String(row.root)) === row.root;
        } catch {}
        return {
          id,
          name: String(row.name),
          accessMode: row.accessMode as SpaceAccess,
          isDefault: !!row.isDefault,
          autoEnhancedParse: !!row.autoEnhancedParse,
          bound: !!row.root,
          ready,
          directories: this.folders.get(id) ?? [],
          issue: this.issues.get(id),
        };
      });
  }
  get(id?: string) {
    if (id !== undefined && typeof id !== 'string') throw Error('知识空间标识无效。');
    const space = this.list().find((s) => (id === undefined ? s.isDefault : s.id === id));
    if (!space) throw Error('请选择或添加知识空间。');
    return space;
  }
  root(id: string, write = false) {
    if (!id || typeof id !== 'string') throw Error('请选择知识空间。');
    const row = this.db
      .prepare(
        'SELECT s.accessMode,b.root FROM knowledge_spaces s LEFT JOIN device.bindings b ON s.id=b.spaceId WHERE s.id=?',
      )
      .get(id);
    if (write && row?.accessMode === 'read-only') throw Error('知识空间为只读，无法修改文件。');
    try {
      if (row?.root && canonicalDirectory(String(row.root)) === row.root) return String(row.root);
    } catch {}
    throw Error('知识空间未绑定或目录不可用，请重新绑定本地目录。');
  }
  add(name: string, mode: SpaceAccess) {
    validateSpace(name, mode);
    const id = randomUUID(),
      now = Date.now();
    this.db
      .prepare(
        `INSERT INTO knowledge_spaces(id,name,accessMode,isDefault,createdAt,updatedAt)
      VALUES(?,?,?,NOT EXISTS(SELECT 1 FROM knowledge_spaces),?,?)`,
      )
      .run(id, name.trim(), mode, now, now);
    return id;
  }
  bind(id: string, folder: string) {
    this.get(id);
    const root = canonicalDirectory(folder);
    const privateDir = canonicalDirectory(path.dirname(this.storage));
    if (inside(privateDir, root) || inside(root, privateDir))
      throw Error('不能将工作台内部资料目录或其上级目录设为知识空间。');
    for (const entry of this.db
      .prepare('SELECT root FROM device.bindings WHERE spaceId<>?')
      .all(id)) {
      if (inside(String(entry.root), root) || inside(root, String(entry.root)))
        throw Error('已挂载的空间与此目录重叠，请选择其他目录。');
    }
    this.db
      .prepare('INSERT OR REPLACE INTO device.bindings(spaceId,root) VALUES(?,?)')
      .run(id, root);
    this.folders.delete(id);
    this.issues.delete(id);
  }
}
