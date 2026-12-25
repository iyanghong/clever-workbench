import type { Store } from '../../../electron/store';
import { runToolWorker, ToolCancelledError } from '../../../electron/tools/runner';
import {
  defaultDirDiffSettings,
  type DirCompareSummary,
  type DirDiffCommand,
  type DirDiffSettings,
  type DirDiffState,
  type FileDiffDetail,
  type GitBranchOption,
  type GitTreeSnapshot,
} from '../contract';
import { validateDirDiffSettings } from './validation';
import type { DirDiffWork } from './worker';

const MAX_DIFF_CACHE = 40;

export class Controller {
  private abortController: AbortController | null = null;
  private fileDiffAbort: AbortController | null = null;
  private fileDiffCache = new Map<string, FileDiffDetail>();
  private state: DirDiffState = {
    busy: false,
    operation: '',
    progress: null,
    error: '',
    notice: '',
    output: '',
    settings: { ...defaultDirDiffSettings },
    compare: null,
    selectedDiffPath: '',
    fileDiff: null,
    fileDiffLoading: false,
    fileDiffError: '',
    branches: [],
    selectedBranch: '',
    branchesLoadedFor: '',
    gitTree: null,
  };
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private store: Store,
    private workerPath: string,
  ) {}

  get busy() {
    return this.state.busy;
  }

  private protectedRoots(): string[] {
    return [this.store.root];
  }

  private readSettings(): DirDiffSettings {
    const raw = this.store.get('dirDiffSettings', defaultDirDiffSettings);
    const merged: DirDiffSettings = {
      ...defaultDirDiffSettings,
      ...(raw && typeof raw === 'object' ? (raw as Partial<DirDiffSettings>) : {}),
    };
    validateDirDiffSettings(merged);
    return merged;
  }

  private saveSettings(next: DirDiffSettings) {
    validateDirDiffSettings(next);
    const current = this.readSettings();
    if (
      current.leftDir === next.leftDir &&
      current.rightDir === next.rightDir &&
      current.gitDir === next.gitDir &&
      current.ignoreCommonNoise === next.ignoreCommonNoise &&
      current.useGitignore === next.useGitignore &&
      current.customIgnore === next.customIgnore &&
      current.ignoreEol === next.ignoreEol &&
      current.ignoreWhitespace === next.ignoreWhitespace &&
      current.viewMode === next.viewMode &&
      current.gitSortBy === next.gitSortBy
    ) {
      return;
    }
    this.store.set('dirDiffSettings', { ...next });
    this.store.markChanged();
  }

  snapshot(): DirDiffState {
    const settings = this.readSettings();
    return structuredClone({
      ...this.state,
      settings,
    });
  }

  private cacheFileDiff(key: string, detail: FileDiffDetail) {
    if (this.fileDiffCache.has(key)) this.fileDiffCache.delete(key);
    this.fileDiffCache.set(key, detail);
    if (this.fileDiffCache.size > MAX_DIFF_CACHE) {
      const oldest = this.fileDiffCache.keys().next().value;
      if (oldest !== undefined) this.fileDiffCache.delete(oldest);
    }
  }

  private start<T>(
    operation: string,
    work: () => DirDiffWork,
    done: (value: T) => void,
    failed?: () => void,
  ) {
    this.state.busy = true;
    this.state.operation = operation;
    this.state.error = '';
    this.state.notice = '';
    this.state.progress = { phase: '正在准备', processed: 0, total: null };
    const controller = new AbortController();
    this.abortController = controller;

    this.pending = (async () => {
      try {
        const result = await runToolWorker<T>(
          this.workerPath,
          work(),
          (progress) => {
            this.state.progress = progress;
          },
          controller.signal,
        );
        done(result);
      } catch (cause) {
        if (cause instanceof ToolCancelledError) {
          this.state.notice = cause.message;
          this.state.error = '';
        } else {
          this.state.error = cause instanceof Error ? cause.message : String(cause);
        }
        failed?.();
      } finally {
        if (this.abortController === controller) this.abortController = null;
        this.state.busy = false;
        this.state.operation = '';
        this.state.progress = null;
      }
    })();
  }

  async command(command: DirDiffCommand): Promise<DirDiffState> {
    if (!command || typeof command !== 'object') throw new Error('工具指令无效。');

    if (command.type === 'clear-notice') {
      this.state.notice = '';
      this.state.error = '';
      return this.snapshot();
    }

    if (command.type === 'cancel') {
      if (this.abortController) {
        this.abortController.abort();
      }
      if (this.fileDiffAbort) {
        this.fileDiffAbort.abort();
      }
      return this.snapshot();
    }

    if (command.type === 'settings') {
      this.saveSettings(command.settings);
      return this.snapshot();
    }

    if (command.type === 'load-file-diff') {
      if (!this.state.compare) throw new Error('请先执行目录对比。');
      const { relativePath, forceLarge = false } = command;
      if (typeof relativePath !== 'string' || !relativePath.trim())
        throw new Error('请选择要查看的文件。');

      const cacheKey = `${this.state.compare.scannedAt}:${relativePath}:${forceLarge ? '1' : '0'}`;
      this.state.selectedDiffPath = relativePath;
      this.state.fileDiffError = '';

      const cached = this.fileDiffCache.get(cacheKey);
      if (cached) {
        this.state.fileDiff = cached;
        this.state.fileDiffLoading = false;
        return this.snapshot();
      }

      this.fileDiffAbort?.abort();
      const abort = new AbortController();
      this.fileDiffAbort = abort;
      this.state.fileDiffLoading = true;
      this.state.fileDiff = null;

      const summary = this.state.compare;
      try {
        const detail = await runToolWorker<FileDiffDetail>(
          this.workerPath,
          {
            kind: 'file-diff',
            leftDir: summary.leftDir,
            rightDir: summary.rightDir,
            relativePath,
            ignoreEol: summary.options.ignoreEol,
            ignoreWhitespace: summary.options.ignoreWhitespace,
            forceLarge,
          } satisfies DirDiffWork,
          () => {},
          abort.signal,
        );
        if (this.fileDiffAbort === abort && this.state.compare?.scannedAt === summary.scannedAt) {
          this.cacheFileDiff(cacheKey, detail);
          this.state.fileDiff = detail;
          this.state.fileDiffLoading = false;
        }
      } catch (cause) {
        if (!(cause instanceof ToolCancelledError) && this.fileDiffAbort === abort) {
          this.state.fileDiffError = cause instanceof Error ? cause.message : String(cause);
          this.state.fileDiffLoading = false;
        }
      } finally {
        if (this.fileDiffAbort === abort) this.fileDiffAbort = null;
      }
      return this.snapshot();
    }

    if (this.state.busy) throw new Error('已有分析或导出任务正在进行，请等待完成或先取消。');

    if (command.type === 'compare') {
      const current = this.readSettings();
      const nextSettings: DirDiffSettings = {
        ...current,
        leftDir: command.leftDir.trim(),
        rightDir: command.rightDir.trim(),
        ignoreCommonNoise: Boolean(command.ignoreCommonNoise),
        useGitignore: Boolean(command.useGitignore),
        customIgnore: typeof command.customIgnore === 'string' ? command.customIgnore : '',
        ignoreEol: Boolean(command.ignoreEol),
        ignoreWhitespace: Boolean(command.ignoreWhitespace),
      };
      this.saveSettings(nextSettings);
      this.fileDiffAbort?.abort();
      this.fileDiffCache.clear();
      this.state.selectedDiffPath = '';
      this.state.fileDiff = null;
      this.state.fileDiffError = '';
      this.state.fileDiffLoading = false;

      this.start<DirCompareSummary>(
        'compare',
        () => ({
          kind: 'compare',
          leftDir: nextSettings.leftDir,
          rightDir: nextSettings.rightDir,
          options: {
            ignoreCommonNoise: nextSettings.ignoreCommonNoise,
            useGitignore: nextSettings.useGitignore,
            customIgnore: nextSettings.customIgnore,
            ignoreEol: nextSettings.ignoreEol,
            ignoreWhitespace: nextSettings.ignoreWhitespace,
          },
        }),
        (summary) => {
          this.state.compare = summary;
          const diffTotal =
            summary.counts.added + summary.counts.removed + summary.counts.modified;
          this.state.notice = diffTotal
            ? `对比完成：新增 ${summary.counts.added}、修改 ${summary.counts.modified}、删除 ${summary.counts.removed}、一致 ${summary.counts.same}${summary.counts.skipped ? `、跳过 ${summary.counts.skipped}` : ''}。`
            : `对比完成：两侧目录内容一致（共 ${summary.counts.same} 个文件${summary.counts.skipped ? `，跳过 ${summary.counts.skipped} 项` : ''}）。`;
        },
      );
      return this.snapshot();
    }

    if (command.type === 'export-compare') {
      if (!this.state.compare) throw new Error('请先完成目录对比后再导出。');
      if (!['diff', 'markdown', 'csv'].includes(command.format))
        throw new Error('导出格式无效。');
      const summary = this.state.compare;
      const relativePaths = Array.isArray(command.relativePaths)
        ? command.relativePaths.filter((item): item is string => typeof item === 'string')
        : undefined;
      this.start<{ targetPath: string; exportedCount: number }>(
        'export-compare',
        () => ({
          kind: 'export-compare',
          summary,
          format: command.format,
          targetPath: command.targetPath,
          protectedRoots: this.protectedRoots(),
          ...(relativePaths?.length ? { relativePaths } : {}),
        }),
        ({ targetPath, exportedCount }) => {
          this.state.output = targetPath;
          this.state.notice = `已导出 ${exportedCount} 条记录至 ${targetPath}`;
        },
      );
      return this.snapshot();
    }

    if (command.type === 'git-branches') {
      const sourceDir = command.sourceDir.trim();
      const current = this.readSettings();
      this.saveSettings({ ...current, gitDir: sourceDir });
      this.start<{
        branches: GitBranchOption[];
        currentRef: string;
        defaultBranch: string;
        isShallow: boolean;
      }>(
        'git-branches',
        () => ({ kind: 'git-branches', sourceDir }),
        ({ branches, defaultBranch }) => {
          this.state.branches = branches;
          this.state.selectedBranch = defaultBranch;
          this.state.branchesLoadedFor = sourceDir;
          this.state.notice = `已读取 ${branches.length} 个分支，当前默认选中 ${defaultBranch}。`;
        },
      );
      return this.snapshot();
    }

    if (command.type === 'git-scan') {
      const sourceDir = command.sourceDir.trim();
      const current = this.readSettings();
      this.saveSettings({ ...current, gitDir: sourceDir });
      this.start<{ snapshot: GitTreeSnapshot; branches: GitBranchOption[] }>(
        'git-scan',
        () => ({
          kind: 'git-scan',
          sourceDir,
          ...(command.branch ? { branch: command.branch } : {}),
        }),
        ({ snapshot, branches }) => {
          this.state.gitTree = snapshot;
          this.state.branches = branches;
          this.state.selectedBranch = snapshot.branch;
          this.state.branchesLoadedFor = sourceDir;
          this.state.notice = `已扫描 ${snapshot.counts.total} 个文件（已跟踪 ${snapshot.counts.tracked}${snapshot.counts.modified ? `，未提交修改 ${snapshot.counts.modified}` : ''}${snapshot.counts.untracked ? `，未跟踪 ${snapshot.counts.untracked}` : ''}）。`;
        },
      );
      return this.snapshot();
    }

    if (command.type === 'export-git-tree') {
      if (!this.state.gitTree) throw new Error('请先扫描 Git 目录后再导出。');
      if (!['csv', 'markdown'].includes(command.format)) throw new Error('导出格式无效。');
      const snapshot = this.state.gitTree;
      const relativePaths = Array.isArray(command.relativePaths)
        ? command.relativePaths.filter((item): item is string => typeof item === 'string')
        : undefined;
      this.start<{ targetPath: string; exportedCount: number }>(
        'export-git-tree',
        () => ({
          kind: 'export-git-tree',
          snapshot,
          format: command.format,
          targetPath: command.targetPath,
          protectedRoots: this.protectedRoots(),
          ...(relativePaths?.length ? { relativePaths } : {}),
        }),
        ({ targetPath, exportedCount }) => {
          this.state.output = targetPath;
          this.state.notice = `已导出 ${exportedCount} 个文件记录至 ${targetPath}`;
        },
      );
      return this.snapshot();
    }

    throw new Error('不支持的工具指令。');
  }

  async dispose() {
    this.abortController?.abort();
    this.fileDiffAbort?.abort();
    await this.pending.catch(() => {});
  }
}
