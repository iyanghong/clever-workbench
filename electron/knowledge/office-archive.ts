import * as yauzl from 'yauzl';
import { XMLValidator } from 'fast-xml-parser';
const maxExpanded = 64 * 1024 * 1024;

// Always walk every member, including media. Never extract an entry to a disk path.
export async function officeXml(buffer: Buffer, want: (name: string) => boolean) {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    yauzl.fromBuffer(
      buffer,
      { lazyEntries: true, validateEntrySizes: true, strictFileNames: true },
      (error, value) => {
        if (error || !value) reject(Error('Office 文件不是有效的 ZIP 文档，请重新另存。'));
        else resolve(value);
      },
    );
  });
  return new Promise<Map<string, string>>((resolve, reject) => {
    const result = new Map<string, string>(),
      names = new Set<string>();
    let expanded = 0,
      failed = false;
    function fail(message: string) {
      if (failed) return;
      failed = true;
      zip.close();
      reject(Error(message));
    }
    zip.on('error', () => fail('Office 文件内容或路径损坏，请重新另存。'));
    zip.on('entry', (entry: yauzl.Entry) => {
      if (failed) return;
      const name = entry.fileName;
      if (
        names.size >= 2000 ||
        entry.uncompressedSize + expanded > maxExpanded ||
        /^(?:\/|[A-Za-z]:)|[\\\0]/.test(name) ||
        name.split('/').includes('..') ||
        names.has(name) ||
        entry.generalPurposeBitFlag & 1 ||
        ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000
      ) {
        fail('Office 文件包含加密、非法路径或过多内容，解压后最多 64 MB。');
        return;
      }
      names.add(name);
      if (name.endsWith('/')) {
        zip.readEntry();
        return;
      }
      zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) {
          fail('Office 文件内容无法解压。');
          return;
        }
        const xml = /\.(?:rels|xml)$/i.test(name);
        const parts: Buffer[] = [];
        stream.on('data', (part: Buffer) => {
          expanded += part.length;
          if (expanded > maxExpanded) {
            stream.destroy();
            fail('文档解压后超过 64 MB，请拆分文件后重试。');
          } else if (xml) parts.push(part);
        });
        stream.on('error', () => fail('Office 文件解压校验失败。'));
        stream.on('end', () => {
          if (failed) return;
          if (xml) {
            const value = Buffer.concat(parts).toString('utf8');
            if (/<!DOCTYPE|<!ENTITY|\0/i.test(value)) {
              fail('Office XML 格式无效或包含不支持的实体声明。');
              return;
            }
            if (want(name)) {
              if (XMLValidator.validate(value) !== true) {
                fail('Office XML 格式无效。');
                return;
              }
              result.set(name, value);
            }
          }
          zip.readEntry();
        });
      });
    });
    zip.on('end', () => {
      if (!failed) resolve(result);
    });
    zip.readEntry();
  });
}
