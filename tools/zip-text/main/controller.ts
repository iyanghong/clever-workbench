import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { Store } from '../../../electron/store';
import {
  DEFAULT_GIT_COMMIT_PAGE_SIZE,
  GIT_COMMIT_PAGE_SIZES,
  defaultZipSettings,
  type GitCommit,
  type GitCommitPageSize,
  type GitPreview,
  type TextPart,
  type ZipCommand,
  type ZipSettings,
  type ZipState,
} from '../contract';
import { collectionStatus } from './clipboard-parts';
import { runToolWorker } from '../../../electron/tools/runner';
import type { ZipWork } from './worker';
import { validateZipSettings } from './zip-validation';
import { previewExportOutput, previewRestoreOutput } from './zip-archive';

export class Controller {
  private temporary: string | null = null;
  private files = new Map<string, string>();
  private failedParts = new Set<string>();
  /**
   * 完整筛选提交仅缓存在主进程内存中；轮询 snapshot() 每次只下发当前页切片，
   * 避免大仓库下每 400ms 全量 structuredClone 与 IPC 拷贝。
   */
  private filteredCommits: GitCommit[] = [];
  private filteredShaSet = new Set<string>();
  private filteredCommitMap = new Map<string, GitCommit>();
  private knownCommits = new Map<string, GitCommit>();
  private commitScopeKey = '';
  private selectedShas: string[] = [];
  private state: ZipState = {
    busy: false,
    operation: '',
    progress: null,
    error: '',
    notice: '',
    output: '',
    settings: { ...defaultZipSettings },
    parts: [],
    partsReady: false,
    partsDescription: '',
    branches: [],
    branch: '',
    commits: [],
    commitTotal: 0,
    commitFilteredTotal: 0,
    commitPage: 1,
    commitPageSize: DEFAULT_GIT_COMMIT_PAGE_SIZE,
    commitSelectedOnly: false,
    commitQueried: false,
    commitKeyword: '',
    commitOutsideSelected: 0,
    preview: null,
  };
  private pending: Promise<void> = Promise.resolve();
  constructor(
    private store: Store,
    private workerPath: string,
  ) {}
  get busy() {
    return this.state.busy;
  }
  snapshot(): ZipState {
    const settings = this.store.get('zipTextSettings', defaultZipSettings);
    validateZipSettings(settings);
    const { ready, description } = collectionStatus(this.state.parts);
    return structuredClone({
      ...this.state,
      settings,
      parts: this.state.parts.map((part) => ({
        ...part,
        ...(this.failedParts.has(part.id) ? { error: '替换失败，请重新替换或移除。' } : {}),
      })),
      partsReady: ready && !this.failedParts.size,
      partsDescription: this.failedParts.size
        ? '分片替换失败，请重新替换或移除该分片后再还原。'
        : description,
    });
  }
  private save(settings: ZipSettings) {
    validateZipSettings(settings);
    const current = this.store.get('zipTextSettings', defaultZipSettings);
    if (
      current.source === settings.source &&
      current.outputDir === settings.outputDir &&
      current.partSizeMB === settings.partSizeMB
    )
      return;
    this.store.set('zipTextSettings', {
      source: settings.source,
      outputDir: settings.outputDir,
      partSizeMB: settings.partSizeMB,
    });
    this.store.markChanged();
  }
  private async cache() {
    if (!this.temporary) {
      this.temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-ztxt-'));
      await fs.chmod(this.temporary, 0o700);
    }
    return this.temporary;
  }
  private start<T>(
    operation: string,
    work: () => Promise<ZipWork> | ZipWork,
    done: (value: T) => Promise<void> | void,
    failed?: () => void,
  ) {
    this.state.busy = true;
    this.state.operation = operation;
    this.state.error = '';
    this.state.progress = { phase: '正在准备', processed: 0, total: null };
    this.pending = (async () => {
      try {
        const result = await runToolWorker<T>(this.workerPath, await work(), (progress) => {
          this.state.progress = progress;
        });
        await done(result);
        this.state.progress = { phase: '处理完成', processed: 1, total: 1 };
      } catch (error) {
        failed?.();
        this.state.error = error instanceof Error ? error.message : String(error);
        this.state.progress = null;
      } finally {
        this.state.busy = false;
      }
    })();
  }
  private resetCommits(clearKnown = true) {
    this.filteredCommits = [];
    this.filteredShaSet.clear();
    this.filteredCommitMap.clear();
    if (clearKnown) {
      this.knownCommits.clear();
      this.commitScopeKey = '';
      this.selectedShas = [];
    }
    this.state.commits = [];
    this.state.commitTotal = 0;
    this.state.commitFilteredTotal = 0;
    this.state.commitPage = 1;
    this.state.commitSelectedOnly = false;
    this.state.commitQueried = false;
    this.state.commitKeyword = '';
    this.state.commitOutsideSelected = 0;
  }
  private applyCommitView() {
    const pageSize = this.state.commitPageSize;
    let total: number;
    let page: number;
    let pageItems: GitCommit[];
    if (this.state.commitSelectedOnly) {
      const selectedList = this.selectedShas
        .map((sha) => {
          const inFilter = this.filteredCommitMap.get(sha);
          if (inFilter) return { ...inFilter, inCurrentFilter: true };
          const known = this.knownCommits.get(sha);
          if (known) return { ...known, inCurrentFilter: false };
          return {
            sha,
            timestamp: 0,
            author: '',
            email: '',
            subject: sha.slice(0, 8),
            inCurrentFilter: false,
          };
        })
        .sort((a, b) => b.timestamp - a.timestamp);
      total = selectedList.length;
      const maxPage = Math.max(1, Math.ceil(total / pageSize));
      page = Math.min(Math.max(1, this.state.commitPage), maxPage);
      const start = (page - 1) * pageSize;
      pageItems = selectedList.slice(start, start + pageSize);
    } else {
      total = this.filteredCommits.length;
      const maxPage = Math.max(1, Math.ceil(total / pageSize));
      page = Math.min(Math.max(1, this.state.commitPage), maxPage);
      const start = (page - 1) * pageSize;
      pageItems = this.filteredCommits
        .slice(start, start + pageSize)
        .map((commit) => ({ ...commit, inCurrentFilter: true }));
    }
    this.state.commitPage = page;
    this.state.commitTotal = total;
    this.state.commitFilteredTotal = this.filteredCommits.length;
    this.state.commitOutsideSelected = this.state.commitQueried
      ? this.selectedShas.filter((sha) => !this.filteredShaSet.has(sha)).length
      : 0;
    this.state.commits = pageItems;
  }
  command(input: unknown) {
    if (!input || typeof input !== 'object' || !('type' in input) || typeof input.type !== 'string')
      throw new Error('工具操作无效。');
    const command = input as ZipCommand;
    const isPageSize = (value: unknown): value is GitCommitPageSize =>
      typeof value === 'number' &&
      (GIT_COMMIT_PAGE_SIZES as readonly number[]).includes(value);
    const optionalCommitList = (value: unknown): string[] => {
      if (
        !Array.isArray(value) ||
        value.length > 100000 ||
        value.some((v) => typeof v !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v))
      )
        throw new Error('请选择有效的 Git 提交。');
      return [...new Set(value)];
    };
    if (command.type === 'restore.previewOutput') {
      return previewRestoreOutput(command.parent).then((restoreOutputPreview) => ({
        ...this.snapshot(),
        restoreOutputPreview,
      }));
    }
    if (command.type === 'git.export.previewOutput') {
      if (
        typeof command.source !== 'string' ||
        typeof command.outputDir !== 'string' ||
        command.source.length > 32768 ||
        command.outputDir.length > 32768 ||
        command.source.includes('\0') ||
        command.outputDir.includes('\0')
      )
        throw new Error('请选择有效的本地路径。');
      return previewExportOutput(command.source, command.outputDir).then((exportOutputPreview) => ({
        ...this.snapshot(),
        exportOutputPreview,
      }));
    }
    if (command.type === 'git.commits.view') {
      if (this.busy && this.state.operation !== 'git.preview')
        throw new Error('当前工具仍在处理，请完成后再操作。');
      if (
        command.page !== undefined &&
        (!Number.isInteger(command.page) || command.page < 1)
      )
        throw new Error('提交分页页码无效。');
      if (command.pageSize !== undefined && !isPageSize(command.pageSize))
        throw new Error('提交每页数量无效。');
      if (command.selectedOnly !== undefined && typeof command.selectedOnly !== 'boolean')
        throw new Error('筛选视图参数无效。');
      if (command.selected !== undefined) this.selectedShas = optionalCommitList(command.selected);
      const pageSizeChanged =
        command.pageSize !== undefined && command.pageSize !== this.state.commitPageSize;
      const modeChanged =
        command.selectedOnly !== undefined &&
        command.selectedOnly !== this.state.commitSelectedOnly;
      if (command.pageSize !== undefined) this.state.commitPageSize = command.pageSize;
      if (command.selectedOnly !== undefined) this.state.commitSelectedOnly = command.selectedOnly;
      if (command.page !== undefined) this.state.commitPage = command.page;
      else if (pageSizeChanged || modeChanged) this.state.commitPage = 1;
      this.applyCommitView();
      return this.snapshot();
    }
    if (command.type === 'git.commits.allShas') {
      if (this.busy && this.state.operation !== 'git.preview')
        throw new Error('当前工具仍在处理，请完成后再操作。');
      return {
        ...this.snapshot(),
        commitAllShas: this.filteredCommits.map((commit) => commit.sha),
      };
    }
    if (this.busy) throw new Error('当前工具仍在处理，请完成后再操作。');
    if (command.type !== 'settings') this.state.notice = '';
    const source = (value: unknown) => {
      if (
        typeof value !== 'string' ||
        !value.trim() ||
        value.length > 32768 ||
        value.includes('\0')
      )
        throw new Error('请选择有效的本地路径。');
      return value;
    };
    const commits = (value: unknown): string[] => {
      const normalized = optionalCommitList(value);
      if (!normalized.length) throw new Error('请选择有效的 Git 提交。');
      return normalized.sort();
    };
    switch (command.type) {
      case 'settings':
        this.save(command.value);
        break;
      case 'git.branches': {
        source(command.source);
        this.state.branches = [];
        this.state.branch = '';
        this.resetCommits(true);
        this.state.preview = null;
        this.start<{ branches: ZipState['branches']; branch: string }>(
          command.type,
          () => ({ type: 'branches', source: command.source }),
          (result) => {
            Object.assign(this.state, result);
          },
        );
        break;
      }
      case 'git.commits': {
        const f = command.filter;
        if (
          !f ||
          ['source', 'branch', 'author', 'start', 'end'].some(
            (key) => typeof f[key as keyof typeof f] !== 'string',
          ) ||
          (f.keyword !== undefined && typeof f.keyword !== 'string') ||
          ![0, 24, 48].includes(f.recentHours)
        )
          throw new Error('Git 筛选条件无效。');
        source(f.source);
        const keyword = f.keyword ?? '';
        if (f.author.length > 1000 || keyword.length > 1000 || f.branch.length > 4096)
          throw new Error('Git 筛选条件过长。');
        if (command.pageSize !== undefined && !isPageSize(command.pageSize))
          throw new Error('提交每页数量无效。');
        const requestedSelected =
          command.selected !== undefined ? optionalCommitList(command.selected) : undefined;
        const nextScope = `${f.source}\0${f.branch}`;
        const scopeChanged = nextScope !== this.commitScopeKey;
        this.resetCommits(scopeChanged);
        this.commitScopeKey = nextScope;
        if (requestedSelected !== undefined) this.selectedShas = requestedSelected;
        if (command.pageSize !== undefined) this.state.commitPageSize = command.pageSize;
        const filter: ZipCommand & { type: 'git.commits' } = {
          type: 'git.commits',
          filter: { ...f, keyword },
        };
        this.start<GitCommit[]>(
          command.type,
          () => ({ type: 'commits', filter: filter.filter }),
          (result) => {
            this.filteredCommits = result;
            this.filteredShaSet = new Set(result.map((commit) => commit.sha));
            this.filteredCommitMap = new Map(result.map((commit) => [commit.sha, commit]));
            for (const commit of result) {
              this.knownCommits.set(commit.sha, {
                sha: commit.sha,
                timestamp: commit.timestamp,
                author: commit.author,
                email: commit.email,
                subject: commit.subject,
              });
            }
            this.state.branch = f.branch;
            this.state.commitKeyword = keyword.trim();
            this.state.commitPage = 1;
            this.state.commitSelectedOnly = false;
            this.state.commitQueried = true;
            this.applyCommitView();
          },
        );
        break;
      }
      case 'git.preview': {
        source(command.source);
        const selection = commits(command.commits);
        this.state.preview = null;
        this.start<GitPreview>(
          command.type,
          () => ({ type: 'preview', source: command.source, commits: selection }),
          (result) => {
            this.state.preview = result;
          },
        );
        break;
      }
      case 'git.export': {
        validateZipSettings(command.settings);
        source(command.settings.source);
        const selection = commits(command.commits),
          current = this.state.preview;
        if (
          !current ||
          current.source !== command.settings.source ||
          JSON.stringify(current.commits) !== JSON.stringify(selection) ||
          !current.available.length
        )
          throw new Error('请先预览当前选择，并确认存在可导出文件。');
        this.save(command.settings);
        this.state.output = '';
        this.start<string>(
          command.type,
          () => ({ type: 'export', settings: command.settings, preview: current }),
          (output) => {
            this.state.output = output;
          },
        );
        break;
      }
      case 'pack':
      case 'restore':
      case 'paste.restore': {
        validateZipSettings(command.settings);
        if (
          typeof command.password !== 'string' ||
          !command.password.length ||
          command.password.length > 100000
        )
          throw new Error('密码不能为空或过长。');
        if (command.type !== 'paste.restore') source(command.settings.source);
        else if (!this.snapshot().partsReady || !command.settings.outputDir)
          throw new Error('请收齐有效分片并选择输出目录。');
        let preview: GitPreview | undefined;
        if (command.type === 'pack' && command.commits !== undefined) {
          const selection = commits(command.commits),
            current = this.state.preview;
          if (
            !current ||
            current.source !== command.settings.source ||
            JSON.stringify(current.commits) !== JSON.stringify(selection) ||
            !current.available.length
          )
            throw new Error('请先预览当前选择，并确认存在可打包文件。');
          preview = current;
        }
        this.save(command.settings);
        this.state.output = '';
        this.start<string>(
          command.type,
          async () =>
            command.type === 'paste.restore'
              ? {
                  type: 'paste',
                  parts: this.state.parts.map((part) => ({
                    ...part,
                    path: this.files.get(part.id)!,
                  })),
                  temporary: await this.cache(),
                  outputDir: command.settings.outputDir,
                  password: command.password,
                }
              : {
                  type: command.type,
                  settings: command.settings,
                  password: command.password,
                  ...(preview ? { preview } : {}),
                },
          async (output) => {
            this.state.output = output;
            if (command.type === 'paste.restore') await this.clearParts();
          },
        );
        break;
      }
      case 'paste.capture': {
        if (command.replaceId !== undefined && !this.files.has(command.replaceId))
          throw new Error('待替换的分片不存在。');
        const id = randomUUID();
        let filename = '';
        this.start<Omit<TextPart, 'id'>>(
          command.type,
          async () => {
            filename = path.join(await this.cache(), id);
            return { type: 'capture', target: filename };
          },
          async (part) => {
            const duplicate = this.state.parts.some(
              (existing) =>
                existing.id !== command.replaceId &&
                existing.identity === part.identity &&
                existing.count === part.count &&
                existing.index === part.index,
            );
            if (duplicate) {
              await fs.rm(filename, { force: true });
              this.state.notice = `第 ${part.index} / ${part.count} 片已存在，已自动跳过，保留原分片。`;
              return;
            }
            if (command.replaceId) {
              const old = this.files.get(command.replaceId)!;
              await fs.rm(old, { force: true });
              this.files.delete(command.replaceId);
              this.failedParts.delete(command.replaceId);
              this.state.parts = this.state.parts.filter((p) => p.id !== command.replaceId);
            }
            this.files.set(id, filename);
            this.state.parts.push({ ...part, id });
          },
          () => {
            if (command.replaceId) this.failedParts.add(command.replaceId);
          },
        );
        break;
      }
      case 'paste.remove': {
        const filename = this.files.get(command.id);
        if (!filename) throw new Error('分片不存在。');
        this.state.busy = true;
        this.pending = fs
          .rm(filename, { force: true })
          .then(() => {
            this.files.delete(command.id);
            this.failedParts.delete(command.id);
            this.state.parts = this.state.parts.filter((p) => p.id !== command.id);
            this.state.error = '';
          })
          .catch((error) => {
            this.state.error = String(error);
          })
          .finally(() => {
            this.state.busy = false;
          });
        break;
      }
      case 'paste.clear': {
        this.state.busy = true;
        this.pending = this.clearParts()
          .catch((error) => {
            this.state.error = String(error);
          })
          .finally(() => {
            this.state.busy = false;
          });
        break;
      }
      default:
        throw new Error('工具操作未登记。');
    }
    return this.snapshot();
  }
  private async clearParts() {
    for (const filename of this.files.values()) await fs.rm(filename, { force: true });
    this.files.clear();
    this.failedParts.clear();
    this.state.parts = [];
  }
  async whenIdle() {
    await this.pending;
  }
  async dispose() {
    if (this.busy) throw new Error('工具正在处理，请完成后再关闭。');
    if (this.temporary) await fs.rm(this.temporary, { recursive: true, force: true });
    this.temporary = null;
    this.files.clear();
    this.failedParts.clear();
    this.state.parts = [];
    this.state.notice = '';
    this.state.preview = null;
    this.resetCommits(true);
    this.state.branch = '';
    this.state.branches = [];
  }
}
