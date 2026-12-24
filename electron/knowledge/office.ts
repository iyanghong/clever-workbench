import { Readable } from 'node:stream';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { XMLParser } from 'fast-xml-parser';
import type { ParsedSection } from '../../src/knowledge-types';
import { decodeText } from './files';
import { CredentialInspection } from './sensitive';
import { officeXml } from './office-archive';
import { extraction, textSections, type ParsedSheet } from './parse-text';

// Keep OOXML run order. Attribute and text values never become markup in the application.
type Nodes = Array<Record<string, any>>;
const xml = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  parseTagValue: false,
  trimValues: false,
  processEntities: true,
});
function descendants(nodes: Nodes, key: string): Nodes {
  const out: Nodes = [];
  function walk(nodes: Nodes) {
    for (const node of nodes) {
      if (key in node) out.push(node);
      else for (const child of Object.values(node)) if (Array.isArray(child)) walk(child);
    }
  }
  walk(nodes);
  return out;
}
function content(nodes: Nodes): string {
  return nodes
    .map((n) => {
      if ('#text' in n) return String(n['#text']);
      if ('w:tab' in n) return '\t';
      if ('w:br' in n || 'a:br' in n) return '\n';
      return Object.values(n).filter(Array.isArray).map(content).join('');
    })
    .join('');
}
function relationships(value?: string) {
  const links = new Map<string, string>();
  if (value)
    for (const rel of descendants(xml.parse(value), 'Relationship')) {
      const attr = rel[':@'] ?? {};
      if (attr['@_Id'] && attr['@_Target']) links.set(attr['@_Id'], attr['@_Target']);
    }
  return links;
}
function tableText(rows: string[][]) {
  if (!rows.length) return '';
  const line = (cells: string[]) =>
    '| ' + cells.map((c) => c.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')).join(' | ') + ' |';
  return [line(rows[0]), line(rows[0].map(() => '---')), ...rows.slice(1).map(line)].join('\n');
}
export async function word(buffer: Buffer) {
  const parts = await officeXml(
    buffer,
    (n) => n === 'word/document.xml' || n === 'word/_rels/document.xml.rels',
  );
  const doc = parts.get('word/document.xml');
  if (!doc) throw Error('缺少 Word 正文。');
  const links = relationships(parts.get('word/_rels/document.xml.rels'));
  const elements = descendants(xml.parse(doc), 'w:body')[0]?.['w:body'] as Nodes;
  if (!elements) throw Error('Word 正文损坏。');
  function paragraph(p: Nodes) {
    const style = descendants(p, 'w:pStyle')[0]?.[':@']?.['@_w:val'] ?? '';
    const level = String(style).match(/^(?:Heading|标题)\s*([1-6])$/i)?.[1];
    return (
      (level ? '#'.repeat(Number(level)) + ' ' : '') +
      p
        .map((n) => {
          const label = content([n]);
          if (!n['w:hyperlink']) return label;
          const href = links.get(n[':@']?.['@_r:id']);
          return href && /^https?:\/\//i.test(href) ? '[' + label + '](' + href + ')' : label;
        })
        .join('')
    );
  }
  const lines: string[] = [];
  for (const el of elements) {
    if (el['w:p']) lines.push(paragraph(el['w:p']));
    else if (el['w:tbl']) {
      const rows = descendants(el['w:tbl'], 'w:tr').map((row) =>
        descendants(row['w:tr'], 'w:tc').map((cell) =>
          descendants(cell['w:tc'], 'w:p')
            .map((p) => paragraph(p['w:p']))
            .join(' '),
        ),
      );
      lines.push(tableText(rows));
    } else if (el['w:sdt']) lines.push(content(el['w:sdt']));
  }
  const markdown = lines.join('\n\n');
  return extraction(textSections(markdown, true), {
    markdown,
    extraScan: [...links.values()],
    scanSuspected: !markdown.trim() && doc.includes('w:drawing'),
  });
}
export async function slides(buffer: Buffer) {
  const parts = await officeXml(buffer, (n) =>
    /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/(?:_rels\/)?slide\d+\.xml(?:\.rels)?|notesSlides\/notesSlide\d+\.xml)$/.test(
      n,
    ),
  );
  const manifest = parts.get('ppt/presentation.xml');
  const relationshipsById = relationships(parts.get('ppt/_rels/presentation.xml.rels'));
  const ordered = manifest
    ? descendants(xml.parse(manifest), 'p:sldId')
        .map((node) => relationshipsById.get(node[':@']?.['@_r:id']))
        .filter((n): n is string => !!n)
        .map((n) => path.posix.resolve('/ppt', n).slice(1))
    : [];
  const names = ordered.length
    ? ordered
    : [...parts.keys()]
        .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (!names.length) throw Error('未找到幻灯片。');
  const inspection = new CredentialInspection();
  const paragraphs = (file: string, noteNumber?: number) => {
    const value = parts.get(file);
    if (!value) return '';
    const nodes = xml.parse(value);
    const shapes = noteNumber ? descendants(nodes, 'p:sp') : [];
    const body = shapes.length
      ? shapes.filter((shape) => {
          const slot = descendants(shape['p:sp'], 'p:ph')[0]?.[':@']?.['@_type'];
          if (!['sldNum', 'sldImg', 'dt', 'hdr', 'ftr'].includes(slot)) return true;
          // Look at hidden placeholders for credentials, without indexing slide chrome as notes.
          inspection.inspect(content(shape['p:sp']), `幻灯片 ${noteNumber!} · 讲稿`);
          return false;
        })
      : nodes;
    return descendants(body, 'a:p')
      .map((p) => content(p['a:p']))
      .filter(Boolean)
      .join('\n');
  };
  const sections: ParsedSection[] = names.map((name, i) => {
    const refs = relationships(
      parts.get('ppt/slides/_rels/' + path.posix.basename(name) + '.rels'),
    );
    for (const ref of refs.values()) inspection.inspect(ref, `幻灯片 ${i + 1}`);
    const note = [...refs.values()].find((n) => /notesSlides\/notesSlide\d+\.xml$/.test(n));
    const notes = paragraphs(
      note
        ? path.posix.resolve('/ppt/slides', note).slice(1)
        : name.replace('slides/slide', 'notesSlides/notesSlide'),
      i + 1,
    );
    const text = paragraphs(name);
    inspection.inspect(text, `幻灯片 ${i + 1}`);
    inspection.inspect(notes, `幻灯片 ${i + 1} · 讲稿`);
    return {
      text,
      notes,
      locator: { type: 'slide', label: `幻灯片 ${i + 1}`, anchor: String(i + 1) },
    };
  });
  return extraction(sections, {
    findings: inspection.findings,
    scanSuspected: sections.every((s) => !s.text.trim()),
  });
}
export async function spreadsheet(bytes: Buffer, csv: boolean) {
  const workbook = new ExcelJS.Workbook();
  if (csv) {
    const value = decodeText(bytes);
    const first = value.split(/\r?\n/, 1)[0];
    const delimiter = first.includes('\t')
      ? '\t'
      : first.split(';').length > first.split(',').length
        ? ';'
        : ',';
    await workbook.csv.read(Readable.from([value]), {
      map: (item) => item,
      parserOptions: { delimiter },
    });
  } else {
    await officeXml(bytes, () => false);
    await workbook.xlsx.load(bytes as never);
  }
  const sheets: ParsedSheet[] = [],
    sections: ParsedSection[] = [],
    inspection = new CredentialInspection();
  let count = 0;
  for (const [index, sheet] of workbook.worksheets.entries()) {
    const hidden = sheet.state !== 'visible' && !csv;
    const label = `工作表 ${index + 1}${hidden ? '（隐藏）' : ''}` as const;
    if (!csv) inspection.inspect(sheet.name, label);
    if (sheet.rowCount > 100000 || sheet.columnCount > 512)
      throw Error('工作表超过 10 万行或 512 列，请拆分。');
    const rows: ParsedSheet['rows'] = [];
    sheet.eachRow((row) => {
      const position = csv
        ? (`第 ${row.number} 行` as const)
        : (`${label} · 第 ${row.number} 行` as const);
      const cells: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell, column) => {
        if (++count > 300000) throw Error('表格超过 30 万个单元格，请拆分。');
        if (cell.isMerged && cell.master.address !== cell.address) {
          cells[column - 1] = '';
          return;
        }
        const value = cell.value;
        let text = cell.text;
        if (value && typeof value === 'object') {
          if ('formula' in value || 'sharedFormula' in value) text = String(value.result ?? '');
          if ('formula' in value) inspection.inspect(String(value.formula), position);
          if ('hyperlink' in value) inspection.inspect(String(value.hyperlink), position);
        } else if (typeof value === 'number' && /^0+$/.test(cell.numFmt))
          text = String(value).padStart(Math.min(cell.numFmt.length, 200), '0');
        cells[column - 1] = text;
      });
      inspection.inspect(cells.join('|'), position);
      if (!hidden) rows.push({ number: row.number, cells });
    });
    if (hidden) continue;
    const name = csv ? 'CSV' : sheet.name;
    sheets.push({ name, columns: sheet.columnCount, merges: !!sheet.model.merges?.length, rows });
    for (let start = 0; start < rows.length; start += 50) {
      const batch = rows.slice(start, start + 50);
      const last = sheet.getColumn(Math.max(sheet.columnCount, 1)).letter;
      const loc = `${name}!A${batch[0].number}:${last}${batch.at(-1)!.number}`;
      const matrix = batch.map((r) => r.cells);
      if (start) matrix.unshift(rows[0].cells);
      sections.push({
        locator: { type: 'sheet', label: loc, anchor: name },
        text: '## ' + loc + '\n\n' + tableText(matrix),
      });
    }
  }
  if (!sheets.length) throw Error('工作簿没有可见工作表。');
  return extraction(sections, { sheets, findings: inspection.findings });
}
