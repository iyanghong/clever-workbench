import { afterEach, describe, expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import iconv from 'iconv-lite';
import {
  buildDiffSections,
  buildSplitRows,
  computeInlineSegments,
  diffLines,
  formatUnifiedPatch,
} from '../src/shared/text-diff';
import { compareConfigurations } from '../tools/config-diff/logic';
import {
  computeFileDiffDetail,
  exportDirectoryComparison,
  scanDirectoryComparison,
} from '../tools/dir-diff/main/dir-compare';
import {
  exportGitFileTree,
  listGitBranches,
  scanGitFileTree,
} from '../tools/dir-diff/main/git-tree';
import {
  isIgnoredPath,
  parseCustomIgnoreRules,
  parseGitignoreContent,
} from '../tools/dir-diff/main/ignore';
import { validatePreferences } from '../tools/dir-diff/main/preferences';
import { defaultDirDiffSettings } from '../tools/dir-diff/contract';
import {
  buildCompareTree,
  buildGitFolderTree,
  filterGitEntries,
} from '../tools/dir-diff/tree-utils';
import { runToolWorker, ToolCancelledError } from '../electron/tools/runner';
import { Store } from '../electron/store';
import { Backups } from '../electron/backup';
import { Vault } from '../electron/vault';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = 'cwb-dir-diff-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[], envExtra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...envExtra };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') && key !== 'GIT_TERMINAL_PROMPT' && !(key in envExtra)) {
      delete env[key];
    }
  }
  return execFileSync('git', ['-C', cwd, ...args], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  });
}

describe('共享 Myers diff 引擎与配置对比升级', () => {
  test('随机序列满足完全重构不变量且行号严格递增', () => {
    let seed = 42;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const alphabet = ['alpha', 'beta', 'gamma', 'delta', '中文行', '  spaced  ', ''];

    for (let trial = 0; trial < 80; trial++) {
      const n = Math.floor(rand() * 35);
      const m = Math.floor(rand() * 35);
      const left = Array.from({ length: n }, () => alphabet[Math.floor(rand() * alphabet.length)]);
      const right = Array.from({ length: m }, () => alphabet[Math.floor(rand() * alphabet.length)]);
      const result = diffLines(left, right);

      const rebuiltLeft: string[] = [];
      const rebuiltRight: string[] = [];
      let expectedLeftLine = 1;
      let expectedRightLine = 1;
      for (const row of result.rows) {
        if (row.type === 'same' || row.type === 'removed') {
          expect(row.left).toBe(expectedLeftLine++);
          rebuiltLeft.push(row.text);
        } else {
          expect(row.left).toBeNull();
        }
        if (row.type === 'same' || row.type === 'added') {
          expect(row.right).toBe(expectedRightLine++);
          rebuiltRight.push(row.text);
        } else {
          expect(row.right).toBeNull();
        }
      }
      expect(rebuiltLeft).toEqual(left);
      expect(rebuiltRight).toEqual(right);
      expect(result.same + result.removed).toBe(left.length);
      expect(result.same + result.added).toBe(right.length);
    }
  });

  test('解除 1500 行限制，支持 5000 行大文本快速对比、hunk 折叠、词级高亮与补丁输出', () => {
    const base = Array.from({ length: 5000 }, (_, i) => `line-${i + 1}: value=${i}`);
    const next = [...base];
    next[10] = 'line-11: value=UPDATED';
    next.splice(3500, 0, 'inserted-line-A', 'inserted-line-B');

    const res = compareConfigurations(base.join('\n'), next.join('\n'), 'text');
    expect(res.added).toBe(3);
    expect(res.removed).toBe(1);
    expect(res.same).toBe(4999);

    const sections = buildDiffSections(res.rows, 3, false);
    const hunks = sections.filter((s) => s.kind === 'hunk');
    const collapsed = sections.filter((s) => s.kind === 'collapsed');
    expect(hunks).toHaveLength(2);
    expect(collapsed.length).toBeGreaterThanOrEqual(2);
    expect(hunks[0].hunk.header).toContain('@@ -');

    const inline = computeInlineSegments('line-11: value=10', 'line-11: value=UPDATED');
    expect(inline).not.toBeNull();
    expect(inline!.left.some((s) => s.changed && s.text === '10')).toBe(true);
    expect(inline!.right.some((s) => s.changed && s.text === 'UPDATED')).toBe(true);

    const split = buildSplitRows(hunks[0].hunk.lines);
    expect(split.some((row) => row.left.type === 'removed' && row.right.type === 'added')).toBe(
      true,
    );

    const patch = formatUnifiedPatch('app/config.ini', res.rows, { status: 'modified' });
    expect(patch).toContain('diff --git a/app/config.ini b/app/config.ini');
    expect(patch).toContain('--- a/app/config.ini');
    expect(patch).toContain('+++ b/app/config.ini');
    expect(patch).toContain('-line-11: value=10');
    expect(patch).toContain('+line-11: value=UPDATED');
  });
});

