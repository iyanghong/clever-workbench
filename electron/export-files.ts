import fs from 'node:fs';
import { verifiedStream } from './knowledge/stream';
import { exportNote, defaultLimits, type FileBundle } from './knowledge/export';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import { ZipFile } from 'yazl';
import type { Store } from './store';
import { exportImageNames, markdownHeading, portableMarkdown } from './export-markdown';
import { exportFormatLabels, type ExportFormat } from '../src/export-types';

export type ExportDocument = { name: string; markdown: string };
export type DocumentRenderer = (
  format: Exclude<ExportFormat, 'markdown'>,
  markdown: string,
  images: Map<string, Buffer>,
  bundleLinks?: ReadonlyMap<string, string>,
) => Promise<Buffer>;
type ExportSource = {
  originals?: FileBundle['originals'];
  images?: Map<string, Buffer>;
  archive?: boolean;
  documents: ExportDocument[];
  formats: ExportFormat[];
  check: () => void;
};

export function exportExtension(format: ExportFormat) {
  if (typeof format !== 'string' || !Object.hasOwn(exportFormatLabels, format))
    throw new Error('请选择支持的导出格式。');
  return format === 'markdown' ? 'md' : format;
}

export function exportBasename(title: string) {
  return Array.from(title.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'))
    .slice(0, 40)
    .join('')
    .replace(/[. ]+$/, '');
}

export const fileLink = (name: string) =>
  name
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16)}`),
    )
    .join('/');

export class ExportFiles {
  private busy = false;
  private idleWaiters = new Set<() => void>();

  constructor(
    private store: Store,
    private renderDocument?: DocumentRenderer,
  ) {}

  whenIdle() {
    if (!this.busy) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.add(resolve));
  }

  private activeDocument(id: string) {
    const document = this.store.document(id);
    if (document.deletedAt !== null) throw new Error('请先从回收站恢复文档，再导出。');
    if (document.spaceId) {
      this.store.knowledge.file(id);
      if (document.fileError) throw Error('原文件暂时不可读，请检查文件状态。');
      if (document.mediaKind !== 'note') throw Error('文件资料请直接使用原文件。');
    }
    return document;
  }

  documentFilename(id: string, format: ExportFormat) {
    const extension = exportExtension(format);
    const base = exportBasename(this.activeDocument(id).title) || '未命名文档';
    const reserved = /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(base);
    return `${reserved ? '_' : ''}${base}.${extension}`;
  }

  async writeDocument(id: string, format: ExportFormat, target: string, check: () => void) {
    const result = await this.writeFiles(target, () => {
      exportExtension(format);
      const document = this.activeDocument(id);
      const note = exportNote(this.store, document, '', defaultLimits.total, defaultLimits);
      const markdown = `# ${markdownHeading(document.title || '未命名文档')}\n\n${note.markdown ?? document.markdown}`;
      return {
        documents: [{ name: '文档.md', markdown }],
        images: note.images,
        formats: [format],
        check,
      };
    });
    return result.path;
  }

  async writeFiles(target: string, collect: () => ExportSource) {
    if (this.busy) throw new Error('正在导出文件，请稍后再试。');
    this.busy = true;
    const temporary = path.join(path.dirname(target), `.workbench-export-${randomUUID()}.tmp`);
    let file: FileHandle | undefined;
    let published = false;
    let stream: Readable | undefined;
    let writing: Promise<void> | undefined;
    try {
      const generation = this.store.generation;
      const { formats, documents, check, originals = [], images, archive } = collect();
      for (const source of originals)
        if (path.resolve(source.resolve()) === path.resolve(target))
          throw Error('不能覆盖交接包中的原文件，请另选导出位置。');
      const assertCurrent = () => {
        if (this.store.generation !== generation) throw new Error('资料库已切换，请重新导出。');
        check();
      };
      assertCurrent();
      const assets = new Map<string, Buffer>(images);
      for (const document of documents)
        for (const name of exportImageNames(document.markdown)) {
          if (!assets.has(name)) {
            try {
              assets.set(name, fs.readFileSync(path.join(this.store.directory, 'assets', name)));
            } catch {
              throw new Error('文档引用的图片无法读取，请修复图片后再导出。');
            }
          }
        }
      const singleDocument = !archive && documents.length === 1;
      const render = async (format: ExportFormat, document: ExportDocument) => {
        assertCurrent();
        let bytes: Buffer;
        if (format === 'markdown') {
          const prefix = document.name.includes('/') ? '../图片/' : '图片/';
          bytes = Buffer.from(
            portableMarkdown(
              document.markdown,
              singleDocument
                ? (name) =>
                    `data:image/${path.extname(name).slice(1).replace('jpg', 'jpeg')};base64,${assets.get(name)!.toString('base64')}`
                : prefix,
            ),
          );
        } else {
          if (!this.renderDocument) throw new Error('当前环境无法生成所选文档格式。');
          const bundleLinks = new Map(
            !singleDocument && document === documents[0]
              ? documents
                  .filter((d) => d.name.startsWith('文档/'))
                  .map((d) => [fileLink(d.name), fileLink(d.name.replace(/\.md$/, `.${format}`))])
              : [],
          );
          bytes = await this.renderDocument(format, document.markdown, assets, bundleLinks);
        }
        assertCurrent();
        return bytes;
      };
      if (singleDocument) {
        const bytes = await render(formats[0], documents[0]);
        file = await fs.promises.open(temporary, 'wx', 0o600);
        await file.writeFile(bytes);
        await file.close();
        assertCurrent();
        fs.renameSync(temporary, target);
        published = true;
        return { path: target, files: 1 };
      }
      file = await fs.promises.open(temporary, 'wx', 0o600);
      const zip = new ZipFile();
      stream = zip.outputStream as Readable;
      zip.on('error', (error) => stream?.destroy(error));
      writing = pipeline(stream, file.createWriteStream());
      let writeError: unknown;
      void writing.catch((error) => {
        writeError = error;
      });
      let fileCount = 0;
      for (const format of formats) {
        for (const document of documents) {
          if (writeError) throw writeError;
          const bytes = await render(format, document);
          zip.addBuffer(
            bytes,
            `${exportFormatLabels[format]}/${document.name.replace(/\.md$/, `.${exportExtension(format)}`)}`,
          );
          fileCount++;
        }
        if (format === 'markdown')
          for (const [name, bytes] of assets) {
            zip.addBuffer(bytes, `Markdown/图片/${name}`);
            fileCount++;
          }
      }
      for (const original of originals) {
        zip.addReadStreamLazy(original.name, { size: original.size }, (callback) => {
          const raw = verifiedStream(original, assertCurrent);
          raw.once('error', (error) => stream?.destroy(error));
          const cancel = () => raw.destroy();
          stream!.once('close', cancel);
          raw.once('close', () => stream?.off('close', cancel));
          callback(null, raw);
        });
        fileCount++;
      }
      zip.end();
      await writing;
      assertCurrent();
      fs.renameSync(temporary, target);
      published = true;
      return { path: target, files: fileCount };
    } finally {
      stream?.destroy();
      await writing?.catch(() => {});
      try {
        if (file && !published) {
          try {
            await file.close();
          } finally {
            fs.rmSync(temporary, { force: true });
          }
        }
      } finally {
        this.busy = false;
        for (const resolve of this.idleWaiters) resolve();
        this.idleWaiters.clear();
      }
    }
  }
}
