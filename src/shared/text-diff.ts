export type DiffRow = {
  type: 'same' | 'added' | 'removed';
  left: number | null;
  right: number | null;
  text: string;
};

export type DiffResult = {
  rows: DiffRow[];
  added: number;
  removed: number;
  same: number;
  truncated?: boolean;
};

export type InlineSegment = {
  text: string;
  changed: boolean;
};

export type DiffHunkLine = DiffRow & {
  segments?: InlineSegment[];
};

export type DiffHunk = {
  id: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: DiffHunkLine[];
};

export type DiffSection =
  | { kind: 'hunk'; hunk: DiffHunk }
  | { kind: 'collapsed'; id: string; startIndex: number; endIndex: number; count: number };

export type SplitDiffCell = {
  line: number | null;
  text: string;
  type: 'same' | 'added' | 'removed' | 'empty';
  segments?: InlineSegment[];
};

export type SplitDiffRow = {
  left: SplitDiffCell;
  right: SplitDiffCell;
};

export type DiffLinesOptions = {
  leftKeys?: readonly string[];
  rightKeys?: readonly string[];
  maxEditDistance?: number;
};

type MiddleSplit = {
  leftA: number;
  leftB: number;
  rightA: number;
  rightB: number;
  midOps: Array<{ kind: 'same' | 'removed' | 'added'; aIndex: number; bIndex: number }>;
};

const DEFAULT_MAX_EDIT_DISTANCE = 6000;
const MAX_INLINE_BLOCK_LINES = 24;
const MAX_INLINE_LINE_LENGTH = 1000;
const MIN_INLINE_SIMILARITY = 0.25;

function findMiddleSplit(
  aKeys: readonly string[],
  bKeys: readonly string[],
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  maxEditDistance: number,
): MiddleSplit | null {
  const n = aEnd - aStart;
  const m = bEnd - bStart;
  const maxD = Math.min(Math.ceil((n + m) / 2), maxEditDistance);
  const delta = n - m;
  const odd = (delta & 1) !== 0;
  const offset = maxD + 1;
  const size = 2 * maxD + 3;
  const vf = new Int32Array(size).fill(-1);
  const vb = new Int32Array(size).fill(-1);
  vf[1 + offset] = 0;
  vb[1 + offset] = 0;

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let down: boolean;
      let prevX: number;
      if (k === -d || (k !== d && vf[k - 1 + offset] < vf[k + 1 + offset])) {
        down = true;
        prevX = vf[k + 1 + offset];
      } else {
        down = false;
        prevX = vf[k - 1 + offset];
      }
      if (prevX < 0) continue;
      const prevY = prevX - (down ? k + 1 : k - 1);
      let xStart = d === 0 ? 0 : down ? prevX : prevX + 1;
      let yStart = d === 0 ? 0 : down ? prevY + 1 : prevY;
      if (xStart > n || yStart > m) {
        vf[k + offset] = xStart;
        continue;
      }
      let x = xStart;
      let y = yStart;
      while (x < n && y < m && aKeys[aStart + x] === bKeys[bStart + y]) {
        x++;
        y++;
      }
      vf[k + offset] = x;

      if (odd && d > 0) {
        const c = delta - k;
        if (c >= -(d - 1) && c <= d - 1) {
          const rx = vb[c + offset];
          const ry = rx - c;
          if (rx >= 0 && rx <= n && ry >= 0 && ry <= m && x + rx >= n) {
            const midOps: MiddleSplit['midOps'] = [];
            if (down) {
              midOps.push({ kind: 'added', aIndex: -1, bIndex: bStart + prevY });
            } else {
              midOps.push({ kind: 'removed', aIndex: aStart + prevX, bIndex: -1 });
            }
            for (let step = 0; step < x - xStart; step++) {
              midOps.push({
                kind: 'same',
                aIndex: aStart + xStart + step,
                bIndex: bStart + yStart + step,
              });
            }
            return {
              leftA: aStart + prevX,
              leftB: bStart + prevY,
              rightA: aStart + x,
              rightB: bStart + y,
              midOps,
            };
          }
        }
      }
    }

    for (let c = -d; c <= d; c += 2) {
      let down: boolean;
      let prevRx: number;
      if (c === -d || (c !== d && vb[c - 1 + offset] < vb[c + 1 + offset])) {
        down = true;
        prevRx = vb[c + 1 + offset];
      } else {
        down = false;
        prevRx = vb[c - 1 + offset];
      }
      if (prevRx < 0) continue;
      const prevRy = prevRx - (down ? c + 1 : c - 1);
      const rxStart = d === 0 ? 0 : down ? prevRx : prevRx + 1;
      const ryStart = d === 0 ? 0 : down ? prevRy + 1 : prevRy;
      if (rxStart > n || ryStart > m) {
        vb[c + offset] = rxStart;
        continue;
      }
      let rx = rxStart;
      let ry = ryStart;
      while (rx < n && ry < m && aKeys[aEnd - 1 - rx] === bKeys[bEnd - 1 - ry]) {
        rx++;
        ry++;
      }
      vb[c + offset] = rx;

      if (!odd && d > 0) {
        const k = delta - c;
        if (k >= -d && k <= d) {
          const fx = vf[k + offset];
          const fy = fx - k;
          if (fx >= 0 && fx <= n && fy >= 0 && fy <= m && fx + rx >= n) {
            const origStartA = aEnd - rx;
            const origStartB = bEnd - ry;
            const matchCount = rx - rxStart;
            const midOps: MiddleSplit['midOps'] = [];
            for (let step = 0; step < matchCount; step++) {
              midOps.push({
                kind: 'same',
                aIndex: origStartA + step,
                bIndex: origStartB + step,
              });
            }
            if (down) {
              midOps.push({ kind: 'added', aIndex: -1, bIndex: bEnd - 1 - prevRy });
            } else {
              midOps.push({ kind: 'removed', aIndex: aEnd - 1 - prevRx, bIndex: -1 });
            }
            return {
              leftA: origStartA,
              leftB: origStartB,
              rightA: aEnd - prevRx,
              rightB: bEnd - prevRy,
              midOps,
            };
          }
        }
      }
    }
  }

  return null;
}

