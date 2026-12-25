import { parentPort, workerData } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ledgerSections } from './ledger-import-redaction';
import { parseLedgerTable } from './ledger-import-file';
import { describe, readBytes } from './knowledge/files';
import { parseFile } from './knowledge/parse';
import { simpleText } from './knowledge/parse-text';
import type { ParsedDocument } from '../src/knowledge-types';
import { createHash } from 'node:crypto';

async function parse({
  filename,
  cached,
  text,
}: {
  filename?: string;
  cached?: ParsedDocument;
  text?: string;
}) {
  if (text !== undefined) {
    const first = text.trimStart().split(/\r?\n/, 1)[0];
    const table =
      /[,;\t]/.test(first) &&
      /\n/.test(text) &&
      /(?:名称|用户|口令|密码|地址|账号|token|api[ _-]?key|name|host|password|passwd|pwd|secret)/i.test(
        first,
      );
    const file = table
      ? await parseLedgerTable('粘贴文本.csv', Buffer.from(text.trimStart()))
      : ledgerSections('粘贴文本', simpleText(text, 'md').sections);
    file.filename = '粘贴文本';
    return { file, hash: createHash('sha256').update(text).digest('hex') };
  }
  if (!filename) throw Error('请选择文件。');
  const { extension, mediaKind } = describe(filename);
  const { bytes, contentHash: hash } = readBytes(filename, 20 * 1024 ** 2);
  if (['docx', 'xlsx', 'csv'].includes(extension))
    return { file: await parseLedgerTable(filename, bytes), hash };
  const result =
    cached?.status === 'ready'
      ? cached
      : await parseFile(
          { filename, extension, contentHash: hash },
          existsSync(path.join(__dirname, 'pdf.mjs')) ? __dirname : undefined,
        );
  if (result.status !== 'ready') throw Error(result.error ?? '请检查文件格式。');
  const scan = mediaKind === 'image' || result.scanSuspected;
  const file = ledgerSections(path.basename(filename), result.sections);
  if (!file.sources.length && !scan) throw Error('文件中没有可识别的文字。');
  return {
    file,
    hash,
    pages:
      scan && (!cached || cached.parserKind === 'pure-js')
        ? Math.max(result.sections.length, 1)
        : 0,
  };
}
void parse(workerData).then(
  (result) => parentPort?.postMessage({ result }),
  (error) =>
    parentPort?.postMessage({
      error:
        error instanceof Error &&
        /[\u4e00-\u9fff]/.test(error.message) &&
        !/[\\/]/.test(error.message)
          ? error.message
          : '文件读取失败，请检查文件权限、格式或是否已被移动。',
    }),
);
