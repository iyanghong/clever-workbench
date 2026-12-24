import type { KnowledgeLibrary } from './knowledge/library';
import { textFile } from '../src/knowledge-types';
import { documentRefOwners } from './ledger-details';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  DocumentCommand,
  DocumentEdit,
  DocumentRecord,
  DocumentSummary,
} from '../src/document-types';
import type { Ledger } from './ledger';
import { emptyContent } from '../src/domain';

export function initializeDocuments(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS documents(
    id TEXT PRIMARY KEY, title TEXT NOT NULL, markdown TEXT NOT NULL, content TEXT NOT NULL,
    projectId TEXT REFERENCES projects(id), systemId TEXT REFERENCES systems(id),
    environmentId TEXT REFERENCES environments(id), resourceId TEXT REFERENCES resources(id),
    createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER
  ); CREATE INDEX IF NOT EXISTS document_project ON documents(projectId);`);
  for (const [name, table] of [
    ['environmentId', 'environments'],
    ['resourceId', 'resources'],
  ]) {
    if (
      !db
        .prepare('PRAGMA table_info(tasks)')
        .all()
        .some((column) => column.name === name)
    )
      db.exec(`ALTER TABLE tasks ADD COLUMN ${name} TEXT REFERENCES ${table}(id)`);
  }
}
export class Documents {
  constructor(
    private db: DatabaseSync,
    private ledger: Ledger,
    private knowledge: KnowledgeLibrary,
    private validate: (value: DocumentEdit) => void,
  ) {}
  private summaries(id?: string) {
    const rows = this.db
      .prepare(
        `SELECT id,title,projectId,systemId,environmentId,resourceId,createdAt,updatedAt,deletedAt,
      spaceId,relativePath,mediaKind,extension,mimeType,contentHash,fileSize,fileMtime,missingAt,sensitivityStatus,
      sensitivityFindingsJson,scanSuspected,enhancedParseMode,
      (SELECT json_group_array(name) FROM document_tag_links l JOIN document_tags t ON l.tagId=t.id WHERE l.documentId=d.id) AS tags
      FROM documents d ${id === undefined ? '' : 'WHERE id=?'} ORDER BY updatedAt DESC,rowid DESC`,
      )
      .all(...(id === undefined ? [] : [id]));
    return rows.map(({ sensitivityFindingsJson, ...row }) => ({
      ...row,
      scanSuspected: !!row.scanSuspected,
      sensitivityFindings: JSON.parse(String(sensitivityFindingsJson)),
      tags: JSON.parse(String(row.tags)),
    })) as unknown as DocumentSummary[];
  }
  snapshot() {
    return this.summaries();
  }
  summary(id: string) {
    if (typeof id !== 'string' || !id || id.length > 100) throw new Error('文档标识无效。');
    const doc = this.summaries(id)[0];
    if (!doc) throw new Error('文档不存在。');
    return doc;
  }
  get(id: string): DocumentRecord {
    const doc = this.summary(id);
    if (!doc.spaceId) {
      const row = this.db.prepare('SELECT content,markdown FROM documents WHERE id=?').get(id)!;
      return { ...doc, markdown: String(row.markdown), content: JSON.parse(String(row.content)) };
    }
    const record: DocumentRecord = {
      ...doc,
      content: emptyContent(),
      markdown: '',
      resourceBase: `workbench-asset://knowledge/${this.knowledge.storage.split(/[\\/]/).at(-1)}/${encodeURIComponent(id)}/`,
    };
    if (!doc.missingAt && textFile(doc.extension)) {
      try {
        return { ...record, ...this.knowledge.readNote(doc) };
      } catch (cause) {
        record.fileError = cause instanceof Error ? cause.message : '文件读取失败。';
      }
    }
    return record;
  }
  searchMatches(query: string) {
    if (typeof query !== 'string' || query.length > 1000) throw new Error('查询内容无效或过长。');
    const term = query.toLowerCase().trim();
    const hits = this.knowledge.cache.search(query);
    const legacy = new Set(
      this.db
        .prepare('SELECT id FROM documents WHERE spaceId IS NULL AND instr(lower(markdown),?)>0')
        .all(term)
        .map((row) => String(row.id)),
    );
    return this.snapshot()
      .filter(
        (row) =>
          row.deletedAt === null &&
          (legacy.has(row.id) ||
            hits.has(row.id) ||
            [row.title, row.relativePath, ...(row.tags ?? [])]
              .join(' ')
              .toLowerCase()
              .includes(term)),
      )
      .map((d) => hits.get(d.id) ?? { id: d.id, snippet: '' });
  }
  search(query: string) {
    return this.searchMatches(query).map((match) => match.id);
  }
  mutate(command: DocumentCommand, now: number): string | undefined {
    if (command.type === 'document.create') {
      const context = this.ledger.resolveContext(command.context ?? {});
      const projectId =
        command.projectId === undefined
          ? context.systemId
            ? this.ledger.system(context.systemId).currentProjectId
            : null
          : command.projectId;
      const value: DocumentEdit = {
        ...context,
        projectId,
        title: command.initial?.title ?? '',
        markdown: command.initial?.markdown ?? '',
        content: command.initial?.content ?? emptyContent(),
      };
      this.validate(value);
      const id = randomUUID();
      this.db
        .prepare(
          'INSERT INTO documents(id,title,markdown,content,projectId,systemId,environmentId,resourceId,createdAt,updatedAt,deletedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          id,
          value.title.trim(),
          '',
          '',
          projectId,
          context.systemId,
          context.environmentId,
          context.resourceId,
          now,
          now,
          null,
        );
      this.knowledge.setTags(id, command.tags);
      this.knowledge.createNote(id, value.title, value.markdown, command, now);
      return id;
    }
    const old = this.summary(command.id);
    if (command.type === 'document.edit' || command.type === 'document.properties') {
      if (old.deletedAt !== null) throw new Error('请先恢复文档。');
      if (!old.spaceId) throw Error('历史文档仅供查看，请先迁出到知识空间。');
      this.validate({
        ...command,
        markdown: command.type === 'document.edit' ? command.markdown : '',
        content: emptyContent(),
      });
      const context = this.ledger.resolveContext(
        command,
        command.systemId === old.systemId &&
          command.environmentId === old.environmentId &&
          command.resourceId === old.resourceId,
      );
      const invalidRefs = documentRefOwners(this.db, String(old.id)).filter(
        (r) => context.systemId !== null && r.systemId !== context.systemId,
      );
      invalidRefs.push(
        ...this.db
          .prepare('SELECT systemId,name FROM operations WHERE documentId=?')
          .all(old.id)
          .filter(
            (r) =>
              (old.systemId !== null || context.systemId !== null) &&
              r.systemId !== context.systemId,
          ),
      );
      if (invalidRefs.length)
        throw new Error(
          `文档仍被 ${invalidRefs.map((r) => r.name).join('、')} 引用，请先解除关联再调整归属。`,
        );
      this.knowledge.setTags(old.id, command.tags);
      if (command.type === 'document.edit') {
        if (!textFile(old.extension)) throw Error('文件资料只读。');
        this.knowledge.writeNote(old, command.markdown, command, now);
        if (!old.title) this.knowledge.nameNewNote(old.id, command.title);
      }
      this.db
        .prepare(
          'UPDATE documents SET title=?,projectId=?,systemId=?,environmentId=?,resourceId=?,updatedAt=? WHERE id=?',
        )
        .run(
          command.title.trim(),

          command.projectId,
          context.systemId,
          context.environmentId,
          context.resourceId,
          now,
          old.id,
        );
    } else if (command.type === 'document.delete') {
      const refs = documentRefOwners(this.db, String(old.id));
      if (refs.length)
        throw new Error(`文档仍被 ${refs.map((r) => r.name).join('、')} 引用，请先解除关联。`);
      if (this.db.prepare('SELECT 1 FROM operations WHERE documentId=?').get(old.id))
        throw new Error('文档仍被运维记录引用，请先解除关联。');
      if (old.spaceId) throw Error('请从知识库使用系统废纸篓。');
      this.db
        .prepare('UPDATE documents SET deletedAt=? WHERE id=?')
        .run(old.deletedAt ?? now, old.id);
    } else if (old.spaceId) throw Error('请从知识库使用系统废纸篓。');
    else if (command.type === 'document.restore') {
      this.db.prepare('UPDATE documents SET deletedAt=NULL WHERE id=?').run(old.id);
    } else if (command.type === 'document.purge') {
      if (old.deletedAt === null) throw new Error('请先移入回收站。');
      this.db.prepare('DELETE FROM documents WHERE id=?').run(old.id);
    }
  }
}