export function diffLines(
  leftLines: readonly string[],
  rightLines: readonly string[],
  options: DiffLinesOptions = {},
): DiffResult {
  const aKeys = options.leftKeys ?? leftLines;
  const bKeys = options.rightKeys ?? rightLines;
  const maxEditDistance = options.maxEditDistance ?? DEFAULT_MAX_EDIT_DISTANCE;
  const rows: DiffRow[] = [];
  let added = 0;
  let removed = 0;
  let same = 0;
  let truncated = false;

  const pushSame = (aIndex: number, bIndex: number) => {
    rows.push({
      type: 'same',
      left: aIndex + 1,
      right: bIndex + 1,
      text: rightLines[bIndex],
    });
    same++;
  };
  const pushRemoved = (aIndex: number) => {
    rows.push({
      type: 'removed',
      left: aIndex + 1,
      right: null,
      text: leftLines[aIndex],
    });
    removed++;
  };
  const pushAdded = (bIndex: number) => {
    rows.push({
      type: 'added',
      left: null,
      right: bIndex + 1,
      text: rightLines[bIndex],
    });
    added++;
  };

  const recurse = (aStart: number, aEnd: number, bStart: number, bEnd: number) => {
    let prefix = 0;
    while (
      aStart + prefix < aEnd &&
      bStart + prefix < bEnd &&
      aKeys[aStart + prefix] === bKeys[bStart + prefix]
    ) {
      pushSame(aStart + prefix, bStart + prefix);
      prefix++;
    }
    const midAStart = aStart + prefix;
    const midBStart = bStart + prefix;

    let suffix = 0;
    while (
      aEnd - 1 - suffix >= midAStart &&
      bEnd - 1 - suffix >= midBStart &&
      aKeys[aEnd - 1 - suffix] === bKeys[bEnd - 1 - suffix]
    ) {
      suffix++;
    }
    const midAEnd = aEnd - suffix;
    const midBEnd = bEnd - suffix;

    if (midAStart === midAEnd) {
      for (let j = midBStart; j < midBEnd; j++) pushAdded(j);
    } else if (midBStart === midBEnd) {
      for (let i = midAStart; i < midAEnd; i++) pushRemoved(i);
    } else {
      const split = findMiddleSplit(aKeys, bKeys, midAStart, midAEnd, midBStart, midBEnd, maxEditDistance);
      if (!split) {
        truncated = true;
        for (let i = midAStart; i < midAEnd; i++) pushRemoved(i);
        for (let j = midBStart; j < midBEnd; j++) pushAdded(j);
      } else {
        recurse(midAStart, split.leftA, midBStart, split.leftB);
        for (const op of split.midOps) {
          if (op.kind === 'same') pushSame(op.aIndex, op.bIndex);
          else if (op.kind === 'removed') pushRemoved(op.aIndex);
          else pushAdded(op.bIndex);
        }
        recurse(split.rightA, midAEnd, split.rightB, midBEnd);
      }
    }

    for (let step = 0; step < suffix; step++) {
      pushSame(midAEnd + step, midBEnd + step);
    }
  };

  recurse(0, leftLines.length, 0, rightLines.length);
  return truncated ? { rows, added, removed, same, truncated } : { rows, added, removed, same };
}

