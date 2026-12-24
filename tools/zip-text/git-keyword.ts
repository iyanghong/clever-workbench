export type HighlightSegment = {
  text: string;
  matched: boolean;
};

export function parseKeywordTerms(keyword: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of keyword.trim().split(/\s+/)) {
    const normalized = raw.toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    terms.push(normalized);
  }
  return terms;
}

export function matchGitCommitKeyword(
  commit: { sha: string; subject: string; body: string },
  terms: string[],
): { matched: boolean; bodyMatchedTerms: string[]; bodyOnlyTerms: string[] } {
  if (!terms.length) return { matched: true, bodyMatchedTerms: [], bodyOnlyTerms: [] };
  const subject = commit.subject.toLowerCase();
  const body = commit.body.toLowerCase();
  const sha = commit.sha.toLowerCase();
  const bodyMatchedTerms: string[] = [];
  const bodyOnlyTerms: string[] = [];
  for (const term of terms) {
    const inSubject = subject.includes(term);
    const inBody = body.includes(term);
    const inSha = sha.includes(term);
    if (!inSubject && !inBody && !inSha)
      return { matched: false, bodyMatchedTerms: [], bodyOnlyTerms: [] };
    if (inBody) {
      bodyMatchedTerms.push(term);
      if (!inSubject && !inSha) bodyOnlyTerms.push(term);
    }
  }
  return { matched: true, bodyMatchedTerms, bodyOnlyTerms };
}

export function buildBodySnippet(
  body: string,
  bodyMatchedTerms: string[],
  preferredTerms: string[] = [],
  maxLength = 120,
): string | undefined {
  if (!bodyMatchedTerms.length) return undefined;
  const compact = body.replace(/\s+/g, ' ').trim();
  if (!compact) return undefined;
  const lower = compact.toLowerCase();
  const anchorTerms = preferredTerms.length ? preferredTerms : bodyMatchedTerms;
  let firstIndex = -1;
  let firstLength = 0;
  for (const term of anchorTerms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIndex === -1 || idx < firstIndex)) {
      firstIndex = idx;
      firstLength = term.length;
    }
  }
  if (firstIndex === -1) {
    for (const term of bodyMatchedTerms) {
      const idx = lower.indexOf(term);
      if (idx !== -1 && (firstIndex === -1 || idx < firstIndex)) {
        firstIndex = idx;
        firstLength = term.length;
      }
    }
  }
  if (firstIndex === -1) return undefined;
  if (compact.length <= maxLength) return compact;
  const lead = Math.min(28, Math.max(0, Math.floor((maxLength - firstLength) / 3)));
  const start = Math.max(0, Math.min(firstIndex - lead, compact.length - maxLength));
  const end = Math.min(compact.length, start + maxLength);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < compact.length ? '…' : '';
  return `${prefix}${compact.slice(start, end).trim()}${suffix}`;
}

function collectMergedRanges(text: string, terms: string[]): [number, number][] {
  if (!text || !terms.length) return [];
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return [];
  const ranges: [number, number][] = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(term, from);
      if (idx === -1) break;
      ranges.push([idx, idx + term.length]);
      from = idx + term.length;
    }
  }
  if (!ranges.length) return [];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of ranges) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function segmentsFromRanges(text: string, ranges: [number, number][]): HighlightSegment[] {
  if (!ranges.length) return [{ text, matched: false }];
  const result: HighlightSegment[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) result.push({ text: text.slice(cursor, start), matched: false });
    result.push({ text: text.slice(start, end), matched: true });
    cursor = end;
  }
  if (cursor < text.length) result.push({ text: text.slice(cursor), matched: false });
  return result;
}

export function splitHighlightSegments(text: string, terms: string[]): HighlightSegment[] {
  if (!text || !terms.length) return [{ text, matched: false }];
  return segmentsFromRanges(text, collectMergedRanges(text, terms));
}

export function splitShortShaHighlightSegments(
  fullSha: string,
  terms: string[],
  shortLength = 8,
): HighlightSegment[] {
  const shortSha = fullSha.slice(0, shortLength);
  if (!shortSha || !terms.length) return [{ text: shortSha, matched: false }];
  const clipped: [number, number][] = [];
  for (const [start, end] of collectMergedRanges(fullSha, terms)) {
    if (start >= shortLength) break;
    const clampedEnd = Math.min(end, shortLength);
    if (clampedEnd > start) clipped.push([start, clampedEnd]);
  }
  return segmentsFromRanges(shortSha, clipped);
}
