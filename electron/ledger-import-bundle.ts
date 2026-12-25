import { Worker } from 'node:worker_threads';
import type { Store } from './store';
import { readBytes } from './knowledge/files';
import { secretMask, remoteImportFile, type ParsedLedgerFile } from './ledger-import-source';
import type { LedgerImportInput } from '../src/ledger-import-types';

export type ImportOrigin = {
  filename?: string;
  documentId?: string;
  hash: string;
  pages: number;
  offset: number;
  label: string;
};
type ParsedPart = { file: ParsedLedgerFile; hash: string; pages?: number };
function parse(workerFile: string, data: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<ParsedPart>((resolve, reject) => {
    const worker = new Worker(workerFile, {
      workerData: data,
      resourceLimits: { maxOldGenerationSizeMb: 384, maxYoungGenerationSizeMb: 64 },
    });
    const stop = () => {
      void worker.terminate();
    };
    const timer = setTimeout(() => {
      reject(Error('文件解析超时，请拆分后重试。'));
      stop();
    }, 60000);
    signal.addEventListener('abort', stop, { once: true });
    worker.once('message', ({ error, result }) => {
      if (error) reject(Error(error));
      else resolve(result);
      stop();
    });
    worker.once('error', () => reject(Error('文件解析进程失败，请缩小文件后重试。')));
    worker.once('exit', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      reject(Error('文件解析已取消或进程已退出。'));
    });
  });
}

export class ImportBundle {
  readonly origins: ImportOrigin[] = [];
  readonly file: ParsedLedgerFile = { filename: '', blocks: [], sources: [], warnings: [] };
  readonly secrets = new Map<string, Buffer>();
  constructor(
    private store: Store,
    private workerFile: string,
  ) {}
  wipe() {
    for (const value of this.secrets.values()) value.fill(0);
    this.secrets.clear();
  }
  check(origin: ImportOrigin) {
    if (!origin.filename) return;
    try {
      const path = origin.documentId
        ? this.store.knowledge.file(origin.documentId).filename
        : origin.filename;
      if (path !== origin.filename || readBytes(path, 20 * 1024 ** 2).contentHash !== origin.hash)
        throw Error();
    } catch {
      throw Error('文件已更改或无法读取，请重新选择资料或手动补录密码。');
    }
  }
  async load(
    input: LedgerImportInput,
    paths: string[],
    signal: AbortSignal,
    progress: (i: number, n: number) => void,
  ) {
    const queue: { filename?: string; documentId?: string; text?: string }[] = paths.map(
      (filename) => ({ filename }),
    );
    for (const documentId of input.documentIds ?? []) queue.push({ documentId });
    if (input.text?.trim()) queue.push({ text: input.text });
    for (const [i, unit] of queue.entries()) {
      signal.throwIfAborted();
      progress(i, queue.length);
      const kb = unit.documentId ? this.store.knowledge.ledgerSource(unit.documentId) : undefined;
      const filename = kb?.filename ?? unit.filename;
      const cached =
        kb && !['xlsx', 'docx', 'csv'].includes(kb.doc.extension)
          ? this.store.knowledge.cache.get(kb.doc.id, kb.doc.contentHash)
          : undefined;
      const { file, hash, pages } = await parse(
        this.workerFile,
        { filename, text: unit.text, cached },
        signal,
      );
      signal.throwIfAborted();
      if (kb && hash !== kb.doc.contentHash) throw Error('文件已更改，请刷新后再导入。');
      const origin = {
        filename,
        documentId: unit.documentId,
        hash,
        pages: pages ?? 0,
        offset: this.file.sources.length,
        label: file.filename,
      };
      this.origins.push(origin);
      this.append(file, origin, queue.length > 1);
    }
    this.maskBatch();
  }
  maskBatch() {
    const mask = secretMask(Array.from(this.secrets.values(), (bytes) => bytes.toString()));
    for (const origin of this.origins) origin.label = mask(origin.label);
    const { blocks, sources } = remoteImportFile(this.file, mask);
    Object.assign(this.file, {
      blocks,
      sources,
      filename: this.origins.map((o) => o.label).join('、'),
    });
  }
  append(part: ParsedLedgerFile, origin: ImportOrigin, prefix = true) {
    const offset = this.file.sources.length;
    if (offset + part.sources.length > 50000) throw Error('来源超过 50000 项，请拆分导入。');
    const id = (s: string) => (s ? 's' + (Number(s.slice(1)) + offset) : s);
    const location = (s: string) => (prefix ? origin.label + ' · ' : '') + s;
    const masked = remoteImportFile(part, (value) => value);
    for (const source of part.sources) {
      if (source.hidden && source.text) this.secrets.set(id(source.id), Buffer.from(source.text));
    }
    for (const s of masked.sources)
      this.file.sources.push({
        ...s,
        id: id(s.id),
        parentId: s.parentId ? id(s.parentId) : undefined,
        location: location(s.location),
        text: s.text.replace(/〔密码来源 (s\d+)〕/g, (_, ref) => '〔密码来源 ' + id(ref) + '〕'),
      });
    for (const b of masked.blocks)
      this.file.blocks.push({
        location: location(b.location),
        rows: b.rows.map((row) => row.map(id)),
        headingId: b.headingId ? id(b.headingId) : undefined,
      });
    this.file.warnings.push(...part.warnings);
  }
  async recover(signal: AbortSignal) {
    const restored = new Map<string, Buffer>();
    try {
      for (const origin of this.origins) {
        if (!origin.filename || origin.pages) continue;
        this.check(origin);
        const { file, hash } = await parse(this.workerFile, { filename: origin.filename }, signal);
        signal.throwIfAborted();
        if (hash !== origin.hash) throw Error('文件已更改，请手动补录。');
        for (const [i, source] of file.sources.entries()) {
          const previous = this.file.sources[origin.offset + i];
          if (
            source.hidden === 'password' &&
            previous?.hidden === 'password' &&
            previous.location.endsWith(source.location)
          )
            restored.set(previous.id, Buffer.from(source.text));
        }
      }
      if (!restored.size) throw Error('粘贴或图像来源请手动补录密码。');
      for (const [id, value] of restored) this.secrets.set(id, value);
    } catch (error) {
      for (const b of restored.values()) b.fill(0);
      throw error;
    }
  }
}
