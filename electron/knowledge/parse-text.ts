import type { ParsedSection } from '../../src/knowledge-types';
import { inspectCredentials } from './sensitive';

export function textSections(body: string, markdown: boolean) {
  const sections: ParsedSection[] = [];
  const lines = body.split(/\r?\n/);
  let block: string[] = [],
    start = 1,
    heading = '',
    fence = '';
  function push() {
    if (block.length) {
      sections.push({
        locator: heading
          ? { type: 'heading', label: heading, anchor: heading }
          : { type: 'line', label: '第 ' + start + ' 行', anchor: String(start) },
        text: block.join('\n'),
      });
      block = [];
    }
  }
  for (const [i, line] of lines.entries()) {
    const title = markdown && !fence ? line.match(/^ {0,3}#{1,6}\s+(.+)/) : null;
    if (title || (!markdown && block.length >= 80)) {
      push();
      start = i + 1;
      heading = title?.[1].trim().slice(0, 200) ?? '';
    }
    if (markdown) {
      const code = line.match(/^\s*(```+|~~~+)/)?.[1];
      if (code) fence = fence ? (code.startsWith(fence) ? '' : fence) : code;
    }
    block.push(line);
  }
  push();
  return sections;
}
export type ParsedSheet = {
  name: string;
  merges: boolean;
  columns: number;
  rows: import('../../src/knowledge-types').SheetRow[];
};
export type Extraction = {
  status: 'ready' | 'skipped' | 'failed';
  markdown: string;
  sections: ParsedSection[];
  sheets: ParsedSheet[];
  scanSuspected: boolean;
  findings: string[];
  error?: string;
};
export function extraction(
  sections: ParsedSection[],
  options: Partial<Extraction> & { extraScan?: string[] } = {},
): Extraction {
  const markdown =
    options.markdown ??
    sections.map((s) => s.text + (s.notes ? '\n\n讲稿\n' + s.notes : '')).join('\n\n');
  if (markdown.length > 10_000_000 || sections.length > 40_000)
    throw Error('解析内容过多，请拆分文件。');
  const findings =
    options.findings ?? inspectCredentials(markdown.split(/\r\n?|\n/), options.extraScan);
  return {
    sections,
    markdown,
    findings,
    scanSuspected: options.scanSuspected ?? false,
    status: options.status ?? 'ready',
    error: options.error,
    sheets: options.sheets ?? [],
  };
}
export function simpleText(body: string, ext: string) {
  return extraction(textSections(body, ['md', 'markdown'].includes(ext)), { markdown: body });
}
