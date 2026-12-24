import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  FileAnchor,
  KnowledgeSearchMatch,
  ParsedDocument,
  ParserKind,
  SheetPage,
} from '../../src/knowledge-types';
import type { Extraction } from './parse-text';
import type { KnowledgeLibrary } from './library';
import { ParseWorker } from './pipeline';
import { textFile } from '../../src/knowledge-types';

type Source = FileAnchor & { id: string };
const signature = 'office-pdf-text/3';
const normalized = (v: string) => v.normalize('NFKC').toLowerCase();
function fromRow(row: Record<string, unknown>): ParsedDocument {
  return {
    contentHash: String(row.contentHash),
    parserKind: row.parserKind as ParserKind,
    parsedAt: Number(row.parsedAt),
    status: row.status as ParsedDocument['status'],
    error: row.error ? String(row.error) : undefined,
    scanSuspected: !!row.scanSuspected,
    markdown: String(row.structuredMarkdown),
    sections: JSON.parse(String(row.locatorMapJson)),
  };
}

export class ParseCache {
  private db: DatabaseSync;
  private fts = true;
  private worker: ParseWorker;
  private pending?: Promise<void>;
  private again = false;
  private stopped = false;
  constructor(private library: KnowledgeLibrary) {
    this.worker = new ParseWorker(library.options.workerFile);
    this.db = new DatabaseSync(path.join(library.storage, 'agent-local.sqlite'));
    this.db.exec(`PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS document_parse_cache(
        documentId TEXT PRIMARY KEY,contentHash TEXT NOT NULL,parserKind TEXT NOT NULL,parserSignature TEXT NOT NULL,
        status TEXT NOT NULL,error TEXT,scanSuspected INTEGER NOT NULL,structuredMarkdown TEXT NOT NULL,locatorMapJson TEXT NOT NULL,parsedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS document_native_preview(documentId TEXT PRIMARY KEY,contentHash TEXT NOT NULL,locationsJson TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS document_sheet_rows(documentId TEXT NOT NULL,sheet TEXT NOT NULL,rowNumber INTEGER NOT NULL,cells TEXT NOT NULL,PRIMARY KEY(documentId,sheet,rowNumber));
      CREATE TABLE IF NOT EXISTS document_sheets(documentId TEXT NOT NULL,sheet TEXT NOT NULL,columns INTEGER NOT NULL,merges INTEGER NOT NULL,PRIMARY KEY(documentId,sheet));`);
    try {
      this.ensureFullTextIndex();
    } catch {
      // Without FTS5 (or if the index cannot be rebuilt) local substring search still works.
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      this.fts = false;
    }
  }
  private ensureFullTextIndex() {
    const columns = this.db.prepare('PRAGMA table_info(document_text_fts)').all();
    if (columns.length === 2 && columns[0].name === 'documentId' && columns[1].name === 'body')
      return;
    // Earlier per-section rows omitted PDF bookmarks. Rebuild from the same structured
    // text used for exact matches, preserving enhanced results and native previews.
    this.db.exec(`BEGIN IMMEDIATE;
      DROP TABLE IF EXISTS document_text_fts;
      CREATE VIRTUAL TABLE document_text_fts USING fts5(documentId UNINDEXED,body,tokenize='trigram');`);
    const add = this.db.prepare('INSERT INTO document_text_fts VALUES(?,?)');
    for (const row of this.db
      .prepare('SELECT documentId,structuredMarkdown FROM document_parse_cache')
      .iterate()) {
      add.run(row.documentId, normalized(String(row.structuredMarkdown)));
    }
    this.db.exec('COMMIT');
  }
  private drop(id: string, keepPreview = false) {
    for (const table of keepPreview
      ? ['document_parse_cache']
      : [
          'document_parse_cache',
          'document_sheet_rows',
          'document_sheets',
          'document_native_preview',
        ])
      this.db.prepare('DELETE FROM ' + table + ' WHERE documentId=?').run(id);
    if (this.fts) this.db.prepare('DELETE FROM document_text_fts WHERE documentId=?').run(id);
  }
  private signatureFor(id: string, hash: string, extension?: string) {
    const ext =
      extension ??
      this.library.db
        .prepare('SELECT extension FROM documents WHERE id=? AND contentHash=?')
        .get(id, hash)?.extension;
    return signature + ':' + ext;
  }
  get(id: string, hash: string, extension?: string) {
    const row = this.db
      .prepare(
        'SELECT * FROM document_parse_cache WHERE documentId=? AND contentHash=? AND parserSignature=?',
      )
      .get(id, hash, this.signatureFor(id, hash, extension));
    return row ? fromRow(row) : null;
  }
  summary(id: string, hash: string, extension?: string) {
    const row = this.db
      .prepare(
        'SELECT status,error,parserKind,parsedAt FROM document_parse_cache WHERE documentId=? AND contentHash=? AND parserSignature=?',
      )
      .get(id, hash, this.signatureFor(id, hash, extension));
    return row
      ? {
          status: row.status as ParsedDocument['status'],
          error: row.error ? String(row.error) : undefined,
          parserKind: row.parserKind as ParserKind,
          parsedAt: Number(row.parsedAt),
        }
      : undefined;
  }
  canPreview(id: string, hash: string, extension: string) {
    const row = this.db
      .prepare(
        'SELECT status,parserKind FROM document_parse_cache WHERE documentId=? AND contentHash=? AND parserSignature=?',
      )
      .get(id, hash, signature + ':' + extension);
    if (row?.parserKind === 'pure-js') return row.status === 'ready';
    // Enhanced extraction never authorizes an unvalidated archive for native preview.
    if (!row) return false;
    if (['xlsx', 'csv'].includes(extension))
      return !!this.db.prepare('SELECT 1 FROM document_sheets WHERE documentId=?').get(id);
    return !!this.db
      .prepare('SELECT 1 FROM document_native_preview WHERE documentId=? AND contentHash=?')
      .get(id, hash);
  }
  locations(id: string, hash: string) {
    const saved = this.db
      .prepare(
        'SELECT locationsJson FROM document_native_preview WHERE documentId=? AND contentHash=?',
      )
      .get(id, hash);
    return saved
      ? (JSON.parse(
          String(saved.locationsJson),
        ) as import('../../src/knowledge-types').PreviewInfo['locations'])
      : undefined;
  }
  save(doc: Source, result: Extraction, parser: ParserKind = 'pure-js') {
    if (this.stopped) return;
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      this.drop(doc.id, parser !== 'pure-js');
      if (
        parser === 'pure-js' &&
        result.status === 'ready' &&
        ['pdf', 'pptx', 'docx'].includes(doc.extension)
      ) {
        const locations = result.sections.slice(0, 3000).map((section) => ({
          locator: section.locator,
          notes: section.notes?.slice(0, 8000),
          excerpt: section.text.slice(0, 130),
        }));
        db.prepare('INSERT OR REPLACE INTO document_native_preview VALUES(?,?,?)').run(
          doc.id,
          doc.contentHash,
          JSON.stringify(locations),
        );
      }
      db.prepare(`INSERT INTO document_parse_cache VALUES(?,?,?,?,?,?,?,?,?,?)`).run(
        doc.id,
        doc.contentHash,
        parser,
        signature + ':' + doc.extension,
        result.status,
        result.error ?? null,
        Number(result.scanSuspected),
        result.markdown,
        JSON.stringify(result.sections),
        Date.now(),
      );
      const sheetStmt = db.prepare('INSERT INTO document_sheets VALUES(?,?,?,?)');
      const rowStmt = db.prepare('INSERT INTO document_sheet_rows VALUES(?,?,?,?)');
      for (const sheet of result.sheets) {
        sheetStmt.run(doc.id, sheet.name, sheet.columns, Number(sheet.merges));
        for (const row of sheet.rows)
          rowStmt.run(doc.id, sheet.name, row.number, JSON.stringify(row.cells));
      }
      if (this.fts) {
        db.prepare('INSERT INTO document_text_fts VALUES(?,?)').run(
          doc.id,
          normalized(result.markdown),
        );
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const previous = this.library.db
      .prepare(
        'SELECT sensitivityStatus,sensitivityFindingsJson,scanSuspected FROM documents WHERE id=? AND contentHash=?',
      )
      .get(doc.id, doc.contentHash);
    if (!previous) return;
    const items = [
      ...new Set<string>([
        ...(parser !== 'pure-js' && previous.sensitivityStatus === 'pending-review'
          ? JSON.parse(String(previous.sensitivityFindingsJson))
          : []),
        ...result.findings,
      ]),
    ].slice(0, 12);
    const findings = JSON.stringify(items);
    const status =
      previous.sensitivityStatus === 'approved' && parser === 'pure-js'
        ? 'approved'
        : items.length
          ? 'pending-review'
          : 'clean';
    if (
      previous.sensitivityFindingsJson !== findings ||
      previous.sensitivityStatus !== status ||
      previous.scanSuspected !== Number(result.scanSuspected)
    ) {
      this.library.transaction(
        () =>
          this.library.db
            .prepare(
              `UPDATE documents SET sensitivityFindingsJson=?,scanSuspected=?,sensitivityStatus=?
        WHERE id=? AND contentHash=?`,
            )
            .run(findings, Number(result.scanSuspected), status, doc.id, doc.contentHash),
        false,
      );
    }
  }
  async run() {
    if (this.pending) {
      this.again = true;
      return this.pending;
    }
    this.pending = this.process().finally(() => (this.pending = undefined));
    return this.pending;
  }
  private async process() {
    do {
      this.again = false;
      const sources = this.library.db
        .prepare(
          'SELECT id,spaceId,relativePath,extension,contentHash FROM documents WHERE spaceId IS NOT NULL AND missingAt IS NULL AND deletedAt IS NULL',
        )
        .all() as unknown as Source[];
      const cache = new Map(
        this.db
          .prepare('SELECT documentId,contentHash,parserSignature FROM document_parse_cache')
          .all()
          .map((r) => [String(r.documentId), r]),
      );
      const valid = new Set(sources.map((d) => d.id));
      for (const id of cache.keys()) if (!valid.has(id)) this.drop(id);
      const ready = new Set(
        this.library.spaces
          .list()
          .filter((s) => s.ready)
          .map((s) => s.id),
      );
      let changed = false,
        last = Date.now();
      for (const doc of sources) {
        if (this.stopped) return;
        const old = cache.get(doc.id);
        if (
          !ready.has(doc.spaceId) ||
          (old?.contentHash === doc.contentHash &&
            old.parserSignature === signature + ':' + doc.extension)
        )
          continue;
        try {
          const { filename } = this.library.file(doc.id);
          const result = await this.worker.run({
            filename,
            extension: doc.extension,
            contentHash: doc.contentHash,
          });
          if (this.stopped) return;
          const current = this.library.file(doc.id);
          if (
            current.doc.contentHash !== doc.contentHash ||
            current.filename !== filename ||
            current.doc.extension !== doc.extension
          )
            continue;
          this.save(current.doc, result);
          if (result.status === 'ready') this.library.onExtracted?.(doc.id);
          changed = true;
        } catch {
          if (this.stopped) return;
          continue;
        }
        if (Date.now() - last > 600) {
          this.library.notify();
          changed = false;
          last = Date.now();
        }
      }
      if (changed) this.library.notify();
    } while (this.again && !this.stopped);
  }
  sheet(doc: Source, name: string, offset: number, limit: number, query: string): SheetPage {
    if (
      typeof name !== 'string' ||
      typeof query !== 'string' ||
      query.length > 300 ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      limit > 200
    )
      throw Error('工作表分页参数无效。');
    if (!this.summary(doc.id, doc.contentHash)) throw Error('正在解析工作表。');
    const tabs = this.db
      .prepare('SELECT sheet,columns,merges FROM document_sheets WHERE documentId=? ORDER BY rowid')
      .all(doc.id);
    const tab = name ? tabs.find((t) => t.sheet === name) : tabs[0];
    if (!tab) throw Error('找不到指定工作表。');
    const filter =
      ' FROM document_sheet_rows WHERE documentId=? AND sheet=?' +
      (query ? ' AND instr(lower(cells),lower(?))>0' : '');
    const args = [doc.id, tab.sheet, ...(query ? [query] : [])];
    const total = this.db.prepare('SELECT count(*) AS n' + filter).get(...args)!;
    const rows = this.db
      .prepare('SELECT rowNumber,cells' + filter + ' ORDER BY rowNumber LIMIT ? OFFSET ?')
      .all(...args, limit, offset);
    return {
      sheet: String(tab.sheet),
      names: tabs.map((t) => String(t.sheet)),
      columns: Number(tab.columns),
      merges: !!tab.merges,
      total: Number(total.n),
      rows: rows.map((r) => ({ number: Number(r.rowNumber), cells: JSON.parse(String(r.cells)) })),
    };
  }
  search(query: string) {
    const terms = normalized(query).trim().split(/\s+/).filter(Boolean);
    if (!terms.length) return new Map<string, KnowledgeSearchMatch>();
    const matches = new Map<string, KnowledgeSearchMatch>();
    const docs = this.library.db
      .prepare(
        'SELECT id,spaceId,relativePath,contentHash,sensitivityStatus,extension,fileSize FROM documents WHERE spaceId IS NOT NULL AND missingAt IS NULL AND deletedAt IS NULL',
      )
      .all();
    const available = new Set(
      this.library.spaces
        .list()
        .filter((s) => s.ready)
        .map((s) => s.id),
    );
    const longest = [...terms].sort((a, b) => b.length - a.length)[0];
    const candidates =
      this.fts && Array.from(longest).length >= 3 && !longest.includes('\0')
        ? new Set(
            this.db
              .prepare(
                'SELECT DISTINCT documentId FROM document_text_fts WHERE document_text_fts MATCH ?',
              )
              .all('"' + longest.replaceAll('"', '""') + '"')
              .map((r) => String(r.documentId)),
          )
        : undefined;
    for (const row of docs) {
      const id = String(row.id);
      if (!available.has(String(row.spaceId))) continue;
      const summary = this.summary(id, String(row.contentHash), String(row.extension));
      if (summary && candidates && !candidates.has(id)) continue;
      const cache = summary ? this.get(id, String(row.contentHash), String(row.extension)) : null;
      let body = cache?.markdown ?? '';
      if (!summary && Number(row.fileSize) <= 256 * 1024 && textFile(String(row.extension))) {
        try {
          body = this.library.readNote(row as unknown as Source).markdown;
        } catch {
          continue;
        }
      }
      const full = normalized(body);
      if (!terms.every((term) => full.includes(term))) continue;
      const sensitive = row.sensitivityStatus === 'pending-review' || !summary;
      let locator: KnowledgeSearchMatch['locator'];
      let index = full.indexOf(longest);
      if (cache && !sensitive) {
        // Prefer a page containing all terms over the first partial match.
        for (const section of cache.sections) {
          const page = section.locator.type === 'page';
          const heading = page ? normalized(section.locator.label) : '';
          const content = section.text + (section.notes ? '\n' + section.notes : '');
          const text = normalized(content);
          const matchesTerm = (term: string) => text.includes(term) || heading.includes(term);
          if (!matchesTerm(longest)) continue;
          const complete = terms.every(matchesTerm);
          if (locator && !complete) continue;
          locator = section.locator;
          // A bookmark-only match navigates to the page without showing a
          // zero-result in-page search. The UI already displays the label.
          if (page && terms.some((term) => text.includes(term))) {
            locator = { ...locator, highlight: query.trim().slice(0, 256) };
          }
          body = content;
          index = Math.max(0, text.indexOf(longest));
          if (complete) break;
        }
      }
      matches.set(id, {
        id,
        locator: sensitive ? undefined : locator,
        snippet: sensitive
          ? '正文匹配 · 请在本机查看'
          : body.slice(Math.max(0, index - 28), index + 90).replace(/\s+/g, ' '),
      });
    }
    return matches;
  }
  async stopWorker() {
    this.stopped = true;
    const pending = this.pending?.catch(() => {});
    const wait = Promise.allSettled([this.worker.close(), ...(pending ? [pending] : [])]);
    await Promise.race([
      wait,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        timer.unref?.();
      }),
    ]);
  }
  close() {
    this.stopped = true;
    void this.worker.close();
    if (this.db.isOpen) this.db.close();
  }
}
