import path from 'node:path';
import { CredentialInspection } from './sensitive';
import { pathToFileURL } from 'node:url';
import { decodeText, maxFileBytes, maxNoteBytes, readBytes } from './files';
import { extraction, simpleText, type Extraction } from './parse-text';
import { slides, spreadsheet, word } from './office';
import type { ParsedSection } from '../../src/knowledge-types';

export type ParseJob = { filename: string; extension: string; contentHash: string };
async function pdf(bytes: Uint8Array, bundled?: string) {
  const moduleName = bundled
    ? pathToFileURL(path.join(bundled, 'pdf.mjs')).href
    : 'pdfjs-dist/legacy/build/pdf.mjs';
  const pdfjs: typeof import('pdfjs-dist') = await import(moduleName);
  const resources = bundled
    ? path.join(bundled, 'pdf-assets')
    : path.resolve('node_modules/pdfjs-dist');
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    verbosity: 0,
    disableFontFace: true,
    useWorkerFetch: false,
    useWasm: false,
    cMapUrl: path.join(resources, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(resources, 'standard_fonts') + path.sep,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > 3000) throw Error('PDF 超过 3000 页，请拆分。');
    const headings = new Map<number, string>();
    async function collect(outline: Awaited<ReturnType<typeof doc.getOutline>>, depth: number) {
      if (!outline || depth > 10) return;
      for (const item of outline) {
        try {
          const dest =
            typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
          if (dest?.length) {
            const page = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
            if (!headings.has(page + 1)) headings.set(page + 1, item.title.slice(0, 200));
          }
        } catch {
          /* Invalid bookmarks must not prevent page extraction. */
        }
        await collect(item.items, depth + 1);
      }
    }
    await collect(await doc.getOutline().catch(() => []), 0);
    let length = 0;
    const sections: ParsedSection[] = [];
    const inspection = new CredentialInspection();
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const content = await page.getTextContent();
      const text = content.items
        .map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : ''))
        .join('')
        .trim();
      length += text.replace(/\s/g, '').length;
      if (length > 10000000) throw Error('PDF 解析内容过多，请拆分。');
      const heading = headings.get(pageNumber);
      const location = `第 ${pageNumber} 页` as const;
      if (heading) inspection.inspect(heading, location);
      inspection.inspect(text, location);
      const label = location + (heading ? ' · ' + heading : '');
      sections.push({ locator: { type: 'page', anchor: String(pageNumber), label }, text });
      page.cleanup();
    }
    return extraction(sections, {
      findings: inspection.findings,
      scanSuspected: length === 0 || (doc.numPages >= 2 && length / doc.numPages < 10),
      markdown: sections.map((s) => '## ' + s.locator.label + '\n\n' + s.text).join('\n\n'),
    });
  } finally {
    await task.destroy();
  }
}
export async function parseFile(job: ParseJob, bundled?: string): Promise<Extraction> {
  try {
    const { bytes, contentHash } = readBytes(job.filename, maxFileBytes);
    if (contentHash !== job.contentHash) throw Error('文件已在外部修改，请刷新。');
    switch (job.extension) {
      case 'pdf':
        return await pdf(bytes, bundled);
      case 'docx':
        return await word(bytes);
      case 'xlsx':
      case 'csv':
        return await spreadsheet(bytes, job.extension === 'csv');
      case 'pptx':
        return await slides(bytes);
      case 'png':
      case 'jpeg':
      case 'jpg':
      case 'gif':
      case 'webp':
      case 'svg':
        return extraction([], { scanSuspected: true });
      case 'doc':
      case 'xls':
      case 'ppt':
        return extraction([], {
          status: 'skipped',
          error: '旧版 Office 文件，请另存为新版或使用增强解析。',
        });
      default:
        if (bytes.length > maxNoteBytes) throw Error('文本超过 10 MB，请拆分。');
        return simpleText(decodeText(bytes), job.extension);
    }
  } catch (e) {
    const reason = e instanceof Error ? e.message : '';
    const error =
      /^(?:文件已在外部|文件过大或类型不支持|此文件含二进制|工作表超过|表格超过|Office |PDF 超过|文本超过|文档解压后|解析内容过多)/.test(
        reason,
      ) && !/[\\/]/.test(reason)
        ? reason
        : '文件加密、损坏或格式不支持，请用本机应用打开后另存。';
    return extraction([], { status: 'failed', error });
  }
}
