import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { encode } from 'iconv-lite';
import path from 'node:path';
import type { DiskVersion, MediaKind } from '../../src/knowledge-types';
import { textExtensions } from '../../src/knowledge-types';

export const maxNoteBytes = 10_000_000;
export const maxFileBytes = 100 * 1024 * 1024;
const formats: Record<string, [MediaKind, string]> = {
  md: ['note', 'text/markdown'],
  markdown: ['note', 'text/markdown'],
  txt: ['note', 'text/plain'],
  csv: ['excel', 'text/csv'],
  pdf: ['pdf', 'application/pdf'],
  docx: ['word', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xlsx: ['excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  pptx: ['ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  doc: ['legacy-office', 'application/msword'],
  xls: ['legacy-office', 'application/vnd.ms-excel'],
  ppt: ['legacy-office', 'application/vnd.ms-powerpoint'],
  jpg: ['image', 'image/jpeg'],
  jpeg: ['image', 'image/jpeg'],
  png: ['image', 'image/png'],
  gif: ['image', 'image/gif'],
  webp: ['image', 'image/webp'],
  svg: ['image', 'image/svg+xml'],
};
export function describe(relativePath: string) {
  const extension = path.posix.extname(relativePath).slice(1).toLowerCase();
  const [mediaKind, mimeType] = Object.hasOwn(formats, extension)
    ? formats[extension]
    : textExtensions.includes(extension)
      ? ['text' as const, 'text/plain']
      : ['other' as const, 'application/octet-stream'];
  return { extension, mediaKind, mimeType };
}
export function ignored(name: string) {
  return (
    name.startsWith('.') ||
    name.startsWith('~$') ||
    /^(?:thumbs\.db|desktop\.ini|node_modules)$/i.test(name)
  );
}
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
export function validRelative(input: unknown, allowRoot = false): string {
  if (input === '' && allowRoot) return '';
  if (
    typeof input !== 'string' ||
    input.length > 4096 ||
    input
      .split('/')
      .some(
        (p) =>
          !p ||
          ignored(p) ||
          /[\\:*?"<>|\x00-\x1f]/.test(p) ||
          /[. ]$/.test(p) ||
          reserved.test(p) ||
          Buffer.byteLength(p) > 255,
      )
  )
    throw Error('相对路径无效。请使用空间中的普通文件或目录，不能跨目录访问。');
  return input;
}
export function safeName(title: string, fallback = '未命名文档') {
  let name =
    Array.from(
      title
        .trim()
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
        .replace(/^\.+/, ''),
    )
      .slice(0, 50)
      .join('')
      .replace(/[. ]+$/, '') || fallback;
  if (reserved.test(name) || ignored(name)) name = '_' + name;
  return name;
}
export function relativeTo(directory: string, name: string) {
  validRelative(directory, true);
  if (typeof name !== 'string' || name.includes('/')) throw Error('文件名无效。');
  return validRelative(directory ? directory + '/' + name : name);
}
export function canonicalDirectory(folder: string) {
  const root = fs.realpathSync.native(folder);
  if (!fs.statSync(root).isDirectory()) throw Error('请选择有效的本地目录。');
  return root;
}
export function inside(root: string, filename: string) {
  const rel = path.relative(root, filename);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
// Refuse symlinks even when currently internal. A later retarget cannot grant new access.
export function resolveFile(root: string, relative: string, allowNew = false) {
  const parts = validRelative(relative).split('/');
  let filename = root;
  for (const [i, name] of parts.entries()) {
    filename = path.join(filename, name);
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!stat && allowNew && i === parts.length - 1) return filename;
    if (!stat) throw Error('文件或目录已失联，请刷新或重新定位。');
    if (stat.isSymbolicLink() || !inside(root, fs.realpathSync.native(filename)))
      throw Error('不能访问符号链接或空间外的路径。');
    if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() && !stat.isDirectory())
      throw Error('路径类型无效。');
  }
  return filename;
}
export function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}
export function readBytes(filename: string, limit = maxFileBytes) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size > limit)
      throw Error('文件过大或类型不支持，请用本机应用打开。');
    const bytes = Buffer.allocUnsafe(stats.size);
    for (let offset = 0; offset < stats.size;) {
      const count = fs.readSync(fd, bytes, offset, stats.size - offset, offset);
      if (!count) throw Error('文件已在外部修改，请重试。');
      offset += count;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== stats.size || after.mtimeMs !== stats.mtimeMs)
      throw Error('文件已在外部修改，请重试。');
    return { bytes, contentHash: digest(bytes), fileSize: stats.size, fileMtime: stats.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}
