import { parentPort, workerData } from 'node:worker_threads';
import type { ToolProgress } from '../../../src/tool-types';
import type { DirCompareOptions, DirCompareSummary, GitTreeSnapshot } from '../contract';
import {
  computeFileDiffDetail,
  exportDirectoryComparison,
  scanDirectoryComparison,
} from './dir-compare';
import { exportGitFileTree, listGitBranches, scanGitFileTree } from './git-tree';

export type DirDiffWork =
  | {
      kind: 'compare';
      leftDir: string;
      rightDir: string;
      options: DirCompareOptions;
    }
  | {
      kind: 'file-diff';
      leftDir: string;
      rightDir: string;
      relativePath: string;
      ignoreEol: boolean;
      ignoreWhitespace: boolean;
      forceLarge?: boolean;
    }
  | {
      kind: 'export-compare';
      summary: DirCompareSummary;
      format: 'diff' | 'markdown' | 'csv';
      targetPath: string;
      protectedRoots: string[];
      relativePaths?: string[];
    }
  | {
      kind: 'git-branches';
      sourceDir: string;
    }
  | {
      kind: 'git-scan';
      sourceDir: string;
      branch?: string;
    }
  | {
      kind: 'export-git-tree';
      snapshot: GitTreeSnapshot;
      format: 'csv' | 'markdown';
      targetPath: string;
      protectedRoots: string[];
      relativePaths?: string[];
    };

const report = (progress: ToolProgress) => parentPort!.postMessage({ type: 'progress', progress });
const own = (filename: string) => parentPort!.postMessage({ type: 'owned', filename });

async function run(work: DirDiffWork) {
  switch (work.kind) {
    case 'compare':
      return scanDirectoryComparison(work.leftDir, work.rightDir, work.options, report);
    case 'file-diff':
      return computeFileDiffDetail(work.leftDir, work.rightDir, work.relativePath, {
        ignoreEol: work.ignoreEol,
        ignoreWhitespace: work.ignoreWhitespace,
        forceLarge: work.forceLarge,
      });
    case 'export-compare':
      return exportDirectoryComparison({
        summary: work.summary,
        format: work.format,
        targetPath: work.targetPath,
        protectedRoots: work.protectedRoots,
        relativePaths: work.relativePaths,
        report,
        own,
      });
    case 'git-branches':
      return listGitBranches(work.sourceDir);
    case 'git-scan':
      return scanGitFileTree(work.sourceDir, work.branch, report);
    case 'export-git-tree':
      return exportGitFileTree({
        snapshot: work.snapshot,
        format: work.format,
        targetPath: work.targetPath,
        protectedRoots: work.protectedRoots,
        relativePaths: work.relativePaths,
        report,
        own,
      });
  }
}

void run(workerData as DirDiffWork).then(
  (result) => parentPort!.postMessage({ type: 'result', result }),
  (cause) =>
    parentPort!.postMessage({
      type: 'error',
      error: cause instanceof Error ? cause.message : String(cause),
    }),
);
