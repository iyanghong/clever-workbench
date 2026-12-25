import type {
  DirCompareEntry,
  DirCompareStatus,
  GitTreeEntry,
  GitTreeSortBy,
} from './contract';

export type CompareTreeNode = {
  key: string;
  name: string;
  relativePath: string;
  kind: 'folder' | 'file';
  entry?: DirCompareEntry;
  diffCount: number;
  totalCount: number;
  children: CompareTreeNode[];
};

export type GitFolderNode = {
  key: string;
  name: string;
  relativePath: string;
  kind: 'folder' | 'file';
  entry?: GitTreeEntry;
  latestCommitTimestamp: number | null;
  latestCommitSha: string;
  latestAuthor: string;
  latestSubject: string;
  trackedCount: number;
  untrackedCount: number;
  dirtyCount: number;
  children: GitFolderNode[];
};

export type CompareFilter = {
  onlyDiff: boolean;
  status: 'all' | DirCompareStatus;
  search: string;
};

export type GitTreeFilter = {
  search: string;
  hideUntracked: boolean;
  startDate: string; // YYYY-MM-DD or ''
  endDate: string; // YYYY-MM-DD or ''
  sortBy: GitTreeSortBy;
};

export function formatLocalDateTime(timestampSec: number | null): string {
  if (timestampSec === null || !Number.isFinite(timestampSec)) return '—';
  const date = new Date(timestampSec * 1000);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

export function formatLocalDateTimeFull(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '—';
  const date = new Date(ms);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function compareStatusLabel(status: DirCompareStatus): string {
  switch (status) {
    case 'added':
      return '新增';
    case 'removed':
      return '删除';
    case 'modified':
      return '修改';
    case 'same':
      return '一致';
    case 'skipped':
      return '跳过';
  }
}

export function workingStatusLabel(status: GitTreeEntry['workingStatus']): string {
  switch (status) {
    case 'clean':
      return '';
    case 'modified':
      return '未提交修改';
    case 'deleted':
      return '工作区已删除';
    case 'untracked':
      return '未跟踪';
  }
}

export function filterCompareEntries(
  entries: readonly DirCompareEntry[],
  filter: CompareFilter,
): DirCompareEntry[] {
  const needle = filter.search.trim().toLocaleLowerCase();
  return entries.filter((entry) => {
    if (filter.onlyDiff && entry.status === 'same') return false;
    if (filter.status !== 'all' && entry.status !== filter.status) return false;
    if (needle && !entry.relativePath.toLocaleLowerCase().includes(needle)) return false;
    return true;
  });
}

export function buildCompareTree(entries: readonly DirCompareEntry[]): CompareTreeNode[] {
  const root: CompareTreeNode = {
    key: '',
    name: '',
    relativePath: '',
    kind: 'folder',
    diffCount: 0,
    totalCount: 0,
    children: [],
  };
  const folders = new Map<string, CompareTreeNode>([['', root]]);

  const ensureFolder = (folderPath: string): CompareTreeNode => {
    const existing = folders.get(folderPath);
    if (existing) return existing;
    const parts = folderPath.split('/');
    const name = parts.at(-1)!;
    const parentPath = parts.slice(0, -1).join('/');
    const parent = ensureFolder(parentPath);
    const node: CompareTreeNode = {
      key: `dir:${folderPath}`,
      name,
      relativePath: folderPath,
      kind: 'folder',
      diffCount: 0,
      totalCount: 0,
      children: [],
    };
    parent.children.push(node);
    folders.set(folderPath, node);
    return node;
  };

  for (const entry of entries) {
    const parts = entry.relativePath.split('/');
    const name = parts.at(-1)!;
    const parentPath = parts.slice(0, -1).join('/');
    const parent = ensureFolder(parentPath);
    const isDiff = entry.status !== 'same';
    parent.children.push({
      key: `file:${entry.relativePath}`,
      name,
      relativePath: entry.relativePath,
      kind: 'file',
      entry,
      diffCount: isDiff ? 1 : 0,
      totalCount: 1,
      children: [],
    });
  }

  const finalize = (node: CompareTreeNode) => {
    if (node.kind === 'file') return;
    let diffCount = 0;
    let totalCount = 0;
    for (const child of node.children) {
      finalize(child);
      diffCount += child.diffCount;
      totalCount += child.totalCount;
    }
    node.diffCount = diffCount;
    node.totalCount = totalCount;
    node.children.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });
  };

  finalize(root);
  return root.children;
}

