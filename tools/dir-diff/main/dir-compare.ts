import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import iconv from 'iconv-lite';
import {
  diffLines,
  formatUnifiedPatch,
  type DiffRow,
} from '../../../src/shared/text-diff';
import type { ToolProgress } from '../../../src/tool-types';
import type {
  DirCompareCounts,
  DirCompareEntry,
  DirCompareOptions,
  DirCompareSummary,
  FileDiffDetail,
} from '../contract';
import {
  formatCompareListCsv,
  formatCompareListMarkdown,
} from '../tree-utils';
import {
  isIgnoredPath,
  parseCustomIgnoreRules,
  parseGitignoreContent,
  type IgnoreRule,
} from './ignore';
import {
  assertSafeRelativePath,
  validateExportTarget,
  validateOrdinaryDirectory,
} from './validation';

export const MAX_FILES_PER_SIDE = 50_000;
export const LARGE_TEXT_BYTES = 2 * 1024 * 1024;
export const LARGE_TEXT_LINES = 50_000;
const BINARY_PROBE_BYTES = 8192;
const NORMALIZE_COMPARE_MAX_BYTES = 8 * 1024 * 1024;
const MAX_EXPORT_PATCH_FILE_BYTES = 10 * 1024 * 1024;

export type ReportProgress = (progress: ToolProgress) => void;
export type RegisterOwned = (filename: string) => void;

type ScannedFile = {
  relativePath: string;
  size: number;
  skipped?: boolean;
  skipReason?: string;
};

type WalkResult = {
  files: Map<string, ScannedFile>;
  limitReached: boolean;
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function isBinaryBuffer(buf: Uint8Array): boolean {
  const len = Math.min(buf.length, BINARY_PROBE_BYTES);
  if (len === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < len; i++) {
    const byte = buf[i];
    if (byte === 0) return true;
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) {
      suspicious++;
    }
  }
  return suspicious / len > 0.3;
}

export function decodeTextBuffer(buf: Buffer): { text: string; encoding: string } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    try {
      return { text: utf8Decoder.decode(buf.subarray(3)), encoding: 'UTF-8 BOM' };
    } catch {
      // fall through
    }
  }
  try {
    return { text: utf8Decoder.decode(buf), encoding: 'UTF-8' };
  } catch {
    return { text: iconv.decode(buf, 'gb18030'), encoding: 'GB18030' };
  }
}

