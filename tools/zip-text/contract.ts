import type { ToolProgress } from '../../src/tool-types';

export type ZipSettings = { source: string; outputDir: string; partSizeMB: number };
export const defaultZipSettings: ZipSettings = { source: '', outputDir: '', partSizeMB: 50 };
export type TextPart = {
  id: string;
  index: number;
  count: number;
  size: number;
  identity: string;
  preview: string;
  error?: string;
};
export const GIT_COMMIT_PAGE_SIZES = [10, 20, 50, 100] as const;
export type GitCommitPageSize = (typeof GIT_COMMIT_PAGE_SIZES)[number];
export const DEFAULT_GIT_COMMIT_PAGE_SIZE: GitCommitPageSize = 20;

export type GitCommit = {
  sha: string;
  timestamp: number;
  author: string;
  email: string;
  subject: string;
  /** 当关键字命中提交正文（%b）时截取的 1 行摘要；未命中正文时省略。 */
  bodySnippet?: string;
  /** 该条提交是否属于最近一次“应用筛选”的结果（用于“仅看已选”视图）。 */
  inCurrentFilter?: boolean;
};
export type GitFilter = {
  source: string;
  branch: string;
  author: string;
  keyword?: string;
  start: string;
  end: string;
  recentHours: 0 | 24 | 48;
};
export type GitPreview = {
  source: string;
  commits: string[];
  available: string[];
  missing: string[];
  sizes: Record<string, number>;
  bytes: number;
};
export type State = {
  busy: boolean;
  operation: string;
  progress: ToolProgress | null;
  error: string;
  notice: string;
  output: string;
  restoreOutputPreview?: string;
  exportOutputPreview?: string;
  settings: ZipSettings;
  parts: TextPart[];
  partsReady: boolean;
  partsDescription: string;
  branches: { label: string; ref: string }[];
  branch: string;
  /**
   * 完整筛选结果保存在主进程控制器内存中，轮询 snapshot() 仅下发当前页切片与统计，
   * 避免大仓库下每 400ms 轮询都对全量提交数组执行 structuredClone 与跨 IPC 传输。
   */
  commits: GitCommit[];
  commitTotal: number;
  commitFilteredTotal: number;
  commitPage: number;
  commitPageSize: GitCommitPageSize;
  commitSelectedOnly: boolean;
  commitQueried: boolean;
  commitKeyword: string;
  commitOutsideSelected: number;
  /** 仅由 git.commits.allShas 按需一次性返回，不保存在轮询快照中。 */
  commitAllShas?: string[];
  preview: GitPreview | null;
};
export type Command =
  | { type: 'settings'; value: ZipSettings }
  | { type: 'pack'; settings: ZipSettings; password: string; commits?: string[] }
  | { type: 'git.export'; settings: ZipSettings; commits: string[] }
  | { type: 'git.export.previewOutput'; source: string; outputDir: string }
  | { type: 'restore'; settings: ZipSettings; password: string }
  | { type: 'restore.previewOutput'; parent: string }
  | { type: 'paste.restore'; settings: ZipSettings; password: string }
  | { type: 'paste.capture'; replaceId?: string }
  | { type: 'paste.remove'; id: string }
  | { type: 'paste.clear' }
  | { type: 'git.branches'; source: string }
  | {
      type: 'git.commits';
      filter: GitFilter;
      pageSize?: GitCommitPageSize;
      selected?: string[];
    }
  | {
      type: 'git.commits.view';
      page?: number;
      pageSize?: GitCommitPageSize;
      selectedOnly?: boolean;
      selected?: string[];
    }
  | { type: 'git.commits.allShas' }
  | { type: 'git.preview'; source: string; commits: string[] };
export type ZipState = State;
export type ZipCommand = Command;