function tokenizeInline(line: string): string[] {
  return line.match(/\s+|[\p{L}\p{N}_]+|./gu) ?? [];
}

function mergeSegments(parts: InlineSegment[]): InlineSegment[] {
  const merged: InlineSegment[] = [];
  for (const part of parts) {
    if (!part.text) continue;
    const last = merged.at(-1);
    if (last && last.changed === part.changed) last.text += part.text;
    else merged.push({ ...part });
  }
  return merged;
}

export function computeInlineSegments(
  leftText: string,
  rightText: string,
): { left: InlineSegment[]; right: InlineSegment[] } | null {
  if (
    leftText === rightText ||
    !leftText ||
    !rightText ||
    leftText.length > MAX_INLINE_LINE_LENGTH ||
    rightText.length > MAX_INLINE_LINE_LENGTH
  ) {
    return null;
  }
  const leftTokens = tokenizeInline(leftText);
  const rightTokens = tokenizeInline(rightText);
  const diff = diffLines(leftTokens, rightTokens, { maxEditDistance: 300 });
  if (diff.truncated) return null;

  let sameChars = 0;
  const leftParts: InlineSegment[] = [];
  const rightParts: InlineSegment[] = [];
  for (const row of diff.rows) {
    if (row.type === 'same') {
      sameChars += row.text.length;
      leftParts.push({ text: row.text, changed: false });
      rightParts.push({ text: row.text, changed: false });
    } else if (row.type === 'removed') {
      leftParts.push({ text: row.text, changed: true });
    } else {
      rightParts.push({ text: row.text, changed: true });
    }
  }
  const maxLen = Math.max(leftText.length, rightText.length);
  if (maxLen === 0 || sameChars / maxLen < MIN_INLINE_SIMILARITY) return null;

  return {
    left: mergeSegments(leftParts),
    right: mergeSegments(rightParts),
  };
}

export function enrichInlineHighlights(rows: readonly DiffRow[]): DiffHunkLine[] {
  const enriched: DiffHunkLine[] = rows.map((row) => ({ ...row }));
  let index = 0;
  while (index < enriched.length) {
    if (enriched[index].type !== 'removed') {
      index++;
      continue;
    }
    const remStart = index;
    while (index < enriched.length && enriched[index].type === 'removed') index++;
    const remEnd = index;
    const addStart = index;
    while (index < enriched.length && enriched[index].type === 'added') index++;
    const addEnd = index;

    const remCount = remEnd - remStart;
    const addCount = addEnd - addStart;
    const pairs = Math.min(remCount, addCount);
    if (pairs > 0 && Math.max(remCount, addCount) <= MAX_INLINE_BLOCK_LINES) {
      for (let pair = 0; pair < pairs; pair++) {
        const inline = computeInlineSegments(
          enriched[remStart + pair].text,
          enriched[addStart + pair].text,
        );
        if (inline) {
          enriched[remStart + pair].segments = inline.left;
          enriched[addStart + pair].segments = inline.right;
        }
      }
    }
  }
  return enriched;
}