describe('目录忽略规则解析', () => {
  test('支持常见噪声、.gitignore 否定/目录规则与自定义模式', () => {
    const gitRules = parseGitignoreContent('# 注释\n*.log\n!keep.log\ndist/\n/root-only.txt\n', '');
    const customRules = parseCustomIgnoreRules('coverage, tmp/*.bak');

    expect(
      isIgnoredPath('node_modules', 'node_modules', true, {
        ignoreCommonNoise: true,
        gitignoreRules: [],
        customRules: [],
      }),
    ).toBe(true);
    expect(
      isIgnoredPath('node_modules', 'node_modules', true, {
        ignoreCommonNoise: false,
        gitignoreRules: [],
        customRules: [],
      }),
    ).toBe(false);

    expect(
      isIgnoredPath('logs/app.log', 'app.log', false, {
        ignoreCommonNoise: true,
        gitignoreRules: gitRules,
        customRules,
      }),
    ).toBe(true);
    expect(
      isIgnoredPath('logs/keep.log', 'keep.log', false, {
        ignoreCommonNoise: true,
        gitignoreRules: gitRules,
        customRules,
      }),
    ).toBe(false);
    expect(
      isIgnoredPath('dist', 'dist', true, {
        ignoreCommonNoise: true,
        gitignoreRules: gitRules,
        customRules,
      }),
    ).toBe(true);
    expect(
      isIgnoredPath('dist', 'dist', false, {
        ignoreCommonNoise: true,
        gitignoreRules: gitRules,
        customRules,
      }),
    ).toBe(false);
    expect(
      isIgnoredPath('sub/root-only.txt', 'root-only.txt', false, {
        ignoreCommonNoise: true,
        gitignoreRules: gitRules,
        customRules,
      }),
    ).toBe(false);
    expect(
      isIgnoredPath('tmp/a.bak', 'a.bak', false, {
        ignoreCommonNoise: true,
        gitignoreRules: [],
        customRules,
      }),
    ).toBe(true);
  });
});

