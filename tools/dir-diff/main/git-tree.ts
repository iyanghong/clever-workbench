import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { ToolProgress } from '../../../src/tool-types';
import type {
  GitBranchOption,
  GitTreeCounts,
  GitTreeEntry,
  GitTreeSnapshot,
} from '../contract';
import { formatGitTreeCsv, formatGitTreeMarkdown } from '../tree-utils';
import { validateExportTarget, validateOrdinaryDirectory } from './validation';

const execute = promisify(execFile);

export type ReportProgress = (progress: ToolProgress) => void;
export type RegisterOwned = (filename: string) => void;

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const name of Object.keys(env)) {
    if (name.startsWith('GIT_') && name !== 'GIT_TERMINAL_PROMPT') delete env[name];
  }
  return env;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await execute(
      'git',
      ['--no-pager', '--literal-pathspecs', '-C', cwd, ...args],
      {
        env: cleanGitEnv(),
        timeout: 60_000,
        maxBuffer: 128 * 1024 * 1024,
        windowsHide: true,
        encoding: 'utf8',
      },
    );
    return stdout;
  } catch (error) {
    const cause = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (cause.code === 'ENOENT')
      throw new Error('未找到本机 Git，请先安装 Git 并确保可在命令行调用。');
    if (cause.killed) throw new Error('Git 查询超时，请缩小目录范围后重试。');
    const detail = cause.stderr?.trim() || cause.message;
    if (/not a git repository/i.test(detail))
      throw new Error('所选目录不在 Git 仓库内，请选择有效的 Git 工作目录。');
    if (/Needed a single revision|unknown revision|bad revision/i.test(detail))
      throw new Error('所选 Git 仓库尚无任何提交记录，或指定分支不存在。');
    throw new Error(`Git 查询失败：${detail}`);
  }
}

async function resolveGitRepository(sourceInput: string) {
  const sourceDir = await validateOrdinaryDirectory(sourceInput, 'Git 目录');
  const rootRaw = (await git(sourceDir, 'rev-parse', '--show-toplevel')).trimEnd();
  const repoRoot = await validateOrdinaryDirectory(rootRaw, 'Git 仓库根目录');
  await git(repoRoot, 'rev-parse', '--verify', 'HEAD^{commit}');
  const scope = path.relative(repoRoot, sourceDir).split(path.sep).join('/') || '.';
  if (scope.startsWith('../') || path.isAbsolute(scope))
    throw new Error('所选目录不在 Git 工作树内。');
  const isShallow =
    (await git(repoRoot, 'rev-parse', '--is-shallow-repository').catch(() => 'false')).trim() ===
    'true';
  return { repoRoot, sourceDir, scope, isShallow };
}

export async function listGitBranches(sourceInput: string): Promise<{
  branches: GitBranchOption[];
  currentRef: string;
  defaultBranch: string;
  isShallow: boolean;
}> {
  const { repoRoot, isShallow } = await resolveGitRepository(sourceInput);
  const currentRef = (await git(repoRoot, 'rev-parse', '--symbolic-full-name', 'HEAD')).trim();
  const rows = await git(
    repoRoot,
    'for-each-ref',
    '--format=%(refname)\t%(symref)',
    'refs/heads',
    'refs/remotes',
  );
  const branches: GitBranchOption[] = rows
    .trimEnd()
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const [ref, symbolic] = line.replace(/\r$/, '').split('\t');
      if (symbolic || !ref) return [];
      const local = ref.startsWith('refs/heads/');
      const shortName = ref.replace(/^refs\/(heads|remotes)\//, '');
      const isCurrent = ref === currentRef;
      return [
        {
          ref,
          label: `${local ? '本地' : '远程'}：${shortName}${isCurrent ? '（当前）' : ''}`,
          isCurrent,
        },
      ];
    });

  if (currentRef === 'HEAD') {
    branches.unshift({ ref: 'HEAD', label: '当前检出：HEAD（分离头指针）', isCurrent: true });
  }
  const defaultBranch = branches.some((b) => b.ref === currentRef)
    ? currentRef
    : branches[0]?.ref || 'HEAD';
  return { branches, currentRef, defaultBranch, isShallow };
}

type CommitMeta = {
  fullSha: string;
  shortSha: string;
  timestamp: number;
  author: string;
  subject: string;
};

function stripScopePrefix(repoPath: string, scope: string): string | null {
  if (repoPath.startsWith('/') || repoPath.includes('\\') || repoPath.split('/').includes('..'))
    return null;
  if (scope === '.') return repoPath;
  const prefix = `${scope}/`;
  if (!repoPath.startsWith(prefix)) return null;
  return repoPath.slice(prefix.length);
}

