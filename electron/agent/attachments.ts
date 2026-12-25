import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Attachment } from '../../src/agent-v2';
import { inspectCredentials } from '../knowledge/sensitive';

export type Loaded = { meta: Attachment; text?: string; image?: { mime: string; data: string } };
const identifier = /^[a-f0-9-]{36}$/;
function parse(id: string, name: string, bytes: Buffer): Loaded {
  const ext = path.extname(name).slice(1).toLowerCase();
  const size = bytes.length;
  if (!size || size > 5 * 1024 ** 2 || name.length > 200 || /[\\/\x00-\x1f]/.test(name))
    throw Error('附件名无效或体积超出 5 MB。');
  if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
    const mime =
      bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
        ? 'image/png'
        : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          ? 'image/jpeg'
          : bytes.subarray(0, 4).toString() === 'RIFF' &&
              bytes.subarray(8, 12).toString() === 'WEBP'
            ? 'image/webp'
            : /^GIF8[79]a/.test(bytes.subarray(0, 6).toString())
              ? 'image/gif'
              : '';
    if (!mime || size < 20 || mime !== 'image/' + (ext === 'jpg' ? 'jpeg' : ext))
      throw Error('图片格式与扩展名不匹配。');
    return {
      meta: { id, name, size, mime, sensitive: false, preview: '' },
      image: { mime, data: bytes.toString('base64') },
    };
  }
  if (
    !/^(?:md|txt|log|conf|cfg|ini|csv|tsv|xml|jsonl?|ya?ml|ts|js|py|sql|toml|properties|env|html|sh)$/.test(
      ext,
    ) &&
    name !== '.env'
  )
    throw Error('仅支持图片、纯文本、日志与配置文件。');
  if (size > 1500000 || bytes.includes(0)) throw Error('文本附件须是 1.5 MB 以内的 UTF-8 文本。');
  const text = new TextDecoder('utf8', { fatal: true }).decode(bytes);
  const sensitive = inspectCredentials(text.split(/\r?\n/)).length > 0;
  return {
    meta: {
      id,
      name,
      size,
      mime: 'text/plain',
      sensitive,
      preview: sensitive ? '疑似含有密码、令牌或私钥。' : text.slice(0, 400),
    },
    text,
  };
}
export class Attachments {
  readonly root: string;
  constructor(directory: string) {
    this.root = path.join(directory, 'agent-attachments');
  }
  private folder(session: string) {
    if (!identifier.test(session)) throw Error('附件会话无效。');
    const folder = path.join(this.root, session);
    for (const dir of [this.root, folder]) {
      try {
        if (!fs.lstatSync(dir).isDirectory()) throw Error('附件目录异常。');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
    return folder;
  }
  add(session: string, name: string, raw: Uint8Array) {
    if (typeof name !== 'string' || !(raw instanceof Uint8Array) || raw.byteLength > 5 * 1024 ** 2)
      throw Error('附件格式或大小无效。');
    const id = randomUUID(),
      bytes = Buffer.from(raw),
      { meta } = parse(id, name, bytes);
    const folder = this.folder(session);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const used = fs
      .readdirSync(folder)
      .reduce((n, f) => n + fs.lstatSync(path.join(folder, f)).size, 0);
    if (used + bytes.length + 1024 > 30 * 1024 ** 2) throw Error('单个会话最多暂存 30 MB。');
    const file = path.join(folder, id);
    fs.writeFileSync(file, Buffer.concat([Buffer.from(name + '\n'), bytes]), {
      flag: 'wx',
      mode: 0o600,
    });
    return meta;
  }
  load(session: string, ids: unknown, vision: boolean, remote: boolean, allow?: boolean) {
    if (ids === undefined) return [];
    if (!Array.isArray(ids) || ids.length > 6 || new Set(ids).size !== ids.length)
      throw Error('单次最多附带 6 个不同文件。');
    return ids.map((id) => {
      if (typeof id !== 'string' || !identifier.test(id)) throw Error('附件标识无效。');
      const file = path.join(this.folder(session), id);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 5 * 1024 ** 2 + 1024) throw Error('附件已失效。');
      const data = fs.readFileSync(file),
        at = data.indexOf(10);
      const result = parse(id, data.subarray(0, at).toString(), data.subarray(at + 1));
      if (result.image && !vision) throw Error('当前模型不支持视觉，请切换模型或移除图片。');
      if (remote && result.meta.sensitive && allow !== true)
        throw Error('敏感附件需要先确认允许本次云端发送。');
      return result;
    });
  }
  remove(session: string, id: string) {
    if (typeof id !== 'string' || !identifier.test(id)) throw Error('附件标识无效。');
    fs.rmSync(path.join(this.folder(session), id), { force: true });
  }
  clear(session?: string) {
    fs.rmSync(session ? this.folder(session) : this.root, { recursive: true, force: true });
  }
}
