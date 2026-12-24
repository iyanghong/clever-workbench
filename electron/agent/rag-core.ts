import { createHash } from 'node:crypto';
import type { KnowledgeSearchHit } from '../../src/agent-types';
import type { StoredChunk } from './local-db';

export const CURRENT_CHUNK_SCHEMA_VERSION = 3;

export type IndexSourceItem = {
  kind: 'document' | 'ledger' | 'task' | 'guidance';
  objectId: string;
  subId?: string;
  sourceHash?: string;
  locator?: import('../../src/knowledge-types').KnowledgeLocator;
  systemId: string | null;
  systemName?: string;
  contextHeader?: string;
  title: string;
  text: string;
  updatedAt: number;
};

const MAX_CHUNK_CHARS = 1200;
const CHUNK_OVERLAP = 120;
const MAX_PER_OBJECT_DEFAULT = 3;

export function stripLocalImages(markdown: string): string {
  return markdown.replace(
    /!\[([^\]]*)\]\((?:workbench-asset:\/\/|\.?\/?)(?!https?:|data:)[^)]+\)/g,
    (_m, alt) => (alt ? `[图片：${alt}]` : '[图片]'),
  );
}

export function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

/**
 * Split a section body into structural blocks (fenced code blocks, Markdown tables, paragraphs)
 * so chunking avoids cutting in the middle of code blocks or tables whenever possible.
 */
function splitStructuralBlocks(body: string): string[] {
  const lines = body.split('\n');
  const blocks: string[] = [];
  let buf: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let inTable = false;

  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) blocks.push(text);
    buf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!inFence) {
        if (buf.length) flush();
        inFence = true;
        inTable = false;
        fenceChar = fenceMatch[1][0];
        buf.push(line);
      } else if (fenceMatch[1][0] === fenceChar) {
        buf.push(line);
        flush();
        inFence = false;
        fenceChar = '';
      } else {
        buf.push(line);
      }
      continue;
    }

    if (inFence) {
      buf.push(line);
      continue;
    }

    const looksLikeTableRow = /^\s*\|.*\|\s*$/.test(line);
    if (looksLikeTableRow) {
      if (!inTable && buf.length) flush();
      inTable = true;
      buf.push(line);
      continue;
    }

    if (inTable) {
      flush();
      inTable = false;
    }

    if (!line.trim()) {
      flush();
      continue;
    }

    buf.push(line);
  }
  flush();
  return blocks;
}

function sliceOversizedBlock(block: string, maxChars: number, overlap: number): string[] {
  if (block.length <= maxChars) return [block];
  // Prefer splitting on newline boundaries before falling back to character slicing.
  const lines = block.split('\n');
  if(lines.length>2&&/^\s*\|.*\|\s*$/.test(lines[0])&&/^\s*\|[\s:|-]+\|\s*$/.test(lines[1])){
    const header=lines.slice(0,2).join('\n')+'\n';
    if(header.length<=maxChars/2){
      return sliceOversizedBlock(lines.slice(2).join('\n'),maxChars-header.length,overlap).map(part=>header+part);
    }
  }
  const pieces: string[] = [];
  let current = '';
  for (const line of lines) {
    if (line.length > maxChars) {
      if (current.trim()) {
        pieces.push(current.trim());
        current = '';
      }
      let offset = 0;
      while (offset < line.length) {
        const end = Math.min(line.length, offset + maxChars);
        const part = line.slice(offset, end).trim();
        if (part) pieces.push(part);
        if (end >= line.length) break;
        offset = Math.max(offset + 1, end - overlap);
      }
      continue;
    }
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length > maxChars) {
      if (current.trim()) pieces.push(current.trim());
      current = line;
    } else {
      current = candidate;
    }
  }
  if (current.trim()) pieces.push(current.trim());
  return pieces;
}

function packSectionBlocks(body: string, maxChars: number): string[] {
  if (body.length <= maxChars) return [body];
  const blocks = splitStructuralBlocks(body);
  const packed: string[] = [];
  let current = '';

  for (const block of blocks) {
    if (block.length > maxChars) {
      if (current.trim()) {
        packed.push(current.trim());
        current = '';
      }
      packed.push(...sliceOversizedBlock(block, maxChars, CHUNK_OVERLAP));
      continue;
    }
    const candidate = current ? `${current}\n\n${block}` : block;
    if (candidate.length > maxChars) {
      if (current.trim()) packed.push(current.trim());
      current = block;
    } else {
      current = candidate;
    }
  }
  if (current.trim()) packed.push(current.trim());
  return packed.length ? packed : [body.slice(0, maxChars)];
}

