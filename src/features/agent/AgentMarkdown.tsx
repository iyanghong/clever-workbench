import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Tooltip } from 'antd';
import {
  CheckIcon,
  CopyIcon,
  FileTextIcon,
  ListPlusIcon,
  NotePencilIcon,
  StackIcon,
  TrayIcon,
} from '@phosphor-icons/react';
import type { AgentVerifiedCitation } from '../../agent-types';
import { cleanIpcError } from '../../shared/ipc-error';

type Block =
  | { kind: 'code'; lang: string; content: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'table'; headers: string[]; rows: string[][] }
  | { kind: 'ul'; items: string[] }
  | { kind: 'ol'; start: number; items: string[] }
  | { kind: 'hr' }
  | { kind: 'p'; text: string };

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length >= 1 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function parseBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fence = /^(`{3,}|~{3,})([\w#+-]*)/.exec(trimmed);
    if (fence) {
      const fenceChar = fence[1][0];
      const lang = fence[2] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${fenceChar}{3,}\\s*$`).test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang, content: codeLines.join('\n') });
      continue;
    }

    // Horizontal rule
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) {
      blocks.push({ kind: 'hr' });
      i++;
      continue;
    }

    // Heading
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1].length, text: heading[2] });
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push({ kind: 'blockquote', lines: quoteLines });
      continue;
    }

    // Markdown table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ kind: 'table', headers, rows });
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*+]\s+/, ''));
        i++;
      }
      blocks.push({ kind: 'ul', items });
      continue;
    }

    // Ordered list
    const olMatch = /^\s*(\d+)[.)]\s+/.exec(line);
    if (olMatch) {
      const start = Number(olMatch[1]) || 1;
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''));
        i++;
      }
      blocks.push({ kind: 'ol', start, items });
      continue;
    }

    // Paragraph
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(`{3,}|~{3,})/.test(lines[i].trim()) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^(?:[-*_]\s*){3,}$/.test(lines[i].trim()) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ kind: 'p', text: para.join('\n') });
  }

  return blocks;
}

function CodeBlock({
  lang,
  content,
  onError,
}: {
  lang: string;
  content: string;
  onError?: (msg: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy() {
    try {
      await window.desktop.copyText(content);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1600);
    } catch (cause) {
      onError?.(cleanIpcError(cause));
    }
  }

  return (
    <div className="agent-code-block">
      <div className="agent-code-header">
        <span>{lang || 'code'}</span>
        <Tooltip title={copied ? '已复制' : '复制代码'}>
          <Button
            type="text"
            size="small"
            aria-label={copied ? '已复制代码' : '复制代码'}
            icon={copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            onClick={() => void handleCopy()}
          >
            {copied ? '已复制' : '复制'}
          </Button>
        </Tooltip>
      </div>
      <pre>
        <code>{content}</code>
      </pre>
    </div>
  );
}

function citationIcon(kind: AgentVerifiedCitation['kind']) {
  if (kind === 'system') return <StackIcon size={12} />;
  if (kind === 'document') return <FileTextIcon size={12} />;
  return <TrayIcon size={12} />;
}

function citationKindLabel(kind: AgentVerifiedCitation['kind']): string {
  if (kind === 'system') return '系统';
  if (kind === 'document') return '知识文档';
  return '工作任务';
}

export function resolveCitationToken(
  token: string,
  citations: AgentVerifiedCitation[],
): { citation: AgentVerifiedCitation; section?: string } | null {
  // Strictly resolve [[ref:1]] or [[ref:1#章节标题]] against the turn's verified whitelist
  const refMatch = /^\[\[ref:(\d+)(?:#([^\]]+))?\]\]$/.exec(token);
  if (!refMatch) return null;
  const refKey = refMatch[1];
  const sectionOverride = refMatch[2]?.trim();
  const found = citations.find((c) => c.refKey === refKey);
  if (!found) return null;
  if (sectionOverride) {
    const locator = found.locations?.find(
      (loc) => loc.label === sectionOverride || loc.anchor === sectionOverride,
    );
    if (!locator) return null;
    return { citation: { ...found, locator, section: locator.label }, section: locator.label };
  }
  return { citation: found, section: found.section };
}

function renderInline(
  text: string,
  citations: AgentVerifiedCitation[],
  onOpenCitation?: (citation: AgentVerifiedCitation, section?: string) => void,
  onError?: (msg: string) => void,
  keyPrefix = '',
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Order matters: inline code first, then citations, bold, strikethrough, italic, safe external link.
  const pattern =
    /(`[^`\n]+`|\[\[ref:\d+(?:#[^\]]+)?\]\]|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\*(?!\s)[^*\n]+?(?<!\s)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('[[') && token.endsWith(']]')) {
      const resolved = resolveCitationToken(token, citations);
      if (resolved && onOpenCitation) {
        const { citation, section } = resolved;
        const label =
          citation.kind === 'document' && section
            ? `${citationKindLabel(citation.kind)} · ${citation.title} › ${section}`
            : `${citationKindLabel(citation.kind)} · ${citation.title}`;
        nodes.push(
          <button
            key={key}
            type="button"
            className="agent-citation-pill"
            title={`打开${label}`}
            onClick={() => onOpenCitation(citation, section)}
          >
            {citationIcon(citation.kind)}
            <span>{label}</span>
          </button>,
        );
      } else {
        // Unverified/hallucinated citation is ALWAYS downgraded (never a dead link)
        nodes.push(token);
      }
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      nodes.push(
        <strong key={key}>
          {renderInline(token.slice(2, -2), citations, onOpenCitation, onError, `${key}-b`)}
        </strong>,
      );
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      nodes.push(
        <del key={key}>
          {renderInline(token.slice(2, -2), citations, onOpenCitation, onError, `${key}-d`)}
        </del>,
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key}>
          {renderInline(token.slice(1, -1), citations, onOpenCitation, onError, `${key}-i`)}
        </em>,
      );
    } else if (match[2] && match[3]) {
      const href = match[3];
      nodes.push(
        <button
          key={key}
          type="button"
          className="agent-ext-link"
          title={href}
          onClick={() => {
            void window.desktop.openExternal(href).catch((cause) => {
              onError?.(cleanIpcError(cause));
            });
          }}
        >
          {match[2]}
        </button>,
      );
    } else {
      nodes.push(token);
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export function AgentMarkdown({
  text,
  citations = [],
  onOpenCitation,
  onError,
}: {
  text: string;
  citations?: AgentVerifiedCitation[];
  onOpenCitation?: (citation: AgentVerifiedCitation, section?: string) => void;
  onError?: (msg: string) => void;
}) {
  const blocks = parseBlocks(text);

  return (
    <div className="agent-md">
      {blocks.map((block, idx) => {
        if (block.kind === 'code') {
          return (
            <CodeBlock key={idx} lang={block.lang} content={block.content} onError={onError} />
          );
        }
        if (block.kind === 'hr') return <hr key={idx} />;
        if (block.kind === 'heading') {
          const inner = renderInline(block.text, citations, onOpenCitation, onError, `h-${idx}`);
          if (block.level <= 2) return <h2 key={idx}>{inner}</h2>;
          return <h3 key={idx}>{inner}</h3>;
        }
        if (block.kind === 'blockquote') {
          return (
            <blockquote key={idx}>
              {block.lines.map((line, j) => (
                <p key={j}>
                  {renderInline(line, citations, onOpenCitation, onError, `q-${idx}-${j}`)}
                </p>
              ))}
            </blockquote>
          );
        }
        if (block.kind === 'table') {
          return (
            <div key={idx} className="agent-table-wrap">
              <table>
                <thead>
                  <tr>
                    {block.headers.map((h, j) => (
                      <th key={j}>
                        {renderInline(h, citations, onOpenCitation, onError, `th-${idx}-${j}`)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, r) => (
                    <tr key={r}>
                      {block.headers.map((_, c) => (
                        <td key={c}>
                          {renderInline(
                            row[c] ?? '',
                            citations,
                            onOpenCitation,
                            onError,
                            `td-${idx}-${r}-${c}`,
                          )}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.kind === 'ul') {
          return (
            <ul key={idx}>
              {block.items.map((item, j) => (
                <li key={j}>
                  {renderInline(item, citations, onOpenCitation, onError, `ul-${idx}-${j}`)}
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === 'ol') {
          return (
            <ol key={idx} start={block.start}>
              {block.items.map((item, j) => (
                <li key={j}>
                  {renderInline(item, citations, onOpenCitation, onError, `ol-${idx}-${j}`)}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={idx} style={{ whiteSpace: 'pre-wrap' }}>
            {renderInline(block.text, citations, onOpenCitation, onError, `p-${idx}`)}
          </p>
        );
      })}
    </div>
  );
}

export function AgentSourcesDrawer({
  citations,
  disabled = false,
  onOpenCitation,
  canPatch,
  onProposePatch,
  onProposeCheckTask,
}: {
  citations: AgentVerifiedCitation[];
  disabled?: boolean;
  onOpenCitation: (citation: AgentVerifiedCitation, section?: string) => void;
  canPatch?: (citation: AgentVerifiedCitation) => boolean;
  onProposePatch?: (citation: AgentVerifiedCitation) => void;
  onProposeCheckTask?: (citation: AgentVerifiedCitation) => void;
}) {
  if (!citations.length) return null;
  const deduped: AgentVerifiedCitation[] = [];
  const seen = new Set<string>();
  for (const c of citations) {
    const key = `${c.kind}:${c.objectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (c.locations?.length)
      for (const locator of c.locations) deduped.push({ ...c, locator, section: locator.label });
    else deduped.push(c);
  }
  return (
    <details className="agent-sources-drawer">
      <summary>参考来源（{deduped.length}）</summary>
      <div className="agent-sources-list">
        {deduped.map((c, index) => (
          <div
            key={`${c.kind}:${c.objectId}:${c.section}:${c.locator?.anchor}`}
            className="agent-source-row"
          >
            <button
              type="button"
              className="agent-citation-pill"
              onClick={() => onOpenCitation(c, c.section)}
            >
              {citationIcon(c.kind)}
              <span>
                {citationKindLabel(c.kind)} · {c.title}
                {c.section && c.kind === 'document' ? ` › ${c.section}` : ''}
                {c.systemName && c.kind !== 'system' ? `（${c.systemName}）` : ''}
              </span>
            </button>
            {(index === 0 ||
              deduped[index - 1].objectId !== c.objectId ||
              deduped[index - 1].kind !== c.kind) &&
              (onProposePatch || onProposeCheckTask) &&
              (c.kind === 'document' || c.kind === 'system') && (
                <div className="agent-source-actions">
                  {c.kind === 'document' && onProposePatch && (!canPatch || canPatch(c)) && (
                    <Button
                      type="text"
                      size="small"
                      disabled={disabled}
                      aria-label={`为文档 ${c.title} 生成修订建议`}
                      icon={<NotePencilIcon size={12} />}
                      onClick={() => onProposePatch(c)}
                    >
                      修订建议
                    </Button>
                  )}
                  {onProposeCheckTask && (
                    <Button
                      type="text"
                      size="small"
                      disabled={disabled}
                      aria-label={`围绕 ${c.title} 创建核查任务`}
                      icon={<ListPlusIcon size={12} />}
                      onClick={() => onProposeCheckTask(c)}
                    >
                      建核查任务
                    </Button>
                  )}
                </div>
              )}
          </div>
        ))}
      </div>
    </details>
  );
}