async function resolveLastCommitsStreaming(
  repoRoot: string,
  ref: string,
  scope: string,
  remaining: Set<string>,
  resolved: Map<string, CommitMeta>,
  totalTracked: number,
  report: ReportProgress,
): Promise<void> {
  if (remaining.size === 0) return;

  await new Promise<void>((resolve, reject) => {
    const args = [
      '--no-pager',
      '--literal-pathspecs',
      '-C',
      repoRoot,
      'log',
      '-c',
      '-z',
      '--no-color',
      '--no-decorate',
      '--no-renames',
      '--name-only',
      '--format=%x1e%H%x1f%h%x1f%ct%x1f%an%x1f%s',
      ref,
      '--',
      scope,
    ];
    const child = spawn('git', args, {
      env: cleanGitEnv(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let carry = '';
    let stderr = '';
    let currentCommit: CommitMeta | null = null;
    let expectLeadingNewline = false;
    let finishedEarly = false;
    let settled = false;
    let lastReport = 0;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve();
    };

    const reportNow = (filename?: string, force = false) => {
      const now = Date.now();
      if (force || now - lastReport >= 120) {
        lastReport = now;
        report({
          phase: '正在读取 Git 提交历史',
          processed: totalTracked - remaining.size,
          total: totalTracked,
          filename,
        });
      }
    };

    const processToken = (rawToken: string) => {
      if (!rawToken) return;
      let token = rawToken;
      if (expectLeadingNewline) {
        expectLeadingNewline = false;
        if (token.startsWith('\n')) token = token.slice(1);
        if (!token) return;
      }
      if (token.startsWith('\x1e')) {
        const parts = token.slice(1).split('\x1f');
        if (parts.length >= 5) {
          currentCommit = {
            fullSha: parts[0],
            shortSha: parts[1],
            timestamp: Number(parts[2]),
            author: parts[3],
            subject: parts.slice(4).join('\x1f'),
          };
          expectLeadingNewline = true;
        }
        return;
      }
      if (currentCommit && remaining.has(token)) {
        resolved.set(token, currentCommit);
        remaining.delete(token);
        reportNow(token);
        if (remaining.size === 0) {
          finishedEarly = true;
          reportNow(token, true);
          child.kill();
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (finishedEarly) return;
      carry += chunk;
      let nulIndex = carry.indexOf('\0');
      while (nulIndex !== -1 && !finishedEarly) {
        const token = carry.slice(0, nulIndex);
        carry = carry.slice(nulIndex + 1);
        processToken(token);
        nulIndex = carry.indexOf('\0');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 16384) stderr += chunk;
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        finish(new Error('未找到本机 Git，请先安装 Git 并确保可在命令行调用。'));
      } else {
        finish(new Error(`Git 查询失败：${error.message}`));
      }
    });

    child.once('close', (code) => {
      if (!finishedEarly && carry) processToken(carry);
      if (finishedEarly || code === 0) {
        finish();
      } else {
        finish(new Error(`Git 提交历史读取失败：${stderr.trim() || `退出码 ${code}`}`));
      }
    });
  });
}

async function resolveFallbackCommits(
  repoRoot: string,
  ref: string,
  remaining: Set<string>,
  resolved: Map<string, CommitMeta>,
) {
  for (const repoPath of [...remaining]) {
    const raw = await git(
      repoRoot,
      'log',
      '-n',
      '1',
      '--no-color',
      '--no-decorate',
      '--format=%H%x1f%h%x1f%ct%x1f%an%x1f%s',
      ref,
      '--',
      repoPath,
    ).catch(() => '');
    const line = raw.trimEnd();
    if (!line) continue;
    const parts = line.split('\x1f');
    if (parts.length >= 5) {
      resolved.set(repoPath, {
        fullSha: parts[0],
        shortSha: parts[1],
        timestamp: Number(parts[2]),
        author: parts[3],
        subject: parts.slice(4).join('\x1f'),
      });
      remaining.delete(repoPath);
    }
  }
}

export async function scanGitFileTree(
  sourceInput: string,
  requestedBranch?: string,
  report: ReportProgress = () => {},
): Promise<{ snapshot: GitTreeSnapshot; branches: GitBranchOption[] }> {
  const { repoRoot, sourceDir, scope, isShallow } = await resolveGitRepository(sourceInput);
  report({ phase: '正在读取 Git 分支信息', processed: 0, total: null });
  const { branches, currentRef, defaultBranch } = await listGitBranches(sourceDir);

  let branch = requestedBranch?.trim() || defaultBranch;
  if (branch !== 'HEAD' && !branches.some((item) => item.ref === branch)) {
    throw new Error('所选分支已不存在，请刷新分支列表后重试。');
  }
  const isWorkingTreeBranch = branch === 'HEAD' || branch === currentRef;

  report({ phase: '正在列出 Git 文件树', processed: 0, total: null });
  const lsTreeRaw = await git(repoRoot, 'ls-tree', '-r', '-z', branch, '--', scope);
  const trackedInfo = new Map<string, { relativePath: string; isSubmodule: boolean }>();
  for (const record of lsTreeRaw.split('\0')) {
    if (!record) continue;
    const tabIndex = record.indexOf('\t');
    if (tabIndex === -1) continue;
    const header = record.slice(0, tabIndex);
    const repoPath = record.slice(tabIndex + 1);
    const rel = stripScopePrefix(repoPath, scope);
    if (!rel) continue;
    const mode = header.split(' ')[0];
    trackedInfo.set(repoPath, { relativePath: rel, isSubmodule: mode === '160000' });
  }

  const remaining = new Set<string>(trackedInfo.keys());
  const resolved = new Map<string, CommitMeta>();
  const totalTracked = remaining.size;

  await resolveLastCommitsStreaming(
    repoRoot,
    branch,
    scope,
    remaining,
    resolved,
    totalTracked,
    report,
  );
  if (remaining.size > 0) {
    await resolveFallbackCommits(repoRoot, branch, remaining, resolved);
  }

  const entryMap = new Map<string, GitTreeEntry>();
  for (const [repoPath, info] of trackedInfo.entries()) {
    const meta = resolved.get(repoPath);
    entryMap.set(info.relativePath, {
      relativePath: info.relativePath,
      tracked: true,
      workingStatus: 'clean',
      commitTimestamp: meta ? meta.timestamp : null,
      commitSha: meta ? meta.shortSha : '',
      commitFullSha: meta ? meta.fullSha : '',
      author: meta ? meta.author : '',
      subject: meta ? meta.subject : '',
      mtimeMs: null,
      ...(info.isSubmodule ? { isSubmodule: true } : {}),
    });
  }

  if (isWorkingTreeBranch) {
    report({
      phase: '正在检查工作区未提交状态',
      processed: totalTracked,
      total: totalTracked,
    });
    const statusRaw = await git(
      repoRoot,
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
      '--ignored=no',
      '--',
      scope,
    );
    const tokens = statusRaw.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.length < 4) continue;
      const x = token[0];
      const y = token[1];
      const repoPath = token.slice(3);
      // In porcelain v1 -z, R/C records are followed by an extra NUL-terminated original path
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        i++;
      }
      const rel = stripScopePrefix(repoPath, scope);
      if (!rel) continue;

      const absPath = path.join(sourceDir, ...rel.split('/'));
      const stat = await fs.lstat(absPath).catch(() => null);
      const mtimeMs = stat ? Math.round(stat.mtimeMs) : null;
      const existing = entryMap.get(rel);

      if (x === '?' && y === '?') {
        if (!existing) {
          entryMap.set(rel, {
            relativePath: rel,
            tracked: false,
            workingStatus: 'untracked',
            commitTimestamp: null,
            commitSha: '',
            commitFullSha: '',
            author: '',
            subject: '',
            mtimeMs,
          });
        }
        continue;
      }

      if (x === 'D' || y === 'D') {
        if (existing) {
          existing.workingStatus = 'deleted';
          existing.mtimeMs = null;
        }
        continue;
      }

      if (existing) {
        existing.workingStatus = 'modified';
        existing.mtimeMs = mtimeMs;
      } else {
        // Newly staged file not yet committed in HEAD
        entryMap.set(rel, {
          relativePath: rel,
          tracked: false,
          workingStatus: 'untracked',
          commitTimestamp: null,
          commitSha: '',
          commitFullSha: '',
          author: '',
          subject: '',
          mtimeMs,
        });
      }
    }
  }

  const entries = [...entryMap.values()].sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath),
  );
  const counts: GitTreeCounts = {
    total: entries.length,
    tracked: 0,
    modified: 0,
    deleted: 0,
    untracked: 0,
  };
  for (const entry of entries) {
    if (entry.tracked) counts.tracked++;
    if (entry.workingStatus === 'modified') counts.modified++;
    else if (entry.workingStatus === 'deleted') counts.deleted++;
    else if (entry.workingStatus === 'untracked') counts.untracked++;
  }

  return {
    snapshot: {
      sourceDir,
      repoRoot,
      scope,
      branch,
      currentRef,
      isWorkingTreeBranch,
      isShallow,
      scannedAt: Date.now(),
      entries,
      counts,
    },
    branches,
  };
}