export function chunkMarkdownDocument(item: IndexSourceItem): StoredChunk[] {
  const cleaned = stripLocalImages(item.text).replace(/\r\n?/g, '\n').trim();
  const idPrefix = item.subId
    ? `${item.kind}:${item.objectId}:${item.subId}`
    : `${item.kind}:${item.objectId}`;
  const headerLine = item.contextHeader?.trim() ? `[上下文] ${item.contextHeader.trim()}\n` : '';
  const effectiveMax = Math.max(320, MAX_CHUNK_CHARS - headerLine.length);

  if (!cleaned) {
    const content = `${headerLine}${item.title}`.trim();
    return [
      {
        id: `${idPrefix}:0`,
        kind: item.kind,
        objectId: item.objectId,
        systemId: item.systemId,
        title: item.title,
        section: item.locator?.label ?? '',
        sourceHash: item.sourceHash,
        locatorJson: JSON.stringify(item.locator),
        content,
        contentHash: hashText(
          `v${CURRENT_CHUNK_SCHEMA_VERSION}\n${item.sourceHash ?? ''}\n${item.title}\n${content}`,
        ),
        updatedAt: item.updatedAt,
      },
    ];
  }

  const lines = cleaned.split('\n');
  const sections: Array<{ heading: string; body: string }> = [];
  const headingStack: Array<{ level: number; text: string }> = [];
  let currentBody: string[] = [];
  let inFence = false;
  let fenceChar = '';

  const flushSection = () => {
    const body = currentBody.join('\n').trim();
    if (!body) return;
    const heading = headingStack.map((h) => h.text).join(' / ');
    sections.push({ heading, body });
    currentBody = [];
  };

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
      } else if (fenceMatch[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      currentBody.push(line);
      continue;
    }
    if (!inFence && !item.locator) {
      const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (match) {
        flushSection();
        const level = match[1].length;
        const text = match[2].trim();
        while (headingStack.length && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, text });
        continue;
      }
    }
    currentBody.push(line);
  }
  flushSection();

  if (!sections.length) {
    sections.push({ heading: '', body: cleaned });
  }

  const chunks: StoredChunk[] = [];
  let seq = 0;
  for (const sec of sections) {
    const slices = packSectionBlocks(sec.body, effectiveMax);
    for (const slice of slices) {
      const content = `${headerLine}${slice}`.trim();
      chunks.push({
        id: `${idPrefix}:${seq++}`,
        kind: item.kind,
        objectId: item.objectId,
        systemId: item.systemId,
        title: item.title,
        section: item.locator?.label ?? sec.heading,
        sourceHash: item.sourceHash,
        locatorJson: JSON.stringify(item.locator),
        content,
        contentHash: hashText(
          `v${CURRENT_CHUNK_SCHEMA_VERSION}\n${item.sourceHash ?? ''}\n${item.title}\n${sec.heading}\n${content}`,
        ),
        updatedAt: item.updatedAt,
      });
    }
  }
  return chunks;
}

export function buildAllChunks(items: IndexSourceItem[]): StoredChunk[] {
  const chunks: StoredChunk[] = [];
  for (const item of items) {
    chunks.push(...chunkMarkdownDocument(item));
  }
  return chunks;
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function stripContextHeaderLine(content: string): string {
  return content.replace(/^\[上下文\]\s*[^\n]*\n?/, '').trim();
}

export function extractSnippet(content: string, query: string, maxLen = 240): string {
  const body = stripContextHeaderLine(content) || content;
  const flat = body.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  const terms = query
    .normalize('NFKC')
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  const lower = flat.normalize('NFKC').toLowerCase();
  let bestIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) bestIdx = idx;
  }
  if (bestIdx < 0) return flat.slice(0, maxLen) + '…';
  const start = Math.max(0, bestIdx - Math.floor(maxLen / 3));
  const end = Math.min(flat.length, start + maxLen);
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}

export type RankedChunkCandidate = {
  chunk: StoredChunk;
  score: number;
  matchMode: 'hybrid' | 'keyword' | 'vector';
};

