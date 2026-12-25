import {
  passwordLabel,
  unsupportedLabel,
  privateKeyStart,
  urlCredentials,
  queryCredentials,
} from './knowledge/sensitive';
import type { ImportSource } from '../src/ledger-import-types';
import type { ParsedLedgerFile } from './ledger-import-source';

const maxCells = 50_000;
const fieldLabel =
  /^(?:名称|系统|服务器|资源|账号|用户名|用户|密码|口令|地址|IP|环境|端口|用途|角色|备注|说明|url|name|username|password|address|port|environment)$/i;

export function sourceWriter(file: ParsedLedgerFile) {
  return (text: string, location: string) => {
    if (file.sources.length >= maxCells || text.length > 12_000)
      throw new Error('文档内容过多或单项过长，请拆分后重试。');
    const id = `s${file.sources.length + 1}`;
    file.sources.push({ id, location, text });
    return id;
  };
}

export function ledgerSections(
  filename: string,
  sections: import('../src/knowledge-types').ParsedSection[],
) {
  const file: ParsedLedgerFile = { filename, sources: [], blocks: [], warnings: [] };
  const add = sourceWriter(file);
  let line = 0;
  for (const { locator, text, notes } of sections) {
    const base =
      locator.type === 'page'
        ? '第 ' + Number(locator.anchor) + ' 页'
        : locator.type === 'slide'
          ? '幻灯片 ' + Number(locator.anchor)
          : locator.type === 'heading'
            ? '章节 ' + (file.blocks.length + 1)
            : '';
    for (const [content, label] of [
      [text, base],
      [notes, base + ' · 讲稿'],
    ]) {
      if (!content) continue;
      let rows: string[][] = [];
      const flush = () => {
        if (rows.length) file.blocks.push({ location: label || '文本', rows });
        rows = [];
      };
      for (const raw of content.split(/\r\n?|\n/)) {
        line++;
        if (!raw.trim()) {
          flush();
          continue;
        }
        const location = (label ? label + ' · ' : '') + '第 ' + line + ' 行';
        const value = raw.trim();
        if (/^\|?\s*:?-{3,}:?\s*\|[ |:-]+$/.test(value)) continue;
        const cells = raw.includes('\t')
          ? raw.split('\t')
          : value.includes('|')
            ? value.replace(/^\||\|$/g, '').split('|')
            : [raw];
        if (cells.length > 200) throw Error('单行超过 200 列，请拆分后重试。');
        if (cells.length === 1) flush();
        rows.push(
          cells.map((v, i) =>
            add(v.trim(), location + (cells.length > 1 ? '第 ' + (i + 1) + ' 列' : '')),
          ),
        );
        if (cells.length === 1) flush();
      }
      flush();
    }
  }
  return redactLedger(file);
}

export function redactLedger(file: ParsedLedgerFile) {
  const add = sourceWriter(file);
  const byId = new Map(file.sources.map((source) => [source.id, source]));
  const mark = (id: string | undefined, hidden: ImportSource['hidden']) => {
    const item = id ? byId.get(id) : undefined;
    if (item?.text) item.hidden = hidden;
  };
  for (const block of file.blocks) {
    const columns = new Map<number, NonNullable<ImportSource['hidden']>>();
    for (const row of block.rows) {
      row.forEach((id, column) => {
        const previous = columns.get(column);
        if (previous) mark(id, previous);
        const label =
          byId
            .get(id)
            ?.text.trim()
            .replace(/[：:]$/, '') ?? '';
        const hidden =
          passwordLabel.test(label) ||
          /^(?:初始|默认|登录|账号|连接|访问|数据库|服务器|临时|新|DB[ _-]?|initial[ _-]?|default[ _-]?)(?:密码|口令|password|passwd|pwd)$/i.test(
            label,
          )
            ? 'password'
            : unsupportedLabel.test(label) ||
                /^(?:.*[_ -])?(?:token|api[_ -]?key|client[_ -]?secret|secret|authorization)$/i.test(
                  label,
                )
              ? 'unsupported'
              : null;
        if (!hidden) return;
        if (
          column === 0 &&
          row.length === 2 &&
          !fieldLabel.test(byId.get(row[1])?.text.trim() ?? '')
        ) {
          mark(row[1], hidden);
          return;
        }
        if (row.length > 1) columns.set(column, hidden);
      });
    }
  }
  let privateKey = false;
  for (const source of [...file.sources]) {
    if (privateKeyStart.test(source.text)) privateKey = true;
    if (privateKey) {
      source.hidden = 'unsupported';
      if (/-----END [^-]*PRIVATE KEY-----/.test(source.text)) privateKey = false;
      continue;
    }
    const unsupported = [
      ...source.text.matchAll(
        /(?:token|api[ _-]?key|access[ _-]?key|secret(?:[ _-]?key)?|authorization|private[ _-]?key|私钥|令牌|密钥)["']?\s*[：:=]\s*(?:[“"']([^”"'\r\n]+)[”"']|([^\s，；;,\r\n]+))/gi,
      ),
      ...source.text.matchAll(/\bBearer\s+([^\s,;]+)/gi),
      ...source.text.matchAll(
        /\b(sk-[\w-]{12,}|gh[pousr]_[a-z0-9]{20,}|eyJ[\w-]{6,}\.[\w-]+\.[\w-]+)/gi,
      ),
      ...source.text.matchAll(urlCredentials),
      ...source.text.matchAll(queryCredentials),
    ];
    if (unsupported.length) {
      source.hidden = 'unsupported';
      for (const match of unsupported) {
        const id = add(match[1] ?? match[2], `${source.location}（不支持的凭据）`);
        file.sources.at(-1)!.parentId = source.id;
        byId.set(id, file.sources.at(-1)!);
        mark(id, 'unsupported');
      }
      continue;
    }
    if (source.hidden) continue;
    const pattern =
      /(?:密码|口令|password|passwd|pwd)["']?\s*(?:[：:=]|是|为)\s*(?:[“"']([^”"'\r\n]+)[”"']|([^\s，；;,\r\n]+))/gi;
    source.text = source.text.replace(pattern, (match, quoted, plain) => {
      const secret = quoted ?? plain;
      const id = add(secret, source.location + '（密码）');
      Object.assign(file.sources.at(-1)!, { parentId: source.id, hidden: 'password' });
      const start = match.lastIndexOf(secret);
      return match.slice(0, start) + '〔密码来源 ' + id + '〕' + match.slice(start + secret.length);
    });
  }
  if (file.sources.some((source) => source.hidden === 'unsupported'))
    file.warnings.push('发现 Token、私钥、密钥或地址内嵌凭据；本次不导入，且不会写入普通备注。');
  if (privateKey)
    file.warnings.push('私钥块缺少结束标记，其后内容未参与识别，请修正原文件后重试。');
  return file;
}