async function probeBinary(filePath: string): Promise<boolean> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
    const { bytesRead } = await handle.read(buf, 0, BINARY_PROBE_BYTES, 0);
    return isBinaryBuffer(buf.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

async function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function splitForCompare(text: string, ignoreEol: boolean): { display: string[]; keys: string[] } {
  const rawParts = text.split('\n');
  const display = rawParts.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (display.length > 1 && display.at(-1) === '' && rawParts.at(-1) === '') {
    // Keep trailing newline distinction via rawParts when !ignoreEol, trim synthetic empty tail for display
    display.pop();
    rawParts.pop();
  }
  const keys = ignoreEol
    ? text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
    : rawParts;
  if (ignoreEol && keys.length > display.length && keys.at(-1) === '') {
    keys.pop();
  }
  return { display, keys };
}

function buildComparisonLines(
  text: string,
  options: { ignoreEol: boolean; ignoreWhitespace: boolean },
): { display: string[]; keys: string[] } {
  const { display, keys: baseKeys } = splitForCompare(text, options.ignoreEol);
  const keys = options.ignoreWhitespace
    ? baseKeys.map((line) => {
        const hasCr = !options.ignoreEol && line.endsWith('\r');
        const body = hasCr ? line.slice(0, -1) : line;
        const collapsed = body.replace(/^[ \t]+|[ \t]+$/g, '').replace(/[ \t]+/g, ' ');
        return hasCr ? `${collapsed}\r` : collapsed;
      })
    : baseKeys;
  return { display, keys };
}

function hashNormalizedLines(lines: readonly string[]): string {
  const hash = createHash('sha256');
  for (const line of lines) {
    hash.update(line);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function walkDirectory(
  rootDir: string,
  sideLabel: string,
  options: {
    ignoreCommonNoise: boolean;
    useGitignore: boolean;
    customRules: readonly IgnoreRule[];
    maxFiles: number;
  },
  report: ReportProgress,
): Promise<WalkResult> {
  const files = new Map<string, ScannedFile>();
  let limitReached = false;
  let scannedCount = 0;
  let lastReport = 0;

  const maybeReport = (rel: string) => {
    const now = Date.now();
    if (now - lastReport >= 120) {
      lastReport = now;
      report({
        phase: `正在扫描${sideLabel}`,
        processed: scannedCount,
        total: null,
        filename: rel,
      });
    }
  };

  const visit = async (currentAbs: string, currentRel: string, inheritedGitignore: readonly IgnoreRule[]) => {
    if (limitReached) return;
    let gitignoreRules = inheritedGitignore;
    if (options.useGitignore) {
      const gitignorePath = path.join(currentAbs, '.gitignore');
      const gitignoreStat = await fs.lstat(gitignorePath).catch(() => null);
      if (gitignoreStat && gitignoreStat.isFile() && !gitignoreStat.isSymbolicLink() && gitignoreStat.size <= 512 * 1024) {
        const raw = await fs.readFile(gitignorePath, 'utf8').catch(() => null);
        if (raw !== null) {
          const localRules = parseGitignoreContent(raw, currentRel);
          if (localRules.length) {
            gitignoreRules = [...inheritedGitignore, ...localRules];
          }
        }
      }
    }

    let entries;
    try {
      entries = await fs.readdir(currentAbs, { withFileTypes: true });
    } catch {
      if (currentRel) {
        files.set(currentRel, {
          relativePath: currentRel,
          size: 0,
          skipped: true,
          skipReason: `${sideLabel}目录无访问权限`,
        });
      }
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of entries) {
      if (limitReached) return;
      const rel = currentRel ? `${currentRel}/${dirent.name}` : dirent.name;
      const abs = path.join(currentAbs, dirent.name);
      const isSymlink = dirent.isSymbolicLink();
      const isDir = !isSymlink && dirent.isDirectory();

      if (
        isIgnoredPath(rel, dirent.name, isDir, {
          ignoreCommonNoise: options.ignoreCommonNoise,
          gitignoreRules,
          customRules: options.customRules,
        })
      ) {
        continue;
      }

      if (isSymlink) {
        files.set(rel, {
          relativePath: rel,
          size: 0,
          skipped: true,
          skipReason: '跳过符号链接',
        });
        continue;
      }

      if (isDir) {
        await visit(abs, rel, gitignoreRules);
        continue;
      }

      if (dirent.isFile()) {
        if (scannedCount >= options.maxFiles) {
          limitReached = true;
          return;
        }
        try {
          const stat = await fs.lstat(abs);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            files.set(rel, {
              relativePath: rel,
              size: 0,
              skipped: true,
              skipReason: '跳过符号链接或特殊文件',
            });
            continue;
          }
          files.set(rel, { relativePath: rel, size: stat.size });
          scannedCount++;
          maybeReport(rel);
        } catch {
          files.set(rel, {
            relativePath: rel,
            size: 0,
            skipped: true,
            skipReason: `${sideLabel}文件无法读取`,
          });
        }
      }
    }
  };

  await visit(rootDir, '', []);
  return { files, limitReached };
}

export async function scanDirectoryComparison(
  leftInput: string,
  rightInput: string,
  options: DirCompareOptions,
  report: ReportProgress = () => {},
  maxFiles = MAX_FILES_PER_SIDE,
): Promise<DirCompareSummary> {
  const leftDir = await validateOrdinaryDirectory(leftInput, '基准目录（左）');
  const rightDir = await validateOrdinaryDirectory(rightInput, '对比目录（右）');
  const customRules = parseCustomIgnoreRules(options.customIgnore);

  const leftWalk = await walkDirectory(
    leftDir,
    '左侧目录',
    {
      ignoreCommonNoise: options.ignoreCommonNoise,
      useGitignore: options.useGitignore,
      customRules,
      maxFiles,
    },
    report,
  );
  const rightWalk = await walkDirectory(
    rightDir,
    '右侧目录',
    {
      ignoreCommonNoise: options.ignoreCommonNoise,
      useGitignore: options.useGitignore,
      customRules,
      maxFiles,
    },
    report,
  );

  const allPaths = [...new Set([...leftWalk.files.keys(), ...rightWalk.files.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );
  const total = allPaths.length;
  const entries: DirCompareEntry[] = [];
  const counts: DirCompareCounts = {
    added: 0,
    removed: 0,
    modified: 0,
    same: 0,
    skipped: 0,
  };
  let lastReport = 0;

  for (let i = 0; i < allPaths.length; i++) {
    const rel = allPaths[i];
    const now = Date.now();
    if (now - lastReport >= 120 || i === allPaths.length - 1) {
      lastReport = now;
      report({
        phase: '正在比对文件内容',
        processed: i + 1,
        total,
        filename: rel,
      });
    }

    const leftFile = leftWalk.files.get(rel);
    const rightFile = rightWalk.files.get(rel);

    if (leftFile?.skipped || rightFile?.skipped) {
      counts.skipped++;
      entries.push({
        relativePath: rel,
        status: 'skipped',
        binary: false,
        leftSize: leftFile && !leftFile.skipped ? leftFile.size : null,
        rightSize: rightFile && !rightFile.skipped ? rightFile.size : null,
        skipReason: leftFile?.skipReason || rightFile?.skipReason || '已跳过',
      });
      continue;
    }

    if (leftFile && !rightFile) {
      const leftAbs = path.join(leftDir, ...rel.split('/'));
      let binary = false;
      try {
        binary = await probeBinary(leftAbs);
      } catch {
        counts.skipped++;
        entries.push({
          relativePath: rel,
          status: 'skipped',
          binary: false,
          leftSize: leftFile.size,
          rightSize: null,
          skipReason: '左侧文件无法读取',
        });
        continue;
      }
      counts.removed++;
      entries.push({
        relativePath: rel,
        status: 'removed',
        binary,
        leftSize: leftFile.size,
        rightSize: null,
      });
      continue;
    }

    if (!leftFile && rightFile) {
      const rightAbs = path.join(rightDir, ...rel.split('/'));
      let binary = false;
      try {
        binary = await probeBinary(rightAbs);
      } catch {
        counts.skipped++;
        entries.push({
          relativePath: rel,
          status: 'skipped',
          binary: false,
          leftSize: null,
          rightSize: rightFile.size,
          skipReason: '右侧文件无法读取',
        });
        continue;
      }
      counts.added++;
      entries.push({
        relativePath: rel,
        status: 'added',
        binary,
        leftSize: null,
        rightSize: rightFile.size,
      });
      continue;
    }

    // Present on both sides
    const leftAbs = path.join(leftDir, ...rel.split('/'));
    const rightAbs = path.join(rightDir, ...rel.split('/'));
    try {
      const [leftHash, rightHash] = await Promise.all([
        hashFileSha256(leftAbs),
        hashFileSha256(rightAbs),
      ]);
      if (leftFile!.size === rightFile!.size && leftHash === rightHash) {
        counts.same++;
        entries.push({
          relativePath: rel,
          status: 'same',
          binary: false,
          leftSize: leftFile!.size,
          rightSize: rightFile!.size,
          leftHash,
          rightHash,
        });
        continue;
      }

      const [leftBin, rightBin] = await Promise.all([
        probeBinary(leftAbs),
        probeBinary(rightAbs),
      ]);
      const binary = leftBin || rightBin;

      if (
        !binary &&
        (options.ignoreEol || options.ignoreWhitespace) &&
        leftFile!.size <= NORMALIZE_COMPARE_MAX_BYTES &&
        rightFile!.size <= NORMALIZE_COMPARE_MAX_BYTES
      ) {
        const [leftBuf, rightBuf] = await Promise.all([
          fs.readFile(leftAbs),
          fs.readFile(rightAbs),
        ]);
        const leftDecoded = decodeTextBuffer(leftBuf);
        const rightDecoded = decodeTextBuffer(rightBuf);
        const leftNorm = buildComparisonLines(leftDecoded.text, options);
        const rightNorm = buildComparisonLines(rightDecoded.text, options);
        if (hashNormalizedLines(leftNorm.keys) === hashNormalizedLines(rightNorm.keys)) {
          counts.same++;
          entries.push({
            relativePath: rel,
            status: 'same',
            binary: false,
            leftSize: leftFile!.size,
            rightSize: rightFile!.size,
            leftHash,
            rightHash,
            encoding:
              leftDecoded.encoding === rightDecoded.encoding
                ? leftDecoded.encoding
                : `${leftDecoded.encoding} / ${rightDecoded.encoding}`,
            normalizedEqual: true,
          });
          continue;
        }
      }

      counts.modified++;
      entries.push({
        relativePath: rel,
        status: 'modified',
        binary,
        leftSize: leftFile!.size,
        rightSize: rightFile!.size,
        leftHash,
        rightHash,
      });
    } catch {
      counts.skipped++;
      entries.push({
        relativePath: rel,
        status: 'skipped',
        binary: false,
        leftSize: leftFile!.size,
        rightSize: rightFile!.size,
        skipReason: '文件内容读取失败',
      });
    }
  }

  const limitReached = leftWalk.limitReached || rightWalk.limitReached;
  const limitMessage = limitReached
    ? `单侧有效文件数已达 ${maxFiles.toLocaleString()} 上限，扫描已提前停止。请缩小目录范围或补充忽略规则后重试。`
    : '';

  return {
    leftDir,
    rightDir,
    scannedAt: Date.now(),
    options: { ...options },
    entries,
    counts,
    limitReached,
    limitMessage,
  };
}

async function resolveSafeRegularFile(rootDir: string, relativePath: string): Promise<string | null> {
  const parts = assertSafeRelativePath(relativePath).split('/');
  let current = rootDir;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new Error(`路径包含符号链接，已拒绝读取：${relativePath}`);
    if (i < parts.length - 1 && !stat.isDirectory()) return null;
    if (i === parts.length - 1 && !stat.isFile()) return null;
  }
  return current;
}

export async function computeFileDiffDetail(
  leftDirInput: string,
  rightDirInput: string,
  relativePath: string,
  options: { ignoreEol: boolean; ignoreWhitespace: boolean; forceLarge?: boolean },
): Promise<FileDiffDetail> {
  const safeRel = assertSafeRelativePath(relativePath);
  const leftDir = await validateOrdinaryDirectory(leftDirInput, '基准目录（左）');
  const rightDir = await validateOrdinaryDirectory(rightDirInput, '对比目录（右）');

  const [leftAbs, rightAbs] = await Promise.all([
    resolveSafeRegularFile(leftDir, safeRel),
    resolveSafeRegularFile(rightDir, safeRel),
  ]);

  if (!leftAbs && !rightAbs) {
    throw new Error(`两侧目录中均未找到文件：${safeRel}`);
  }

  const leftStat = leftAbs ? await fs.stat(leftAbs) : null;
  const rightStat = rightAbs ? await fs.stat(rightAbs) : null;
  const leftSize = leftStat ? leftStat.size : null;
  const rightSize = rightStat ? rightStat.size : null;
  const status = !leftAbs ? 'added' : !rightAbs ? 'removed' : 'modified';

  const [leftBin, rightBin] = await Promise.all([
    leftAbs ? probeBinary(leftAbs) : Promise.resolve(false),
    rightAbs ? probeBinary(rightAbs) : Promise.resolve(false),
  ]);

  if (leftBin || rightBin) {
    const [leftHash, rightHash] = await Promise.all([
      leftAbs ? hashFileSha256(leftAbs) : Promise.resolve(undefined),
      rightAbs ? hashFileSha256(rightAbs) : Promise.resolve(undefined),
    ]);
    const isSame = Boolean(leftAbs && rightAbs && leftSize === rightSize && leftHash === rightHash);
    return {
      relativePath: safeRel,
      status: isSame ? 'same' : status,
      binary: true,
      tooLarge: false,
      leftSize,
      rightSize,
      leftHash,
      rightHash,
      added: 0,
      removed: 0,
      same: 0,
      rows: [],
      unifiedPatch: isSame
        ? ''
        : `diff --git a/${safeRel} b/${safeRel}\nBinary files ${leftAbs ? `a/${safeRel}` : '/dev/null'} and ${rightAbs ? `b/${safeRel}` : '/dev/null'} differ`,
    };
  }

  const maxSideBytes = Math.max(leftSize ?? 0, rightSize ?? 0);
  if (!options.forceLarge && maxSideBytes > LARGE_TEXT_BYTES) {
    const [leftHash, rightHash] = await Promise.all([
      leftAbs ? hashFileSha256(leftAbs) : Promise.resolve(undefined),
      rightAbs ? hashFileSha256(rightAbs) : Promise.resolve(undefined),
    ]);
    return {
      relativePath: safeRel,
      status,
      binary: false,
      tooLarge: true,
      tooLargeReason: `文件体积超过 2 MB（左 ${leftSize ?? 0} 字节，右 ${rightSize ?? 0} 字节），为避免界面卡顿已暂停自动展开。`,
      leftSize,
      rightSize,
      leftHash,
      rightHash,
      added: 0,
      removed: 0,
      same: 0,
      rows: [],
      unifiedPatch: '',
    };
  }

  const [leftBuf, rightBuf] = await Promise.all([
    leftAbs ? fs.readFile(leftAbs) : Promise.resolve(null),
    rightAbs ? fs.readFile(rightAbs) : Promise.resolve(null),
  ]);

  const leftDecoded = leftBuf ? decodeTextBuffer(leftBuf) : null;
  const rightDecoded = rightBuf ? decodeTextBuffer(rightBuf) : null;

  const leftPrepared = leftDecoded
    ? buildComparisonLines(leftDecoded.text, options)
    : { display: [], keys: [] };
  const rightPrepared = rightDecoded
    ? buildComparisonLines(rightDecoded.text, options)
    : { display: [], keys: [] };

  const maxLines = Math.max(leftPrepared.display.length, rightPrepared.display.length);
  if (!options.forceLarge && maxLines > LARGE_TEXT_LINES) {
    const [leftHash, rightHash] = await Promise.all([
      leftAbs ? hashFileSha256(leftAbs) : Promise.resolve(undefined),
      rightAbs ? hashFileSha256(rightAbs) : Promise.resolve(undefined),
    ]);
    return {
      relativePath: safeRel,
      status,
      binary: false,
      tooLarge: true,
      tooLargeReason: `文件行数超过 ${LARGE_TEXT_LINES.toLocaleString()} 行（左 ${leftPrepared.display.length.toLocaleString()} 行，右 ${rightPrepared.display.length.toLocaleString()} 行），已暂停自动展开。`,
      leftSize,
      rightSize,
      leftHash,
      rightHash,
      leftEncoding: leftDecoded?.encoding,
      rightEncoding: rightDecoded?.encoding,
      added: 0,
      removed: 0,
      same: 0,
      rows: [],
      unifiedPatch: '',
    };
  }

  const diff = diffLines(leftPrepared.display, rightPrepared.display, {
    leftKeys: leftPrepared.keys,
    rightKeys: rightPrepared.keys,
  });

  const finalStatus =
    status === 'modified' && diff.added === 0 && diff.removed === 0 ? 'same' : status;

  const unifiedPatch =
    finalStatus === 'same'
      ? ''
      : formatUnifiedPatch(safeRel, diff.rows, {
          status: finalStatus,
          contextLines: 3,
        });

  return {
    relativePath: safeRel,
    status: finalStatus,
    binary: false,
    tooLarge: false,
    leftSize,
    rightSize,
    leftEncoding: leftDecoded?.encoding,
    rightEncoding: rightDecoded?.encoding,
    added: diff.added,
    removed: diff.removed,
    same: diff.same,
    ...(diff.truncated ? { truncated: true } : {}),
    rows: diff.rows,
    unifiedPatch,
  };
}

async function writeAtomicFile(
  targetPath: string,
  content: string,
  own: RegisterOwned,
): Promise<void> {
  const tempPath = path.join(path.dirname(targetPath), `.cwb-export-${randomUUID()}.tmp`);
  own(tempPath);
  try {
    await fs.writeFile(tempPath, content, 'utf8');
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function exportDirectoryComparison(params: {
  summary: DirCompareSummary;
  format: 'diff' | 'markdown' | 'csv';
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
    ? params.summary.entries.filter((entry) => selectedSet.has(entry.relativePath))
    : params.summary.entries;

  if (params.format === 'csv') {
    report({ phase: '正在导出 CSV 清单', processed: entries.length, total: entries.length });
    await writeAtomicFile(safeTarget, formatCompareListCsv(entries), own);
    return { targetPath: safeTarget, exportedCount: entries.length };
  }

  if (params.format === 'markdown') {
    report({ phase: '正在导出 Markdown 清单', processed: entries.length, total: entries.length });
    await writeAtomicFile(
      safeTarget,
      formatCompareListMarkdown(params.summary.leftDir, params.summary.rightDir, entries),
      own,
    );
    return { targetPath: safeTarget, exportedCount: entries.length };
  }

  // Unified .diff patch export
  const diffEntries = entries.filter(
    (entry) => entry.status === 'added' || entry.status === 'removed' || entry.status === 'modified',
  );
  const chunks: string[] = [];
  for (let i = 0; i < diffEntries.length; i++) {
    const entry = diffEntries[i];
    report({
      phase: '正在生成 .diff 补丁',
      processed: i + 1,
      total: diffEntries.length,
      filename: entry.relativePath,
    });
    const maxBytes = Math.max(entry.leftSize ?? 0, entry.rightSize ?? 0);
    if (!entry.binary && maxBytes > MAX_EXPORT_PATCH_FILE_BYTES) {
      chunks.push(
        `diff --git a/${entry.relativePath} b/${entry.relativePath}\n# 文件超过 10 MB，已跳过文本补丁生成（左 ${entry.leftSize ?? 0} 字节，右 ${entry.rightSize ?? 0} 字节）`,
      );
      continue;
    }
    const detail = await computeFileDiffDetail(
      params.summary.leftDir,
      params.summary.rightDir,
      entry.relativePath,
      {
        ignoreEol: params.summary.options.ignoreEol,
        ignoreWhitespace: params.summary.options.ignoreWhitespace,
        forceLarge: true,
      },
    );
    if (detail.unifiedPatch) chunks.push(detail.unifiedPatch);
  }
  const outputText = chunks.length ? `${chunks.join('\n')}\n` : '';
  await writeAtomicFile(safeTarget, outputText, own);
  return { targetPath: safeTarget, exportedCount: diffEntries.length };
}

export type { DiffRow };
