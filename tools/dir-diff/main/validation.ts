import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DirDiffSettings, DiffViewMode, GitTreeSortBy } from '../contract';

const VALID_VIEW_MODES = new Set<DiffViewMode>(['unified', 'split']);
const VALID_SORT_MODES = new Set<GitTreeSortBy>([
  'name-asc',
  'name-desc',
  'date-desc',
  'date-asc',
]);

export function validateDirDiffSettings(value: unknown): asserts value is DirDiffSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('目录对比与 Git 设置格式无效。');
  const allowedKeys = new Set([
    'leftDir',
    'rightDir',
    'gitDir',
    'ignoreCommonNoise',
    'useGitignore',
    'customIgnore',
    'ignoreEol',
    'ignoreWhitespace',
    'viewMode',
    'gitSortBy',
  ]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) throw new Error('目录对比与 Git 设置包含无效字段。');
  }
  const s = value as Record<string, unknown>;
  for (const field of ['leftDir', 'rightDir', 'gitDir'] as const) {
    if (
      typeof s[field] !== 'string' ||
      s[field].length > 4096 ||
      s[field].includes('\0')
    )
      throw new Error('目录路径设置无效。');
  }
  if (
    typeof s.customIgnore !== 'string' ||
    s.customIgnore.length > 8192 ||
    s.customIgnore.includes('\0')
  )
    throw new Error('自定义忽略规则无效或过长。');
  for (const flag of [
    'ignoreCommonNoise',
    'useGitignore',
    'ignoreEol',
    'ignoreWhitespace',
  ] as const) {
    if (typeof s[flag] !== 'boolean') throw new Error('目录对比选项格式无效。');
  }
  if (typeof s.viewMode !== 'string' || !VALID_VIEW_MODES.has(s.viewMode as DiffViewMode))
    throw new Error('差异视图模式设置无效。');
  if (typeof s.gitSortBy !== 'string' || !VALID_SORT_MODES.has(s.gitSortBy as GitTreeSortBy))
    throw new Error('Git 文件树排序设置无效。');
}

export async function validateOrdinaryDirectory(input: string, label = '目录'): Promise<string> {
  if (typeof input !== 'string' || !input.trim() || input.length > 32768 || input.includes('\0'))
    throw new Error(`请输入有效的${label}路径。`);
  const trimmed = input.trim();
  const expanded = trimmed.startsWith('~/')
    ? path.join(os.homedir(), trimmed.slice(2))
    : trimmed;
  let stat;
  try {
    stat = await fs.lstat(expanded);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new Error(`${label}不存在：${trimmed}`);
    if (code === 'EACCES' || code === 'EPERM') throw new Error(`无权访问${label}：${trimmed}`);
    throw new Error(`无法读取${label}：${trimmed}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error(`${label}必须是本机普通目录，不支持文件或符号链接。`);
  return fs.realpath(expanded);
}

export function assertSafeRelativePath(relativePath: string): string {
  if (
    typeof relativePath !== 'string' ||
    !relativePath ||
    relativePath.length > 4096 ||
    relativePath.includes('\0') ||
    relativePath.includes('\\') ||
    relativePath.startsWith('/')
  )
    throw new Error('相对路径无效。');
  const parts = relativePath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..'))
    throw new Error('相对路径包含越界片段。');
  return relativePath;
}

export async function validateExportTarget(
  targetPath: string,
  protectedRoots: readonly string[],
): Promise<string> {
  if (
    typeof targetPath !== 'string' ||
    !targetPath.trim() ||
    targetPath.length > 32768 ||
    targetPath.includes('\0')
  )
    throw new Error('导出保存路径无效。');
  const resolved = path.resolve(targetPath.trim());
  const parent = path.dirname(resolved);
  let realParent: string;
  try {
    const parentStat = await fs.lstat(parent);
    if (!parentStat.isDirectory()) throw new Error('导出目录无效。');
    realParent = await fs.realpath(parent);
  } catch {
    throw new Error('导出目标所在目录不存在或无法访问。');
  }
  const existing = await fs.lstat(resolved).catch(() => null);
  if (existing && (existing.isDirectory() || existing.isSymbolicLink()))
    throw new Error('导出目标不能是目录或符号链接。');

  for (const root of protectedRoots) {
    if (!root) continue;
    const realRoot = await fs.realpath(root).catch(() => null);
    if (!realRoot) continue;
    const rel = path.relative(realRoot, realParent);
    if (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))
      throw new Error('不能导出到工作台资料目录内，请选择其他位置。');
  }
  return path.join(realParent, path.basename(resolved));
}
