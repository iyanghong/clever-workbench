import type { DiffRow } from '../../src/shared/text-diff';
import type { ToolProgress } from '../../src/tool-types';

export type DirDiffTab = 'compare' | 'git-tree';
export type DiffViewMode = 'unified' | 'split';
export type GitTreeSortBy = 'name-asc' | 'name-desc' | 'date-desc' | 'date-asc';

export type DirDiffSettings = {
  leftDir: string;
  rightDir: string;
  gitDir: string;
  ignoreCommonNoise: boolean;
  useGitignore: boolean;
  customIgnore: string;
  ignoreEol: boolean;
  ignoreWhitespace: boolean;
  viewMode: DiffViewMode;
  gitSortBy: GitTreeSortBy;
};

export const defaultDirDiffSettings: DirDiffSettings = {
  leftDir: '',
  rightDir: '',
  gitDir: '',
  ignoreCommonNoise: true,
  useGitignore: false,
  customIgnore: '',
  ignoreEol: false,
  ignoreWhitespace: false,
  viewMode: 'unified',
  gitSortBy: 'name-asc',
};

export type DirCompareStatus = 'added' | 'removed' | 'modified' | 'same' | 'skipped';

export type DirCompareOptions = {
  ignoreCommonNoise: boolean;
  useGitignore: boolean;
  customIgnore: string;
  ignoreEol: boolean;
  ignoreWhitespace: boolean;
};

export type DirCompareEntry = {
  relativePath: string;
  status: DirCompareStatus;
  binary: boolean;
  leftSize: number | null;
  rightSize: number | null;
  leftHash?: string;
  rightHash?: string;
  encoding?: string;
  normalizedEqual?: boolean;
  skipReason?: string;
};

export type DirCompareCounts = {
  added: number;
  removed: number;
  modified: number;
  same: number;
  skipped: number;
};

export type DirCompareSummary = {
  leftDir: string;
  rightDir: string;
  scannedAt: number;
  options: DirCompareOptions;
  entries: DirCompareEntry[];
  counts: DirCompareCounts;
  limitReached: boolean;
  limitMessage: string;
};

export type FileDiffDetail = {
  relativePath: string;
  status: DirCompareStatus;
  binary: boolean;
  tooLarge: boolean;
  tooLargeReason?: string;
  leftSize: number | null;
  rightSize: number | null;
  leftHash?: string;
  rightHash?: string;
  leftEncoding?: string;
  rightEncoding?: string;
  added: number;
  removed: number;
  same: number;
  truncated?: boolean;
  rows: DiffRow[];
  unifiedPatch: string;
};

export type GitBranchOption = {
  ref: string;
  label: string;
  isCurrent: boolean;
};

export type GitWorkingStatus = 'clean' | 'modified' | 'deleted' | 'untracked';

export type GitTreeEntry = {
  relativePath: string;
  tracked: boolean;
  workingStatus: GitWorkingStatus;
  commitTimestamp: number | null;
  commitSha: string;
  commitFullSha: string;
  author: string;
  subject: string;
  mtimeMs: number | null;
  isSubmodule?: boolean;
};

export type GitTreeCounts = {
  total: number;
  tracked: number;
  modified: number;
  deleted: number;
  untracked: number;
};

export type GitTreeSnapshot = {
  sourceDir: string;
  repoRoot: string;
  scope: string;
  branch: string;
  currentRef: string;
  isWorkingTreeBranch: boolean;
  isShallow: boolean;
  scannedAt: number;
  entries: GitTreeEntry[];
  counts: GitTreeCounts;
};

export type DirDiffState = {
  busy: boolean;
  operation: string;
  progress: ToolProgress | null;
  error: string;
  notice: string;
  output: string;
  settings: DirDiffSettings;
  compare: DirCompareSummary | null;
  selectedDiffPath: string;
  fileDiff: FileDiffDetail | null;
  fileDiffLoading: boolean;
  fileDiffError: string;
  branches: GitBranchOption[];
  selectedBranch: string;
  branchesLoadedFor: string;
  gitTree: GitTreeSnapshot | null;
};

export type DirDiffCommand =
  | { type: 'settings'; settings: DirDiffSettings }
  | {
      type: 'compare';
      leftDir: string;
      rightDir: string;
      ignoreCommonNoise: boolean;
      useGitignore: boolean;
      customIgnore: string;
      ignoreEol: boolean;
      ignoreWhitespace: boolean;
    }
  | { type: 'load-file-diff'; relativePath: string; forceLarge?: boolean }
  | {
      type: 'export-compare';
      format: 'diff' | 'markdown' | 'csv';
      targetPath: string;
      relativePaths?: string[];
    }
  | { type: 'git-branches'; sourceDir: string }
  | { type: 'git-scan'; sourceDir: string; branch?: string }
  | {
      type: 'export-git-tree';
      format: 'csv' | 'markdown';
      targetPath: string;
      relativePaths?: string[];
    }
  | { type: 'cancel' }
  | { type: 'clear-notice' };

export type State = DirDiffState;
export type Command = DirDiffCommand;