export function collectCompareFolderKeys(nodes: readonly CompareTreeNode[]): string[] {
  const keys: string[] = [];
  const walk = (list: readonly CompareTreeNode[]) => {
    for (const node of list) {
      if (node.kind === 'folder') {
        keys.push(node.key);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return keys;
}

function parseDateBoundSec(value: string, endOfDay: boolean): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  if (endOfDay) date.setDate(date.getDate() + 1);
  return Math.floor(date.getTime() / 1000);
}

export function filterGitEntries(
  entries: readonly GitTreeEntry[],
  filter: GitTreeFilter,
): GitTreeEntry[] {
  const needle = filter.search.trim().toLocaleLowerCase();
  const startSec = parseDateBoundSec(filter.startDate, false);
  const endSec = parseDateBoundSec(filter.endDate, true);
  const hasDateFilter = startSec !== null || endSec !== null;

  return entries.filter((entry) => {
    if (filter.hideUntracked && !entry.tracked) return false;
    if (needle) {
      const hay = `${entry.relativePath} ${entry.author} ${entry.subject} ${entry.commitSha}`.toLocaleLowerCase();
      if (!hay.includes(needle)) return false;
    }
    if (hasDateFilter) {
      if (entry.commitTimestamp === null) return false;
      if (startSec !== null && entry.commitTimestamp < startSec) return false;
      if (endSec !== null && entry.commitTimestamp >= endSec) return false;
    }
    return true;
  });
}

function compareGitNodes(a: GitFolderNode, b: GitFolderNode, sortBy: GitTreeSortBy): number {
  if (sortBy === 'name-asc' || sortBy === 'name-desc') {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    const cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    return sortBy === 'name-asc' ? cmp : -cmp;
  }
  const ta = a.latestCommitTimestamp;
  const tb = b.latestCommitTimestamp;
  if (ta === null && tb === null) {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  }
  if (ta === null) return 1;
  if (tb === null) return -1;
  if (ta !== tb) return sortBy === 'date-desc' ? tb - ta : ta - tb;
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
}

export function buildGitFolderTree(
  entries: readonly GitTreeEntry[],
  sortBy: GitTreeSortBy = 'name-asc',
): GitFolderNode[] {
  const root: GitFolderNode = {
    key: '',
    name: '',
    relativePath: '',
    kind: 'folder',
    latestCommitTimestamp: null,
    latestCommitSha: '',
    latestAuthor: '',
    latestSubject: '',
    trackedCount: 0,
    untrackedCount: 0,
    dirtyCount: 0,
    children: [],
  };
  const folders = new Map<string, GitFolderNode>([['', root]]);

  const ensureFolder = (folderPath: string): GitFolderNode => {
    const existing = folders.get(folderPath);
    if (existing) return existing;
    const parts = folderPath.split('/');
    const name = parts.at(-1)!;
    const parentPath = parts.slice(0, -1).join('/');
    const parent = ensureFolder(parentPath);
    const node: GitFolderNode = {
      key: `dir:${folderPath}`,
      name,
      relativePath: folderPath,
      kind: 'folder',
      latestCommitTimestamp: null,
      latestCommitSha: '',
      latestAuthor: '',
      latestSubject: '',
      trackedCount: 0,
      untrackedCount: 0,
      dirtyCount: 0,
      children: [],
    };
    parent.children.push(node);
    folders.set(folderPath, node);
    return node;
  };

  for (const entry of entries) {
    const parts = entry.relativePath.split('/');
    const name = parts.at(-1)!;
    const parentPath = parts.slice(0, -1).join('/');
    const parent = ensureFolder(parentPath);
    parent.children.push({
      key: `file:${entry.relativePath}`,
      name,
      relativePath: entry.relativePath,
      kind: 'file',
      entry,
      // Untracked files do NOT participate in parent folder Git latest commit date rollup.
      latestCommitTimestamp: entry.tracked ? entry.commitTimestamp : null,
      latestCommitSha: entry.tracked ? entry.commitSha : '',
      latestAuthor: entry.tracked ? entry.author : '',
      latestSubject: entry.tracked ? entry.subject : '',
      trackedCount: entry.tracked ? 1 : 0,
      untrackedCount: entry.tracked ? 0 : 1,
      dirtyCount: entry.workingStatus === 'modified' || entry.workingStatus === 'deleted' ? 1 : 0,
      children: [],
    });
  }

  const finalize = (node: GitFolderNode) => {
    if (node.kind === 'file') return;
    let latestTs: number | null = null;
    let latestSha = '';
    let latestAuthor = '';
    let latestSubject = '';
    let trackedCount = 0;
    let untrackedCount = 0;
    let dirtyCount = 0;

    for (const child of node.children) {
      finalize(child);
      trackedCount += child.trackedCount;
      untrackedCount += child.untrackedCount;
      dirtyCount += child.dirtyCount;
      if (
        child.latestCommitTimestamp !== null &&
        (latestTs === null || child.latestCommitTimestamp > latestTs)
      ) {
        latestTs = child.latestCommitTimestamp;
        latestSha = child.latestCommitSha;
        latestAuthor = child.latestAuthor;
        latestSubject = child.latestSubject;
      }
    }
    node.latestCommitTimestamp = latestTs;
    node.latestCommitSha = latestSha;
    node.latestAuthor = latestAuthor;
    node.latestSubject = latestSubject;
    node.trackedCount = trackedCount;
    node.untrackedCount = untrackedCount;
    node.dirtyCount = dirtyCount;
    node.children.sort((a, b) => compareGitNodes(a, b, sortBy));
  };

  finalize(root);
  return root.children;
}

export function collectGitFolderKeys(nodes: readonly GitFolderNode[]): string[] {
  const keys: string[] = [];
  const walk = (list: readonly GitFolderNode[]) => {
    for (const node of list) {
      if (node.kind === 'folder') {
        keys.push(node.key);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return keys;
}

export function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

export function escapeMarkdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replace(/\r?\n/g, ' ');
}

export function formatCompareListCsv(entries: readonly DirCompareEntry[]): string {
  const header = ['相对路径', '变更状态', '文件类型', '左侧大小(字节)', '右侧大小(字节)', '备注'];
  const rows = entries.map((entry) => {
    const noteParts: string[] = [];
    if (entry.encoding) noteParts.push(entry.encoding);
    if (entry.normalizedEqual) noteParts.push('忽略空白/换行后一致');
    if (entry.skipReason) noteParts.push(entry.skipReason);
    return [
      entry.relativePath,
      compareStatusLabel(entry.status),
      entry.binary ? '二进制' : '文本',
      entry.leftSize === null ? '' : String(entry.leftSize),
      entry.rightSize === null ? '' : String(entry.rightSize),
      noteParts.join('；'),
    ]
      .map(escapeCsvCell)
      .join(',');
  });
  return `\ufeff${[header.map(escapeCsvCell).join(','), ...rows].join('\r\n')}\r\n`;
}

export function formatCompareListMarkdown(
  leftDir: string,
  rightDir: string,
  entries: readonly DirCompareEntry[],
): string {
  const lines = [
    '# 目录差异清单',
    '',
    `- 基准目录（左）：\`${leftDir}\``,
    `- 对比目录（右）：\`${rightDir}\``,
    `- 导出条目数：${entries.length}`,
    '',
    '| 相对路径 | 状态 | 类型 | 左侧大小 | 右侧大小 | 备注 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const entry of entries) {
    const noteParts: string[] = [];
    if (entry.encoding) noteParts.push(entry.encoding);
    if (entry.normalizedEqual) noteParts.push('忽略空白/换行后一致');
    if (entry.skipReason) noteParts.push(entry.skipReason);
    lines.push(
      `| \`${escapeMarkdownCell(entry.relativePath)}\` | ${compareStatusLabel(entry.status)} | ${entry.binary ? '二进制' : '文本'} | ${formatBytes(entry.leftSize)} | ${formatBytes(entry.rightSize)} | ${escapeMarkdownCell(noteParts.join('；') || '—')} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

export function formatGitTreeCsv(entries: readonly GitTreeEntry[]): string {
  const header = ['相对路径', '最后提交日期', '提交哈希', '提交者', '提交说明', '工作区状态'];
  const rows = entries.map((entry) =>
    [
      entry.relativePath,
      entry.tracked ? formatLocalDateTime(entry.commitTimestamp) : '',
      entry.commitSha,
      entry.author,
      entry.subject,
      workingStatusLabel(entry.workingStatus) || '已提交',
    ]
      .map(escapeCsvCell)
      .join(','),
  );
  return `\ufeff${[header.map(escapeCsvCell).join(','), ...rows].join('\r\n')}\r\n`;
}

export function formatGitTreeMarkdown(
  sourceDir: string,
  branch: string,
  entries: readonly GitTreeEntry[],
): string {
  const lines = [
    '# Git 文件最后提交日期清单',
    '',
    `- 目录：\`${sourceDir}\``,
    `- 分支 / 引用：\`${branch}\``,
    `- 导出文件数：${entries.length}`,
    '',
    '| 相对路径 | 最后提交日期 | 提交哈希 | 提交者 | 提交说明 | 工作区状态 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const entry of entries) {
    lines.push(
      `| \`${escapeMarkdownCell(entry.relativePath)}\` | ${entry.tracked ? formatLocalDateTime(entry.commitTimestamp) : '—'} | ${entry.commitSha ? `\`${entry.commitSha}\`` : '—'} | ${escapeMarkdownCell(entry.author || '—')} | ${escapeMarkdownCell(entry.subject || '—')} | ${workingStatusLabel(entry.workingStatus) || '已提交'} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}