describe('目录对比：扫描、编码、忽略、大文件边界与导出', () => {
  test('分类新增/修改/删除/一致，忽略空目录与噪声，跳过符号链接，不修改源目录', async () => {
    const root = await makeTempDir();
    const left = path.join(root, 'left');
    const right = path.join(root, 'right');
    await fs.mkdir(path.join(left, 'src'), { recursive: true });
    await fs.mkdir(path.join(left, 'empty-only-left'), { recursive: true });
    await fs.mkdir(path.join(left, 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(right, 'src'), { recursive: true });
    await fs.mkdir(path.join(right, 'docs'), { recursive: true });

    await fs.writeFile(path.join(left, 'same.txt'), 'hello\nworld\n', 'utf8');
    await fs.writeFile(path.join(right, 'same.txt'), 'hello\nworld\n', 'utf8');

    await fs.writeFile(path.join(left, 'src', 'app.ts'), 'const v = 1;\nconsole.log(v);\n', 'utf8');
    await fs.writeFile(path.join(right, 'src', 'app.ts'), 'const v = 2;\nconsole.log(v);\n', 'utf8');

    await fs.writeFile(path.join(left, 'removed.txt'), 'bye\n', 'utf8');
    await fs.writeFile(path.join(right, 'docs', 'added.md'), '# hello\n', 'utf8');
    await fs.writeFile(path.join(left, 'node_modules', 'pkg', 'index.js'), 'noise', 'utf8');

    // Binary file
    await fs.writeFile(path.join(left, 'logo.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await fs.writeFile(path.join(right, 'logo.bin'), Buffer.from([0x00, 0x01, 0x99, 0x03]));

    // GB18030 Chinese file
    await fs.writeFile(path.join(left, 'legacy.txt'), iconv.encode('旧配置=甲\n相同行\n', 'gb18030'));
    await fs.writeFile(
      path.join(right, 'legacy.txt'),
      iconv.encode('新配置=乙\n相同行\n', 'gb18030'),
    );

    // Symlink
    await fs.symlink(path.join(left, 'same.txt'), path.join(left, 'link.txt'));

    const summary = await scanDirectoryComparison(left, right, {
      ignoreCommonNoise: true,
      useGitignore: false,
      customIgnore: '',
      ignoreEol: false,
      ignoreWhitespace: false,
    });

    const byPath = new Map(summary.entries.map((e) => [e.relativePath, e]));
    expect(byPath.get('same.txt')?.status).toBe('same');
    expect(byPath.get('src/app.ts')?.status).toBe('modified');
    expect(byPath.get('removed.txt')?.status).toBe('removed');
    expect(byPath.get('docs/added.md')?.status).toBe('added');
    expect(byPath.get('logo.bin')).toMatchObject({ status: 'modified', binary: true });
    expect(byPath.get('link.txt')).toMatchObject({ status: 'skipped', skipReason: '跳过符号链接' });
    // Empty dir and node_modules excluded
    expect(byPath.has('empty-only-left')).toBe(false);
    expect(byPath.has('node_modules/pkg/index.js')).toBe(false);

    const tree = buildCompareTree(summary.entries);
    expect(tree.length).toBeGreaterThan(0);

    // On-demand text diff + GB18030 auto-detection
    const gbkDiff = await computeFileDiffDetail(left, right, 'legacy.txt', {
      ignoreEol: false,
      ignoreWhitespace: false,
    });
    expect(gbkDiff.leftEncoding).toBe('GB18030');
    expect(gbkDiff.rightEncoding).toBe('GB18030');
    expect(gbkDiff.rows.some((r) => r.type === 'removed' && r.text === '旧配置=甲')).toBe(true);
    expect(gbkDiff.rows.some((r) => r.type === 'added' && r.text === '新配置=乙')).toBe(true);

    // Binary file detail
    const binDiff = await computeFileDiffDetail(left, right, 'logo.bin', {
      ignoreEol: false,
      ignoreWhitespace: false,
    });
    expect(binDiff.binary).toBe(true);
    expect(binDiff.leftHash).toBeTruthy();
    expect(binDiff.rightHash).toBeTruthy();
    expect(binDiff.unifiedPatch).toContain('Binary files a/logo.bin and b/logo.bin differ');

    // Exports & protected root guard
    const protectedDir = path.join(root, 'protected-data');
    await fs.mkdir(protectedDir, { recursive: true });
    await expect(
      exportDirectoryComparison({
        summary,
        format: 'diff',
        targetPath: path.join(protectedDir, 'bad.diff'),
        protectedRoots: [protectedDir],
      }),
    ).rejects.toThrow(/资料目录/);

    const outDir = path.join(root, 'exports');
    await fs.mkdir(outDir, { recursive: true });
    const diffOut = path.join(outDir, 'changes.diff');
    const mdOut = path.join(outDir, 'changes.md');
    const csvOut = path.join(outDir, 'changes.csv');

    await exportDirectoryComparison({
      summary,
      format: 'diff',
      targetPath: diffOut,
      protectedRoots: [protectedDir],
    });
    await exportDirectoryComparison({
      summary,
      format: 'markdown',
      targetPath: mdOut,
      protectedRoots: [protectedDir],
    });
    await exportDirectoryComparison({
      summary,
      format: 'csv',
      targetPath: csvOut,
      protectedRoots: [protectedDir],
    });

    const patchText = await fs.readFile(diffOut, 'utf8');
    expect(patchText).toContain('diff --git a/src/app.ts b/src/app.ts');
    expect(patchText).toContain('--- /dev/null\n+++ b/docs/added.md');
    expect(patchText).toContain('--- a/removed.txt\n+++ /dev/null');
    expect(patchText).toContain('Binary files a/logo.bin and b/logo.bin differ');

    expect(await fs.readFile(mdOut, 'utf8')).toContain('| `src/app.ts` | 修改 |');
    expect(await fs.readFile(csvOut, 'utf8')).toContain('src/app.ts,修改,文本');
  });

  test('扫描阶段生效忽略换行符/空白、.gitignore、大文件保护与文件数上限', async () => {
    const root = await makeTempDir();
    const left = path.join(root, 'left');
    const right = path.join(root, 'right');
    await fs.mkdir(left, { recursive: true });
    await fs.mkdir(right, { recursive: true });

    await fs.writeFile(path.join(left, '.gitignore'), '*.ignored\n', 'utf8');
    await fs.writeFile(path.join(right, '.gitignore'), '*.ignored\n', 'utf8');
    await fs.writeFile(path.join(left, 'skip.ignored'), '1', 'utf8');
    await fs.writeFile(path.join(right, 'skip.ignored'), '2', 'utf8');

    await fs.writeFile(path.join(left, 'eol.txt'), 'a\r\nb\r\n', 'utf8');
    await fs.writeFile(path.join(right, 'eol.txt'), 'a\nb\n', 'utf8');

    await fs.writeFile(path.join(left, 'ws.txt'), '  hello   world \n', 'utf8');
    await fs.writeFile(path.join(right, 'ws.txt'), 'hello world\n', 'utf8');

    // Without ignoreEol/ignoreWhitespace -> both modified
    const strict = await scanDirectoryComparison(left, right, {
      ignoreCommonNoise: true,
      useGitignore: true,
      customIgnore: '',
      ignoreEol: false,
      ignoreWhitespace: false,
    });
    expect(strict.entries.some((e) => e.relativePath === 'skip.ignored')).toBe(false);
    expect(strict.entries.find((e) => e.relativePath === 'eol.txt')?.status).toBe('modified');
    expect(strict.entries.find((e) => e.relativePath === 'ws.txt')?.status).toBe('modified');

    // With ignoreEol + ignoreWhitespace -> both classified as same (normalizedEqual) during scan
    const relaxed = await scanDirectoryComparison(left, right, {
      ignoreCommonNoise: true,
      useGitignore: true,
      customIgnore: '',
      ignoreEol: true,
      ignoreWhitespace: true,
    });
    expect(relaxed.entries.find((e) => e.relativePath === 'eol.txt')).toMatchObject({
      status: 'same',
      normalizedEqual: true,
    });
    expect(relaxed.entries.find((e) => e.relativePath === 'ws.txt')).toMatchObject({
      status: 'same',
      normalizedEqual: true,
    });

    // Large text > 2 MB threshold
    const bigLine = 'x'.repeat(1024) + '\n';
    await fs.writeFile(path.join(left, 'big.txt'), bigLine.repeat(2200), 'utf8');
    await fs.writeFile(path.join(right, 'big.txt'), bigLine.repeat(2201), 'utf8');
    const guarded = await computeFileDiffDetail(left, right, 'big.txt', {
      ignoreEol: false,
      ignoreWhitespace: false,
    });
    expect(guarded.tooLarge).toBe(true);
    expect(guarded.rows).toHaveLength(0);

    const forced = await computeFileDiffDetail(left, right, 'big.txt', {
      ignoreEol: false,
      ignoreWhitespace: false,
      forceLarge: true,
    });
    expect(forced.tooLarge).toBe(false);
    expect(forced.added).toBe(1);

    // File limit cap
    const capped = await scanDirectoryComparison(
      left,
      right,
      {
        ignoreCommonNoise: true,
        useGitignore: false,
        customIgnore: '',
        ignoreEol: false,
        ignoreWhitespace: false,
      },
      () => {},
      2,
    );
    expect(capped.limitReached).toBe(true);
    expect(capped.limitMessage).toContain('上限');
  });
});

describe('Git 文件提交日期树：Committer Date、文件夹汇总、工作区状态、分支、子目录与浅克隆', () => {
  test('准确读取 Committer Date、工作区修改/删除/未跟踪、文件夹汇总排除未跟踪、子目录与切分支快照', async () => {
    const root = await makeTempDir('cwb-git-tree-');
    const repo = path.join(root, 'repo');
    await fs.mkdir(path.join(repo, 'src', 'api'), { recursive: true });
    await fs.mkdir(path.join(repo, 'docs'), { recursive: true });

    runGit(repo, ['init', '-b', 'main']);
    runGit(repo, ['config', 'user.name', 'Test User']);
    runGit(repo, ['config', 'user.email', 'test@example.com']);

    await fs.writeFile(path.join(repo, '.gitignore'), '*.ignored\n', 'utf8');
    await fs.writeFile(path.join(repo, 'docs', 'guide.md'), '# v1\n', 'utf8');
    await fs.writeFile(path.join(repo, 'src', 'api', 'user.ts'), 'export const u = 1;\n', 'utf8');
    runGit(repo, ['add', '.']);
    // Deliberately make Author Date != Committer Date to assert Committer Date is used
    runGit(repo, ['commit', '-m', '初始化项目'], {
      GIT_AUTHOR_DATE: '2024-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2024-02-01T10:00:00Z',
    });

    // Second commit touches only src/api/user.ts
    await fs.writeFile(path.join(repo, 'src', 'api', 'user.ts'), 'export const u = 2;\n', 'utf8');
    runGit(repo, ['add', 'src/api/user.ts']);
    runGit(repo, ['commit', '-m', '更新用户接口'], {
      GIT_AUTHOR_DATE: '2024-03-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2024-05-15T08:30:00Z',
    });

    // Feature branch adds a branch-only file
    runGit(repo, ['checkout', '-b', 'feature/extra']);
    await fs.writeFile(path.join(repo, 'src', 'feature.ts'), 'export const f = true;\n', 'utf8');
    runGit(repo, ['add', 'src/feature.ts']);
    runGit(repo, ['commit', '-m', '新增特性文件'], {
      GIT_AUTHOR_DATE: '2024-06-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2024-06-20T12:00:00Z',
    });
    runGit(repo, ['checkout', 'main']);

    // Working tree dirty states on main:
    // 1. modified tracked file
    await fs.writeFile(path.join(repo, 'src', 'api', 'user.ts'), 'export const u = 3;\n', 'utf8');
    // 2. deleted tracked file
    await fs.rm(path.join(repo, 'docs', 'guide.md'));
    // 3. untracked non-ignored file
    await fs.writeFile(path.join(repo, 'docs', 'draft.txt'), 'untracked', 'utf8');
    // 4. gitignored file (must NOT appear!)
    await fs.writeFile(path.join(repo, 'secret.ignored'), 'should-not-show', 'utf8');

    const { branches } = await listGitBranches(repo);
    expect(branches.some((b) => b.ref === 'refs/heads/main' && b.isCurrent)).toBe(true);
    expect(branches.some((b) => b.ref === 'refs/heads/feature/extra')).toBe(true);

    const { snapshot } = await scanGitFileTree(repo);
    expect(snapshot.isWorkingTreeBranch).toBe(true);
    expect(snapshot.isShallow).toBe(false);

    const t1 = Math.floor(Date.parse('2024-02-01T10:00:00Z') / 1000);
    const t2 = Math.floor(Date.parse('2024-05-15T08:30:00Z') / 1000);
    const t3 = Math.floor(Date.parse('2024-06-20T12:00:00Z') / 1000);

    const byPath = new Map(snapshot.entries.map((e) => [e.relativePath, e]));
    expect(byPath.has('secret.ignored')).toBe(false);
    expect(byPath.get('src/api/user.ts')).toMatchObject({
      tracked: true,
      workingStatus: 'modified',
      commitTimestamp: t2,
      subject: '更新用户接口',
    });
    expect(byPath.get('docs/guide.md')).toMatchObject({
      tracked: true,
      workingStatus: 'deleted',
      commitTimestamp: t1,
    });
    expect(byPath.get('docs/draft.txt')).toMatchObject({
      tracked: false,
      workingStatus: 'untracked',
      commitTimestamp: null,
    });

    // Folder rollup: docs folder latest commit date must be t1 (untracked draft.txt must NOT override!)
    const tree = buildGitFolderTree(snapshot.entries, 'date-desc');
    const srcNode = tree.find((n) => n.name === 'src');
    const docsNode = tree.find((n) => n.name === 'docs');
    expect(srcNode?.latestCommitTimestamp).toBe(t2);
    expect(docsNode?.latestCommitTimestamp).toBe(t1);
    expect(docsNode?.untrackedCount).toBe(1);
    // Date-desc places src (May) before docs (Feb)
    expect(tree.indexOf(srcNode!)).toBeLessThan(tree.indexOf(docsNode!));

    // Date range filter
    const mayOnly = filterGitEntries(snapshot.entries, {
      search: '',
      hideUntracked: false,
      startDate: '2024-05-01',
      endDate: '2024-05-31',
      sortBy: 'name-asc',
    });
    expect(mayOnly.map((e) => e.relativePath)).toEqual(['src/api/user.ts']);

    // Subdirectory scan
    const { snapshot: subSnap } = await scanGitFileTree(path.join(repo, 'src'));
    expect(subSnap.scope).toBe('src');
    expect(subSnap.entries.map((e) => e.relativePath)).toEqual(['api/user.ts']);

    // Non-current branch snapshot (no dirty/untracked files)
    const { snapshot: featSnap } = await scanGitFileTree(repo, 'refs/heads/feature/extra');
    expect(featSnap.isWorkingTreeBranch).toBe(false);
    expect(featSnap.entries.every((e) => e.tracked && e.workingStatus === 'clean')).toBe(true);
    expect(featSnap.entries.find((e) => e.relativePath === 'src/feature.ts')?.commitTimestamp).toBe(
      t3,
    );

    // Shallow clone detection
    const shallowDir = path.join(root, 'shallow');
    execFileSync('git', ['clone', '--depth=1', `file://${repo}`, shallowDir], {
      windowsHide: true,
    });
    const { snapshot: shallowSnap } = await scanGitFileTree(shallowDir);
    expect(shallowSnap.isShallow).toBe(true);

    // Export CSV & Markdown
    const csvOut = path.join(root, 'git-dates.csv');
    const mdOut = path.join(root, 'git-dates.md');
    await exportGitFileTree({
      snapshot,
      format: 'csv',
      targetPath: csvOut,
      protectedRoots: [],
    });
    await exportGitFileTree({
      snapshot,
      format: 'markdown',
      targetPath: mdOut,
      protectedRoots: [],
    });
    expect(await fs.readFile(csvOut, 'utf8')).toContain('src/api/user.ts');
    expect(await fs.readFile(mdOut, 'utf8')).toContain('| `src/api/user.ts` |');

    // Friendly error for non-git dir and unborn repo
    const plain = await makeTempDir('cwb-non-git-');
    await expect(scanGitFileTree(plain)).rejects.toThrow(/不在 Git 仓库内/);

    const emptyGit = await makeTempDir('cwb-unborn-git-');
    runGit(emptyGit, ['init']);
    await expect(scanGitFileTree(emptyGit)).rejects.toThrow(/尚无任何提交记录/);
  });
});

describe('Worker 取消、偏好校验与完整备份兼容', () => {
  test('runToolWorker 收到 AbortSignal 时中止进程并清理登记的临时文件', async () => {
    const dir = await makeTempDir('cwb-worker-cancel-');
    const ownedFile = path.join(dir, 'temp-output.tmp');
    await fs.writeFile(ownedFile, 'partial', 'utf8');
    const workerScript = path.join(dir, 'slow-worker.cjs');
    await fs.writeFile(
      workerScript,
      `
      const { parentPort, workerData } = require('node:worker_threads');
      parentPort.postMessage({ type: 'owned', filename: workerData.owned });
      parentPort.postMessage({ type: 'progress', progress: { phase: '运行中', processed: 1, total: 10 } });
      setTimeout(() => parentPort.postMessage({ type: 'result', result: 'done' }), 10000);
      `,
      'utf8',
    );

    const ac = new AbortController();
    const promise = runToolWorker<string>(
      workerScript,
      { owned: ownedFile },
      () => {
        ac.abort();
      },
      ac.signal,
    );

    await expect(promise).rejects.toBeInstanceOf(ToolCancelledError);
    await expect(fs.stat(ownedFile)).rejects.toThrow();
  });

  test('dirDiffSettings 偏好校验严格且支持完整加密备份与恢复', async () => {
    expect(() => validatePreferences('dirDiffSettings', defaultDirDiffSettings)).not.toThrow();
    expect(() =>
      validatePreferences('dirDiffSettings', { ...defaultDirDiffSettings, viewMode: 'invalid' }),
    ).toThrow(/视图模式/);
    expect(() =>
      validatePreferences('dirDiffSettings', { ...defaultDirDiffSettings, extra: 1 }),
    ).toThrow(/无效字段/);

    const dir = await makeTempDir('cwb-dir-diff-backup-');
    const store = new Store(path.join(dir, 'data'));
    const vault = new Vault(store);
    const backups = new Backups(store);
    await vault.initialize('BackupPass123!');

    const saved = {
      ...defaultDirDiffSettings,
      leftDir: '/tmp/example-left',
      rightDir: '/tmp/example-right',
      gitDir: '/tmp/example-repo',
      ignoreEol: true,
      viewMode: 'split' as const,
      gitSortBy: 'date-desc' as const,
    };
    store.set('dirDiffSettings', saved);
    const archivePath = path.join(dir, 'workbench.cwb');
    vault.lock();
    await backups.create(archivePath);

    const restoredDir = await makeTempDir('cwb-dir-diff-restore-');
    const restoredStore = new Store(path.join(restoredDir, 'data'));
    const restoredBackups = new Backups(restoredStore);
    const info = await restoredBackups.inspect(archivePath, 'BackupPass123!');
    await restoredBackups.restore(info.token);

    expect(restoredStore.get('dirDiffSettings', null)).toEqual(saved);
    restoredStore.close();
    store.close();
  });
});
