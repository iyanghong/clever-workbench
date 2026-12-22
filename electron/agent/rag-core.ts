import { createHash } from 'node:crypto';
import type { KnowledgeSearchHit } from '../../src/agent-types';
import type { StoredChunk } from './local-db';

export type IndexSourceItem = {
  kind: 'document' | 'ledger' | 'task' | 'guidance';
  objectId: string;
  systemId: string | null;
  title: string;
  text: string;
  updatedAt: number;
};

const MAX_CHUNK_CHARS = 1200;
const CHUNK_OVERLAP = 120;

export function stripLocalImages(markdown: string): string {
  return markdown.replace(/!\[([^\]]*)\]\(workbench-asset:\/\/[^)]+\)/g, (_m, alt) =>
    alt ? `[图片：${alt}]` : '[图片]',
  );
}

export function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

export function chunkMarkdownDocument(item: IndexSourceItem): StoredChunk[] {
  const cleaned = stripLocalImages(item.text).replace(/\r\n?/g, '\n').trim();
  if (!cleaned) {
    const content = item.title;
    return [
      {
        id: `${item.kind}:${item.objectId}:0`,
        kind: item.kind,
        objectId: item.objectId,
        systemId: item.systemId,
        title: item.title,
        section: '',
        content,
        contentHash: hashText(`${item.title}\n${content}`),
        updatedAt: item.updatedAt,
      },
    ];
  }

  const lines = cleaned.split('\n');
  const sections: Array<{ heading: string; body: string }> = [];
  const headingStack: Array<{ level: number; text: string }> = [];
  let currentBody: string[] = [];

  const flushSection = () => {
    const body = currentBody.join('\n').trim();
    if (!body) return;
    const heading = headingStack.map((h) => h.text).join(' / ');
    sections.push({ heading, body });
    currentBody = [];
  };

  for (const line of lines) {
    const match = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (match) {
      flushSection();
      const level = match[1].length;
      const text = match[2].trim();
      while (headingStack.length && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });
    } else {
      currentBody.push(line);
    }
  }
  flushSection();

  if (!sections.length) {
    sections.push({ heading: '', body: cleaned });
  }

  const chunks: StoredChunk[] = [];
  let seq = 0;
  for (const sec of sections) {
    if (sec.body.length <= MAX_CHUNK_CHARS) {
      const content = sec.body;
      chunks.push({
        id: `${item.kind}:${item.objectId}:${seq++}`,
        kind: item.kind,
        objectId: item.objectId,
        systemId: item.systemId,
        title: item.title,
        section: sec.heading,
        content,
        contentHash: hashText(`${item.title}\n${sec.heading}\n${content}`),
        updatedAt: item.updatedAt,
      });
      continue;
    }
    let offset = 0;
    while (offset < sec.body.length) {
      const end = Math.min(sec.body.length, offset + MAX_CHUNK_CHARS);
      const slice = sec.body.slice(offset, end).trim();
      if (slice) {
        chunks.push({
          id: `${item.kind}:${item.objectId}:${seq++}`,
          kind: item.kind,
          objectId: item.objectId,
          systemId: item.systemId,
          title: item.title,
          section: sec.heading,
          content: slice,
          contentHash: hashText(`${item.title}\n${sec.heading}\n${slice}`),
          updatedAt: item.updatedAt,
        });
      }
      if (end >= sec.body.length) break;
      offset = Math.max(offset + 1, end - CHUNK_OVERLAP);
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

export function extractSnippet(content: string, query: string, maxLen = 220): string {
  const flat = content.replace(/\s+/g, ' ').trim();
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

export function rankHybridResults(params: {
  query: string;
  keywordHits: Array<{ chunk: StoredChunk; rank: number }>;
  vectorQuery?: Float32Array | null;
  vectors?: Array<{ chunk: StoredChunk; vector: Float32Array }>;
  limit: number;
}): KnowledgeSearchHit[] {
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
      .slice(0, Math.max(params.limit * 3, 30));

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

  // Deduplicate by (kind, objectId) keeping the highest-scoring chunk per object
  const bestByObject = new Map<string, KnowledgeSearchHit>();
  const ordered = [...scored.values()].sort((a, b) => b.rrf - a.rrf);
  for (const item of ordered) {
    const key = `${item.chunk.kind}:${item.chunk.objectId}`;
    if (bestByObject.has(key)) continue;
    bestByObject.set(key, {
      kind: item.chunk.kind,
      objectId: item.chunk.objectId,
      systemId: item.chunk.systemId,
      title: item.chunk.title,
      ...(item.chunk.section ? { section: item.chunk.section } : {}),
      snippet: extractSnippet(item.chunk.content, params.query),
      score: Number(item.rrf.toFixed(6)),
      matchMode:
        item.hasKeyword && item.hasVector
          ? 'hybrid'
          : item.hasVector
            ? 'vector'
            : 'keyword',
    });
    if (bestByObject.size >= params.limit) break;
  }
  return [...bestByObject.values()];
}