export function rankHybridCandidates(params: {
  query: string;
  keywordHits: Array<{ chunk: StoredChunk; rank: number }>;
  vectorQuery?: Float32Array | null;
  vectors?: Array<{ chunk: StoredChunk; vector: Float32Array }>;
  limit: number;
  maxPerObject?: number;
  focusSystemIds?: string[];
  now?: number;
}): RankedChunkCandidate[] {
  const k = 60;
  const scored = new Map<
    string,
    {
      chunk: StoredChunk;
      rrf: number;
      hasKeyword: boolean;
      hasVector: boolean;
    }
  >();

  for (const hit of params.keywordHits) {
    const entry = scored.get(hit.chunk.id) ?? {
      chunk: hit.chunk,
      rrf: 0,
      hasKeyword: false,
      hasVector: false,
    };
    entry.rrf += 1 / (k + hit.rank);
    entry.hasKeyword = true;
    scored.set(hit.chunk.id, entry);
  }

  if (params.vectorQuery && params.vectors?.length) {
    const vecRanked = params.vectors
      .map((item) => ({
        chunk: item.chunk,
        sim: cosineSimilarity(params.vectorQuery!, item.vector),
      }))
      .filter((item) => item.sim > 0.1)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, Math.max(params.limit * 4, 40));

    vecRanked.forEach((item, idx) => {
      const entry = scored.get(item.chunk.id) ?? {
        chunk: item.chunk,
        rrf: 0,
        hasKeyword: false,
        hasVector: false,
      };
      entry.rrf += 1 / (k + idx + 1);
      entry.hasVector = true;
      scored.set(item.chunk.id, entry);
    });
  }

  const normalizedQuery = params.query.normalize('NFKC').toLowerCase().trim();
  const queryTerms = normalizedQuery.split(/\s+/).filter(Boolean);
  const focusSet = new Set(params.focusSystemIds ?? []);
  const now = params.now ?? Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;

  const boosted = [...scored.values()].map((item) => {
    let score = item.rrf;
    const titleLower = item.chunk.title.normalize('NFKC').toLowerCase();
    const sectionLower = item.chunk.section.normalize('NFKC').toLowerCase();

    // Title / section exact phrase or full-term match boost
    if (normalizedQuery && titleLower.includes(normalizedQuery)) {
      score += 0.008;
    } else if (
      queryTerms.length > 0 &&
      queryTerms.every((t) => titleLower.includes(t) || sectionLower.includes(t))
    ) {
      score += 0.005;
    }

    // Priority boost for focused / mounted systems
    if (item.chunk.systemId && focusSet.has(item.chunk.systemId)) {
      score += 0.004;
    }

    // Gentle recency boost for documents & tasks updated recently (capped so relevance dominates)
    if (
      (item.chunk.kind === 'document' || item.chunk.kind === 'task') &&
      item.chunk.updatedAt > 1_000_000_000_000
    ) {
      const ageDays = Math.max(0, (now - item.chunk.updatedAt) / DAY_MS);
      const decay = 1 / (1 + ageDays / 90);
      score += 0.0015 * decay;
    }

    return {
      chunk: item.chunk,
      score,
      matchMode: (item.hasKeyword && item.hasVector
        ? 'hybrid'
        : item.hasVector
          ? 'vector'
          : 'keyword') as 'hybrid' | 'keyword' | 'vector',
    };
  });

  boosted.sort((a, b) => b.score - a.score);

  const maxPerObject = Math.max(1, params.maxPerObject ?? MAX_PER_OBJECT_DEFAULT);
  const perObjectCount = new Map<string, number>();
  const selected: RankedChunkCandidate[] = [];

  for (const item of boosted) {
    const objKey = `${item.chunk.kind}:${item.chunk.objectId}`;
    const count = perObjectCount.get(objKey) ?? 0;
    if (count >= maxPerObject) continue;
    perObjectCount.set(objKey, count + 1);
    selected.push(item);
    if (selected.length >= params.limit) break;
  }

  return selected;
}

export function rankHybridResults(params: {
  query: string;
  keywordHits: Array<{ chunk: StoredChunk; rank: number }>;
  vectorQuery?: Float32Array | null;
  vectors?: Array<{ chunk: StoredChunk; vector: Float32Array }>;
  limit: number;
  maxPerObject?: number;
  focusSystemIds?: string[];
  now?: number;
  systemNames?: Record<string, string>;
}): KnowledgeSearchHit[] {
  const selected = rankHybridCandidates(params);
  return selected.map((item) => ({
    kind: item.chunk.kind,
    objectId: item.chunk.objectId,
    systemId: item.chunk.systemId,
    ...(item.chunk.systemId && params.systemNames?.[item.chunk.systemId]
      ? { systemName: params.systemNames[item.chunk.systemId] }
      : {}),
    title: item.chunk.title,
    ...(item.chunk.locatorJson ? { locator: JSON.parse(item.chunk.locatorJson) } : {}),
    ...(item.chunk.section ? { section: item.chunk.section } : {}),
    snippet: extractSnippet(item.chunk.content, params.query),
    score: Number(item.score.toFixed(6)),
    matchMode: item.matchMode,
    updatedAt: item.chunk.updatedAt,
  }));
}