export function decodeText(bytes: Uint8Array) {
  if (bytes.includes(0)) throw Error('此文件含二进制内容，请用本机应用打开。');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
  }
}
/** A textarea normalizes CRLF. Keep an existing file's encoding and line endings on save. */
export function encodeEdit(original: Buffer, body: string) {
  const previous = decodeText(original);
  if (previous === body) return original;
  const value =
    previous.includes('\r\n') && !/(^|[^\r])\n/.test(previous)
      ? body.replace(/\r?\n/g, '\r\n')
      : body;
  if (previous === value) return original;
  if (!isUtf8(original)) {
    const bytes = encode(value, 'gb18030');
    if (new TextDecoder('gb18030', { fatal: true }).decode(bytes) !== value)
      throw Error('当前编码无法无损保存，请用本机应用转换为 UTF-8 后重试。');
    return bytes;
  }
  const bom = original.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  return Buffer.from(bom ? '\ufeff' + value : value);
}
export function assertVersion(actual: DiskVersion, expected: DiskVersion) {
  if (actual.contentHash !== expected.contentHash || actual.fileMtime !== expected.fileMtime)
    throw Error('文件已在外部修改，请对比磁盘版本后再保存。');
}
export function unusedPath(root: string, relative: string, taken?: (relative: string) => boolean) {
  const ext = path.posix.extname(relative);
  for (let i = 0; i < 10000; i++) {
    const next =
      i === 0
        ? relative
        : relative.slice(0, relative.length - ext.length) + ' (' + (i + 1) + ')' + ext;
    if (!fs.existsSync(resolveFile(root, next, true)) && !taken?.(next)) return next;
  }
  throw Error('重名文件过多，请改用其他名称。');
}

export function localImageLink(href: string) {
  if (/^(?:https?:|data:|workbench-asset:|\/\/)/i.test(href)) return;
  let decoded: string;
  try {
    decoded = decodeURIComponent(href.split(/[?#]/, 1)[0]);
  } catch {
    throw Error('笔记内图片地址无效。');
  }
  const relative = validRelative(decoded.replace(/^\.\//, ''));
  if (describe(relative).mediaKind !== 'image') throw Error('笔记内含不支持的本地图片路径。');
  return relative;
}

function exclusiveLink(from: string, to: string) {
  try {
    fs.linkSync(from, to);
  } catch (error) {
    // Some cloud drives, exFAT and cross-device moves do not support hard links.
    if (
      !['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS', 'EXDEV', 'EMLINK'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      throw error;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

function sameFile(a: fs.Stats, b: fs.Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

// Register compensation only for files created by the current transaction.
export class FileChanges {
  private undo: Array<() => void> = [];
  rollback() {
    for (const revert of this.undo.reverse())
      try {
        revert();
      } catch {
        /* Never delete a replacement from another process. */
      }
    this.undo = [];
  }
  commit() {
    this.undo = [];
  }
  directory(filename: string) {
    fs.mkdirSync(filename);
    const created = fs.lstatSync(filename);
    this.undo.push(() => {
      const current = fs.lstatSync(filename);
      if (current.isDirectory() && current.dev === created.dev && current.ino === created.ino)
        fs.rmdirSync(filename);
    });
  }
  move(from: string, to: string) {
    const before = fs.lstatSync(from);
    if (!before.isFile()) throw Error('只能移动普通文件。');
    exclusiveLink(from, to);
    const after = fs.lstatSync(to);
    try {
      if (!sameFile(before, fs.lstatSync(from)) || before.size !== after.size)
        throw Error('文件已在外部修改，请刷新后重试。');
      fs.unlinkSync(from);
    } catch (error) {
      if (sameFile(after, fs.lstatSync(to))) fs.unlinkSync(to);
      throw error;
    }
    this.undo.push(() => {
      if (!sameFile(fs.lstatSync(to), after) || fs.existsSync(from)) return;
      exclusiveLink(to, from);
      fs.unlinkSync(to);
    });
    return after.mtimeMs;
  }
  write(filename: string, bytes: Buffer, expected?: DiskVersion) {
    const temp = path.join(path.dirname(filename), '.cwb-' + randomUUID() + '.tmp');
    let previous: Buffer | undefined;
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (expected) {
        const before = readBytes(filename, maxNoteBytes);
        assertVersion(before, expected);
        previous = before.bytes;
        fs.chmodSync(temp, fs.statSync(filename).mode & 0o777);
        fs.renameSync(temp, filename);
      } else {
        // An exclusive link prevents a racing create from being overwritten.
        exclusiveLink(temp, filename);
      }
      const stat = fs.statSync(filename);
      const version = { contentHash: digest(bytes), fileMtime: stat.mtimeMs, fileSize: stat.size };
      this.undo.push(() => {
        if (
          !sameFile(fs.lstatSync(filename), stat) ||
          readBytes(filename).contentHash !== version.contentHash
        )
          return;
        if (previous) new FileChanges().write(filename, previous, version);
        else fs.unlinkSync(filename);
      });
      return version;
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
}