function makeHunk(id: number, slice: readonly DiffRow[]): DiffHunk {
  const lines = enrichInlineHighlights(slice);
  let oldStart = 0;
  let oldCount = 0;
  let newStart = 0;
  let newCount = 0;
  for (const row of slice) {
    if (row.left !== null) {
      if (oldStart === 0) oldStart = row.left;
      oldCount++;
    }
    if (row.right !== null) {
      if (newStart === 0) newStart = row.right;
      newCount++;
    }
  }
  const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
  return { id, oldStart, oldCount, newStart, newCount, header, lines };
}

export function buildDiffSections(
  rows: readonly DiffRow[],
  contextLines = 3,
  showAll = false,
): DiffSection[] {
  if (!rows.length) return [];
  if (showAll) {
    return [{ kind: 'hunk', hunk: makeHunk(1, rows) }];
  }

  const changedIndices: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].type !== 'same') changedIndices.push(i);
  }
  if (!changedIndices.length) return [];

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(rows.length - 1, idx + contextLines);
    const prev = ranges.at(-1);
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const sections: DiffSection[] = [];
  let cursor = 0;
  let hunkId = 1;
  for (const range of ranges) {
    if (range.start > cursor) {
      sections.push({
        kind: 'collapsed',
        id: `gap-${cursor}-${range.start - 1}`,
        startIndex: cursor,
        endIndex: range.start - 1,
        count: range.start - cursor,
      });
    }
    sections.push({
      kind: 'hunk',
      hunk: makeHunk(hunkId++, rows.slice(range.start, range.end + 1)),
    });
    cursor = range.end + 1;
  }
  if (cursor < rows.length) {
    sections.push({
      kind: 'collapsed',
      id: `gap-${cursor}-${rows.length - 1}`,
      startIndex: cursor,
      endIndex: rows.length - 1,
      count: rows.length - cursor,
    });
  }
  return sections;
}

export function buildSplitRows(lines: readonly DiffHunkLine[]): SplitDiffRow[] {
  const result: SplitDiffRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.type === 'same') {
      result.push({
        left: { line: line.left, text: line.text, type: 'same' },
        right: { line: line.right, text: line.text, type: 'same' },
      });
      index++;
      continue;
    }
    const removedBlock: DiffHunkLine[] = [];
    const addedBlock: DiffHunkLine[] = [];
    while (index < lines.length && lines[index].type === 'removed') {
      removedBlock.push(lines[index++]);
    }
    while (index < lines.length && lines[index].type === 'added') {
      addedBlock.push(lines[index++]);
    }
    const count = Math.max(removedBlock.length, addedBlock.length);
    for (let i = 0; i < count; i++) {
      const rem = removedBlock[i];
      const add = addedBlock[i];
      result.push({
        left: rem
          ? { line: rem.left, text: rem.text, type: 'removed', segments: rem.segments }
          : { line: null, text: '', type: 'empty' },
        right: add
          ? { line: add.right, text: add.text, type: 'added', segments: add.segments }
          : { line: null, text: '', type: 'empty' },
      });
    }
  }
  return result;
}

export function formatUnifiedPatch(
  relativePath: string,
  rows: readonly DiffRow[],
  options: {
    status?: 'added' | 'removed' | 'modified';
    contextLines?: number;
  } = {},
): string {
  const status = options.status ?? 'modified';
  const contextLines = options.contextLines ?? 3;
  const sections = buildDiffSections(rows, contextLines, false);
  const hunks = sections.filter((section) => section.kind === 'hunk').map((section) => section.hunk);
  if (!hunks.length) return '';

  const headerLines = [
    `diff --git a/${relativePath} b/${relativePath}`,
    status === 'added' ? '--- /dev/null' : `--- a/${relativePath}`,
    status === 'removed' ? '+++ /dev/null' : `+++ b/${relativePath}`,
  ];
  const body: string[] = [];
  for (const hunk of hunks) {
    body.push(hunk.header);
    for (const line of hunk.lines) {
      const prefix = line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' ';
      body.push(`${prefix}${line.text}`);
    }
  }
  return [...headerLines, ...body].join('\n');
}

export function splitTextLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = normalized.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function normalizeTextLine(
  line: string,
  options: { ignoreWhitespace?: boolean; ignoreEol?: boolean },
): string {
  let value = options.ignoreEol ? line.replace(/\r$/, '') : line;
  if (options.ignoreWhitespace) value = value.trim().replace(/\s+/g, ' ');
  return value;
}
