import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { Readable } from 'node:stream';

export type FileSource = { size: number; hash: string; mtime: number; resolve: () => string };

// Re-resolve through the current binding and hold the last block until verification.
// Fetch consumers must not receive a complete Office package before the hash matches.
export function verifiedStream(file: FileSource, check: () => void) {
  async function* read() {
    check();
    const source = file.resolve();
    const handle = await fs.promises.open(
      source,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    try {
      const assertCurrent = async () => {
        const stat = await handle.stat();
        check();
        if (
          !stat.isFile() ||
          stat.size !== file.size ||
          stat.mtimeMs !== file.mtime ||
          file.resolve() !== source
        )
          throw Error('原文件已变化，请刷新后重试。');
        const current = await fs.promises.stat(source);
        check();
        if (current.ino !== stat.ino || current.dev !== stat.dev)
          throw Error('原文件已被替换，请刷新后重试。');
      };
      await assertCurrent();
      const hash = createHash('sha256');
      let offset = 0;
      let last: Buffer | undefined;
      while (offset < file.size) {
        const buffer = Buffer.allocUnsafe(Math.min(file.size - offset, 256 * 1024));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        check();
        if (!bytesRead) throw Error('原文件已变化，请刷新后重试。');
        offset += bytesRead;
        const block = buffer.subarray(0, bytesRead);
        hash.update(block);
        if (offset < file.size) yield block;
        else last = block;
      }
      await assertCurrent();
      if (hash.digest('hex') !== file.hash) throw Error('原文件与知识库记录不一致，请刷新后重试。');
      if (last) yield last;
    } finally {
      await handle.close();
    }
  }
  return Readable.from(read(), { objectMode: false, highWaterMark: 256 * 1024 });
}