export async function exportGitFileTree(params: {
  snapshot: GitTreeSnapshot;
  format: 'csv' | 'markdown';
  targetPath: string;
  protectedRoots: readonly string[];
  relativePaths?: readonly string[];
  report?: ReportProgress;
  own?: RegisterOwned;
}): Promise<{ targetPath: string; exportedCount: number }> {
  const report = params.report ?? (() => {});
  const own = params.own ?? (() => {});
  const safeTarget = await validateExportTarget(params.targetPath, params.protectedRoots);
  const selectedSet = params.relativePaths?.length ? new Set(params.relativePaths) : null;
  const entries = selectedSet
    ? params.snapshot.entries.filter((entry) => selectedSet.has(entry.relativePath))
    : params.snapshot.entries;

  report({
    phase: params.format === 'csv' ? '正在导出 CSV 清单' : '正在导出 Markdown 清单',
    processed: entries.length,
    total: entries.length,
  });

  const content =
    params.format === 'csv'
      ? formatGitTreeCsv(entries)
      : formatGitTreeMarkdown(params.snapshot.sourceDir, params.snapshot.branch, entries);

  const tempPath = path.join(path.dirname(safeTarget), `.cwb-export-${randomUUID()}.tmp`);
  own(tempPath);
  try {
    await fs.writeFile(tempPath, content, 'utf8');
    await fs.rename(tempPath, safeTarget);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }

  return { targetPath: safeTarget, exportedCount: entries.length };
}
