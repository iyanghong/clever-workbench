import { dialog, type BrowserWindow } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import type { SecretClipboard } from '../secret-clipboard';
import { atomicWrite } from '../store';
import { readLimited } from './repository';
import { record, stringField } from './validation';
import { utf8 } from './package';

const fileLimit = 10 * 1024 ** 2;
const clipboardText = (value: unknown) => {
  if (typeof value !== 'string' || Buffer.byteLength(value) > 5 * 1024 ** 2)
    throw Error('仅允许 5 MB 以内的剪贴板文本。');
  return value;
};
function fileHints(raw: unknown) {
  const options = record(raw ?? {}, ['name', 'extensions', 'type']);
  const name = stringField(options.name ?? '未命名.txt', 120);
  if (/[\\/:*?"<>|]/.test(name) || name === '.' || name === '..')
    throw Error('请提供文件名，不含目录。');
  const extensions = options.extensions ?? (options.type ? [options.type] : []);
  if (
    !Array.isArray(extensions) ||
    extensions.length > 12 ||
    extensions.some((ext) => typeof ext !== 'string' || !/^[a-zA-Z0-9]{1,12}$/.test(ext))
  )
    throw Error('文件类型提示无效。');
  return {
    name,
    filters: extensions.length
      ? [
          { name: '建议类型', extensions },
          { name: '所有文件', extensions: ['*'] },
        ]
      : [],
  };
}
export class NativeCapabilities {
  private pending = false;
  constructor(
    private readonly window: () => BrowserWindow,
    private readonly clipboard: SecretClipboard,
    private readonly dataRoot: string,
  ) {}
  async invoke(tool: string, method: string, args: unknown[], check: () => void) {
    if (method === 'clipboard.readText') {
      const text = await this.clipboard.readForTool();
      check();
      return clipboardText(text);
    }
    if (method === 'clipboard.writeText') return this.clipboard.copyText(clipboardText(args[0]));
    if (
      !['files.openText', 'files.openBinary', 'files.saveText', 'files.saveBinary'].includes(method)
    )
      throw Error('不支持的文件操作。');
    if (this.pending) throw Error('请先完成文件选择。');
    const open = method.startsWith('files.open'),
      text = method.endsWith('Text');
    const { name, filters } = fileHints(args[open ? 0 : 1]);
    this.pending = true;
    try {
      if (open) {
        const selection = await dialog.showOpenDialog(this.window(), {
          title: '为「' + tool + '」选择要读取的文件',
          filters,
          properties: ['openFile'],
        });
        check();
        if (selection.canceled || selection.filePaths.length !== 1) return null;
        const file = selection.filePaths[0];
        await this.outsideData(file);
        const bytes = await readLimited(file, fileLimit);
        check();
        return text
          ? { name: path.basename(file), text: utf8(bytes) }
          : { name: path.basename(file), bytes: new Uint8Array(bytes) };
      }
      const input = args[0];
      const bytes =
        text && typeof input === 'string'
          ? Buffer.from(input)
          : !text && input instanceof Uint8Array
            ? input
            : !text && input instanceof ArrayBuffer
              ? new Uint8Array(input)
              : null;
      if (!bytes || bytes.length > fileLimit) throw Error();
      const selection = await dialog.showSaveDialog(this.window(), {
        title: '保存「' + tool + '」的文件',
        defaultPath: name,
        filters,
      });
      if (selection.canceled || !selection.filePath) return null;
      await this.outsideData(selection.filePath);
      check();
      atomicWrite(selection.filePath, bytes);
      return { name: path.basename(selection.filePath) };
    } catch {
      throw Error('文件操作失败。请选择资料库以外的普通文件，单个文件不能超过 10 MB。');
    } finally {
      this.pending = false;
    }
  }
  async outsideData(file: string) {
    const root = await fs.realpath(this.dataRoot),
      parent = await fs.realpath(path.dirname(file));
    const relative = path.relative(root, parent);
    if (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
      throw Error('请选择工作台资料目录之外的位置。');
  }
}
