import { marked } from 'marked';
import { verifiedStream } from './stream';
import { ParseCache } from './cache';
import { migrateNotes } from './migrate';
import { documentRefOwners } from '../ledger-details';
import { FolderMonitor } from './scan';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { DocumentSummary } from '../../src/document-types';
import type {
  DiskVersion,
  KnowledgeTarget,
  SpaceAccess,
  FileAnchor,
} from '../../src/knowledge-types';
import { textFile } from '../../src/knowledge-types';
import { Spaces, validateSpace } from './spaces';
import {
  assertVersion,
  decodeText,
  encodeEdit,
  describe,
  FileChanges,
  localImageLink,
  maxFileBytes,
  maxNoteBytes,
  readBytes,
  relativeTo,
  resolveFile,
  validRelative,
  safeName,
  unusedPath,
} from './files';

export type KnowledgeOptions = { defaultSpace?: string; workerFile?: string };
type Version = DiskVersion & { fileSize: number };

export class KnowledgeLibrary {
  readonly spaces: Spaces;
  readonly changes = new FileChanges();
  constructor(
    readonly db: DatabaseSync,
    readonly storage: string,
    readonly options: KnowledgeOptions,
  ) {
    this.spaces = new Spaces(
      db,
      storage,
      options.defaultSpace ?? path.join(storage, '..', '..', 'Knowledge'),
    );
  }
  bindDocument(id: string, spaceId: string, relativePath: string, version: Version, now: number) {
    const { extension, mimeType, mediaKind } = describe(relativePath);
    this.db
      .prepare(
        `UPDATE documents SET spaceId=?,relativePath=?,mediaKind=?,extension=?,mimeType=?,
      sensitivityStatus=CASE WHEN contentHash=? AND extension=? THEN sensitivityStatus ELSE 'clean' END,
      sensitivityFindingsJson=CASE WHEN contentHash=? AND extension=? THEN sensitivityFindingsJson ELSE '[]' END,
      scanSuspected=CASE WHEN contentHash=? AND extension=? THEN scanSuspected ELSE 0 END,
      contentHash=?,fileSize=?,fileMtime=?,missingAt=NULL,updatedAt=?,deletedAt=NULL,markdown='',content='' WHERE id=?`,
      )
      .run(
        spaceId,
        relativePath,
        mediaKind,
        extension,
        mimeType,
        version.contentHash,
        extension,
        version.contentHash,
        extension,
        version.contentHash,
        extension,
        version.contentHash,
        version.fileSize,
        version.fileMtime,
        now,
        id,
      );
  }
  createNote(
    id: string,
    title: string,
    body: string,
    target: KnowledgeTarget & { extension?: string },
    now: number,
  ) {
    const space = this.spaces.get(target.spaceId);
    const root = this.spaces.root(space.id, true);
    const ext = target.extension ?? 'md';
    if (!textFile(ext) || typeof ext !== 'string') throw Error('请选择 Markdown、文本或代码格式。');
    const bytes = Buffer.from(body);
    if (bytes.length > maxNoteBytes) throw Error('笔记超过 10 MB，请用本机应用编辑。');
    const relative = unusedPath(
      root,
      relativeTo(target.directory ?? '', safeName(title) + '.' + ext),
      (name) =>
        !!this.db
          .prepare('SELECT 1 FROM documents WHERE spaceId=? AND relativePath=?')
          .get(space.id, name),
    );
    const version = this.changes.write(resolveFile(root, relative, true), bytes);
    this.bindDocument(id, space.id, relative, version, now);
  }
  readNote(doc: Pick<DocumentSummary, 'spaceId' | 'relativePath'>) {
    const root = this.spaces.root(doc.spaceId!);
    const file = readBytes(resolveFile(root, doc.relativePath!), maxNoteBytes);
    return {
      markdown: decodeText(file.bytes),
      contentHash: file.contentHash,
      fileMtime: file.fileMtime,
      fileSize: file.fileSize,
    };
  }
  writeNote(
    doc: DocumentSummary,
    body: string,
    baseline: Partial<DiskVersion> & { relativePath?: string },
    now: number,
  ) {
    const root = this.spaces.root(doc.spaceId!, true);
    if (!textFile(doc.extension) || doc.missingAt) throw Error('仅可编辑已连接的原生笔记。');
    if (baseline.relativePath !== undefined && baseline.relativePath !== doc.relativePath)
      throw Error('文件位置已在外部修改，请确认当前路径后再保存。');
    const filename = resolveFile(root, doc.relativePath!);
    const expected = {
      contentHash: baseline.contentHash ?? doc.contentHash!,
      fileMtime: baseline.fileMtime ?? doc.fileMtime!,
    };
    const current = readBytes(filename, maxNoteBytes);
    assertVersion(current, expected);
    const bytes = encodeEdit(current.bytes, body);
    if (bytes === current.bytes) return;
    if (bytes.length > maxNoteBytes) throw Error('笔记超过 10 MB，请用本机应用编辑。');
    this.bindDocument(
      doc.id,
      doc.spaceId!,
      doc.relativePath!,
      this.changes.write(filename, bytes, expected),
      now,
    );
  }
  setTags(id: string, tags: unknown) {
    if (tags === undefined) return;
    if (
      !Array.isArray(tags) ||
      tags.length > 50 ||
      tags.some((t) => typeof t !== 'string' || !t.trim() || t.length > 80 || /[\r\n\x00]/.test(t))
    )
      throw Error('标签无效，每份文档最多 50 个标签，每个不超过 80 字。');
    this.db.prepare('DELETE FROM document_tag_links WHERE documentId=?').run(id);
    for (const tag of tags) {
      this.db
        .prepare('INSERT OR IGNORE INTO document_tags VALUES (?,?)')
        .run(randomUUID(), tag.trim());
      this.db
        .prepare(
          'INSERT OR IGNORE INTO document_tag_links SELECT ?,id FROM document_tags WHERE name=?',
        )
        .run(id, tag.trim());
    }
    this.db.exec(
      'DELETE FROM document_tags WHERE id NOT IN (SELECT tagId FROM document_tag_links)',
    );
  }
  transaction<T>(job: () => T, scheduleParse = true): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = job();
      this.db.exec(
        `INSERT INTO preferences(key,value) VALUES('revision','1') ON CONFLICT(key) DO UPDATE SET value=CAST(value+1 AS TEXT); COMMIT`,
      );
      this.changes.commit();
      if (scheduleParse) this.schedule();
      return result;
    } catch (error) {
      this.rollback(error);
    }
  }
  rollback(error: unknown): never {
    this.changes.rollback();
    // SQLITE_FULL and RAISE(ROLLBACK) can end the transaction themselves.
    if (this.db.isTransaction) this.db.exec('ROLLBACK');
    const failure = error as { code?: string; errcode?: number } | undefined;
    if (
      failure?.code === 'ENOSPC' ||
      failure?.code === 'EDQUOT' ||
      (failure?.code === 'ERR_SQLITE_ERROR' && failure.errcode === 13)
    )
      throw Error('磁盘空间不足，请释放空间后重试。');
    if (['EACCES', 'EPERM', 'EROFS'].includes(failure?.code ?? ''))
      throw Error('无法写入所选目录，请检查文件权限或改选可写目录。');
    if (failure?.code === 'EBUSY') throw Error('文件正在使用，请关闭占用它的应用后重试。');
    throw error;
  }
  migrate(folder: string, trash: 'export' | 'discard') {
    return migrateNotes(this, folder, trash);
  }
  mount(folder: string, name: string, accessMode: SpaceAccess) {
    return this.transaction(() => {
      const id = this.spaces.add(name, accessMode);
      this.spaces.bind(id, folder);
      return id;
    });
  }
  rebind(id: string, folder: string) {
    this.transaction(() => this.spaces.bind(id, folder));
  }
  configure(
    id: string,
    name: string,
    mode: SpaceAccess,
    isDefault: boolean,
    autoEnhancedParse?: boolean,
  ) {
    this.transaction(() => this.applyConfiguration(id, name, mode, isDefault, autoEnhancedParse));
  }
  applyConfiguration(
    id: string,
    name: string,
    mode: SpaceAccess,
    isDefault: boolean,
    autoEnhancedParse?: boolean,
  ) {
    this.spaces.get(id);
    validateSpace(name, mode);
    if (
      typeof isDefault !== 'boolean' ||
      (autoEnhancedParse !== undefined && typeof autoEnhancedParse !== 'boolean')
    )
      throw Error('知识空间选项无效。');
    if (isDefault) this.db.exec('UPDATE knowledge_spaces SET isDefault=0');
    this.db
      .prepare(
        `UPDATE knowledge_spaces SET name=?,accessMode=?,isDefault=max(isDefault,?),autoEnhancedParse=coalesce(?,autoEnhancedParse),updatedAt=? WHERE id=?`,
      )
      .run(
        name.trim(),
        mode,
        Number(isDefault),
        autoEnhancedParse === undefined ? null : Number(autoEnhancedParse),
        Date.now(),
        id,
      );
  }
  detach(id: string) {
    this.spaces.get(id);
    this.transaction(() => this.db.prepare('DELETE FROM device.bindings WHERE spaceId=?').run(id));
    this.spaces.folders.delete(id);
  }
  folder(id: string, directory: string) {
    const root = this.spaces.root(id, true);
    const filename = resolveFile(root, directory, true);
    if (fs.existsSync(filename)) throw Error('已有同名目录或文件。');
    fs.mkdirSync(filename);
    this.spaces.folders.set(id, [...(this.spaces.folders.get(id) ?? []), directory]);
  }
  file(id: string, write = false) {
    if (!id || typeof id !== 'string' || id.length > 100) throw Error('知识文档标识无效。');
    const doc = this.db
      .prepare('SELECT * FROM documents WHERE id=? AND deletedAt IS NULL')
      .get(id) as unknown as DocumentSummary & FileAnchor;
    if (!doc?.spaceId || doc.missingAt) throw Error('文档已失联或未迁出，请先重新定位。');
    const root = this.spaces.root(doc.spaceId, write);
    const filename = resolveFile(root, doc.relativePath);
    if (!fs.statSync(filename).isFile()) throw Error('此路径已不再是文件。');
    return { doc, root, filename };
  }
  // The first real title gives an app-created untitled note a useful on-disk name.
  // Imported files keep their original names even if their display title changes.
  nameNewNote(id: string, title: string) {
    if (!title.trim()) return;
    const { root, filename, doc } = this.file(id, true);
    const { dir, name, ext } = path.posix.parse(doc.relativePath);
    if (doc.title || !/^未命名文档(?: \(\d+\))?$/.test(name) || doc.mediaKind !== 'note') return;
    const desired = relativeTo(dir, safeName(title) + ext);
    if (desired === doc.relativePath) return;
    const target = unusedPath(
      root,
      desired,
      (next) =>
        !!this.db
          .prepare('SELECT 1 FROM documents WHERE spaceId=? AND relativePath=?')
          .get(doc.spaceId, next),
    );
    const mtime = this.changes.move(filename, resolveFile(root, target, true));
    this.db
      .prepare('UPDATE documents SET relativePath=?,fileMtime=? WHERE id=?')
      .run(target, mtime, id);
  }
  private copyLinkedImages(doc: FileAnchor & { id: string }, root: string, target: string) {
    const directory = path.posix.dirname(target);
    if (
      directory === path.posix.dirname(doc.relativePath) ||
      !['md', 'markdown'].includes(doc.extension)
    )
      return;
    const note = this.readNote(doc);
    assertVersion(note, doc);
    const links = new Set<string>();
    marked.walkTokens(marked.lexer(note.markdown), (token) => {
      if (token.type !== 'image') return;
      const name = localImageLink(token.href);
      if (name) links.add(name);
    });
    for (const link of links) {
      const { bytes } = this.image(doc.id, link);
      const file = path.posix.join(directory, link);
      let folder = '';
      for (const piece of file.split('/').slice(0, -1)) {
        folder = relativeTo(folder, piece);
        const dir = resolveFile(root, folder, true);
        if (!fs.existsSync(dir)) this.changes.directory(dir);
      }
      const filename = resolveFile(root, file, true);
      if (!fs.existsSync(filename)) this.changes.write(filename, bytes);
      else if (!readBytes(filename, 20 * 1024 * 1024).bytes.equals(bytes))
        throw Error('目标目录内有同名但内容不同的图片，已取消移动。');
    }
  }
  move(id: string, target: string) {
    const { root, doc, filename } = this.file(id, true);
    if (target === doc.relativePath) return;
    const to = resolveFile(root, target, true);
    if (describe(target).extension !== doc.extension) throw Error('请保留原文件扩展名。');
    if (
      fs.existsSync(to) ||
      this.db
        .prepare('SELECT 1 FROM documents WHERE spaceId=? AND relativePath=?')
        .get(doc.spaceId, target)
    )
      throw Error('目标位置已有同名文件或失联记录。');
    this.transaction(() => {
      const current = fs.statSync(filename);
      if (current.size !== doc.fileSize || current.mtimeMs !== doc.fileMtime)
        throw Error('文件已在外部修改，请刷新后重试。');
      this.copyLinkedImages(doc, root, target);
      const mtime = this.changes.move(filename, to);
      this.db
        .prepare('UPDATE documents SET relativePath=?,title=?,fileMtime=?,updatedAt=? WHERE id=?')
        .run(target, path.posix.parse(target).name, mtime, Date.now(), id);
    });
  }
  image(id: string, relative: string) {
    const { root, doc } = this.file(id);
    if (!['md', 'markdown'].includes(doc.extension) || typeof relative !== 'string')
      throw Error('此文档不支持相对路径图片。');
    const file = validRelative(relative.replace(/^\.\//, ''));
    const { mediaKind, mimeType } = describe(file);
    if (mediaKind !== 'image') throw Error('仅允许读取图片。');
    const target = path.posix.join(path.posix.dirname(doc.relativePath), file);
    return { ...readBytes(resolveFile(root, target), 20 * 1024 * 1024), mimeType };
  }
  importImage(id: string, name: string, bytes: Buffer) {
    const { root, doc } = this.file(id, true);
    if (!['md', 'markdown'].includes(doc.extension)) throw Error('请在 Markdown 笔记中插入图片。');
    const folder = path.posix.join(path.posix.dirname(doc.relativePath), 'assets');
    const directory = resolveFile(root, folder, true);
    this.transaction(() => {
      if (!fs.existsSync(directory)) this.changes.directory(directory);
      const target = resolveFile(root, relativeTo(folder, name), true);
      if (!fs.existsSync(target)) this.changes.write(target, bytes);
      else if (!readBytes(target, 20 * 1024 * 1024).bytes.equals(bytes))
        throw Error('图片文件已被其他内容占用。');
    });
    return './assets/' + name;
  }
  readonly monitor = new FolderMonitor(this);
  refresh(spaceId?: string) {
    return this.monitor.refresh(spaceId);
  }
  registerFile(spaceId: string, relativePath: string, version: Version) {
    const id = randomUUID(),
      now = Date.now();
    this.db
      .prepare(
        "INSERT INTO documents(id,title,markdown,content,createdAt,updatedAt) VALUES(?,?,'','',?,?)",
      )
      .run(id, path.posix.parse(relativePath).name, now, now);
    this.bindDocument(id, spaceId, relativePath, version, now);
    return id;
  }
  importFile(spaceId: string, directory: string, name: string, bytes: Uint8Array) {
    const root = this.spaces.root(spaceId, true);
    if (!(bytes instanceof Uint8Array) || bytes.length > maxFileBytes)
      throw Error('导入文件不能超过 100 MB。更大的文件可从系统文件夹添加。');
    const relative = unusedPath(
      root,
      relativeTo(directory, name),
      (next) =>
        !!this.db
          .prepare('SELECT 1 FROM documents WHERE spaceId=? AND relativePath=?')
          .get(spaceId, next),
    );
    if (describe(relative).mediaKind === 'other') throw Error('暂不支持此文件格式。');
    return this.transaction(() =>
      this.registerFile(
        spaceId,
        relative,
        this.changes.write(resolveFile(root, relative, true), Buffer.from(bytes)),
      ),
    );
  }
  references(id: string) {
    return [
      ...documentRefOwners(this.db, id),
      ...this.db.prepare('SELECT name,systemId FROM operations WHERE documentId=?').all(id),
    ];
  }
  assertUnreferenced(id: string) {
    const owners = this.references(id);
    if (owners.length)
      throw Error('文档仍被 ' + owners.map((r) => r.name).join('、') + ' 引用，请先解除关联。');
  }
  relocate(id: string, target: string) {
    const doc = this.db
      .prepare('SELECT spaceId,missingAt,extension FROM documents WHERE id=?')
      .get(id);
    if (!doc?.missingAt || !doc.spaceId) throw Error('请选择失联文档。');
    const root = this.spaces.root(String(doc.spaceId));
    const filename = resolveFile(root, target);
    if (describe(target).extension !== doc.extension) throw Error('请选择相同格式的文件。');
    const version = readBytes(filename);
    const existing = this.db
      .prepare('SELECT * FROM documents WHERE spaceId=? AND relativePath=?')
      .get(doc.spaceId, target);
    this.transaction(() => {
      if (existing && existing.id !== id) {
        this.assertUnreferenced(String(existing.id));
        if (
          existing.systemId ||
          existing.projectId ||
          existing.environmentId ||
          existing.resourceId ||
          existing.missingAt ||
          this.db.prepare('SELECT 1 FROM document_tag_links WHERE documentId=?').get(existing.id) ||
          this.db.prepare('SELECT 1 FROM agent_settings WHERE instr(value,?)>0').get(existing.id) ||
          existing.title !== path.posix.parse(target).name
        )
          throw Error('目标文件已有独立的业务资料，不能合并，请另选文件。');
        this.db.prepare('DELETE FROM documents WHERE id=?').run(existing.id);
      }
      this.bindDocument(id, String(doc.spaceId), target, version, Date.now());
    });
  }
  deleting = false;
  async trash(
    id: string,
    trashItem: (filename: string) => Promise<void>,
    expected?: DiskVersion & { relativePath: string },
  ) {
    const { filename, doc } = this.file(id, true);
    this.assertUnreferenced(id);
    if (this.deleting) throw Error('正在移入系统废纸篓，请稍候。');
    if (expected) {
      if (expected.relativePath !== doc.relativePath)
        throw Error('文件位置已变化，请重新确认删除。');
      assertVersion(doc, expected);
    }
    this.deleting = true;
    try {
      const resolve = () => {
        const current = this.file(id, true);
        assertVersion(current.doc, doc);
        return current.filename;
      };
      const stream = verifiedStream(
        { hash: doc.contentHash, size: doc.fileSize, mtime: doc.fileMtime, resolve },
        () => {
          if (!this.db.isOpen) throw Error('资料已切换。');
        },
      );
      for await (const _block of stream) {
        /* Only the verified original may be trashed. */
      }
      this.assertUnreferenced(id);
      if (resolve() !== filename) throw Error('文件位置已变化，请重新确认删除。');
      await trashItem(filename);
      if (!this.db.isOpen) throw Error('资料已切换。');
      this.transaction(() => {
        this.assertUnreferenced(id);
        this.db
          .prepare('DELETE FROM documents WHERE id=? AND relativePath=? AND spaceId=?')
          .run(id, doc.relativePath, doc.spaceId);
      });
    } finally {
      this.deleting = false;
    }
  }
  forget(id: string) {
    this.assertUnreferenced(id);
    this.transaction(() => {
      if (
        !this.db.prepare('DELETE FROM documents WHERE id=? AND missingAt IS NOT NULL').run(id)
          .changes
      )
        throw Error('只能清理已失联的记录。');
    });
  }
  approve(id: string, hash: string) {
    const { doc, filename } = this.file(id);
    if (
      doc.contentHash !== hash ||
      readBytes(filename).contentHash !== hash ||
      doc.sensitivityStatus !== 'pending-review'
    )
      throw Error('文件已变化或无需审核，请刷新后重新检查。');
    this.transaction(() =>
      this.db
        .prepare("UPDATE documents SET sensitivityStatus='approved' WHERE id=? AND contentHash=?")
        .run(id, hash),
    );
  }
  preview(id: string, hash: string, check: () => void = () => {}) {
    const { doc, filename } = this.file(id);
    if (hash !== doc.contentHash) throw Error('文件已变化，请刷新后重试。');
    if (!['image', 'pdf', 'word', 'ppt', 'excel'].includes(doc.mediaKind))
      throw Error('该文件类型不支持预览。');
    if (doc.fileSize > maxFileBytes) throw Error('文件过大，请用本机应用打开。');
    if (
      ['word', 'ppt', 'excel'].includes(doc.mediaKind) &&
      !this.cache.canPreview(id, hash, doc.extension)
    )
      throw Error('文件尚未通过本机解析校验。');
    const resolve = () => {
      const current = this.file(id);
      if (
        current.filename !== filename ||
        current.doc.contentHash !== hash ||
        current.doc.fileMtime !== doc.fileMtime
      )
        throw Error('文件已变化，请刷新后重试。');
      return current.filename;
    };
    const stream = verifiedStream(
      { size: doc.fileSize, mtime: doc.fileMtime, hash, resolve },
      check,
    );
    return {
      stream,
      contentHash: hash,
      fileMtime: doc.fileMtime,
      fileSize: doc.fileSize,
      mimeType: doc.mimeType,
    };
  }
  async external(id: string, mode: 'open' | 'reveal', action: (filename: string) => Promise<void>) {
    const { doc, filename } = this.file(id);
    if (mode !== 'open' && mode !== 'reveal') throw Error('文件操作无效。');
    if (
      mode === 'open' &&
      !['pdf', 'image', 'word', 'ppt', 'excel', 'legacy-office', 'note'].includes(doc.mediaKind)
    )
      throw Error('此格式请在文件夹中使用文本编辑器打开。');
    await action(filename);
  }
  ledgerSource(id: string) {
    const file = this.file(id);
    if (!['docx', 'xlsx', 'csv'].includes(file.doc.extension))
      throw Error('仅支持 Word、Excel 和 CSV 文件。');
    if (readBytes(file.filename, 20 * 1024 * 1024).contentHash !== file.doc.contentHash)
      throw Error('文件已更改，请刷新后再导入。');
    return file;
  }
  private cacheInstance?: ParseCache;
  private scheduled?: ReturnType<typeof setTimeout>;
  private listener?: () => void;
  onExtracted?: (id: string) => void;
  get cache() {
    return (this.cacheInstance ??= new ParseCache(this));
  }
  parsePending() {
    return this.cache.run();
  }
  parsed(id: string) {
    const { doc } = this.file(id);
    return this.cache.get(id, doc.contentHash);
  }
  sheet(id: string, name: string, offset: number, limit: number, query: string) {
    return this.cache.sheet(this.file(id).doc, name, offset, limit, query);
  }
  onParsed(listener: () => void) {
    this.listener = listener;
    this.schedule();
  }
  notify() {
    this.listener?.();
  }
  schedule() {
    if (!this.listener) return;
    clearTimeout(this.scheduled);
    this.scheduled = setTimeout(
      () =>
        void this.parsePending().catch(() => {
          for (const space of this.spaces.list())
            this.spaces.issues.set(space.id, '本机解析缓存暂不可用，请检查磁盘后刷新。');
        }),
      120,
    );
    this.scheduled.unref?.();
  }
  async stopBackground() {
    this.listener = undefined;
    this.onExtracted = undefined;
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.monitor.close();
    await Promise.race([
      Promise.allSettled([
        this.monitor.whenIdle(),
        this.cacheInstance?.stopWorker() ?? Promise.resolve(),
      ]),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        timer.unref?.();
      }),
    ]);
  }
  close() {
    this.listener = undefined;
    this.onExtracted = undefined;
    clearTimeout(this.scheduled);
    this.scheduled = undefined;
    this.monitor.close();
    this.cacheInstance?.close();
  }
}
