import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { isRemoteEndpointUrl } from '../src/agent-types';
import type { LegacyImportInfo } from '../src/ledger-import-types';
import { validateProviderUrl, type ModelProviderStore } from './agent/providers';

/** Read-only compatibility with device-local settings. Only an explicit migration decrypts a key. */
export class LegacyImportModel {
  constructor(
    private root: string,
    private providers: ModelProviderStore,
    private decrypt: (bytes: Buffer) => string,
  ) {}
  private marker() {
    return path.join(this.root, 'ledger-model-migration.json');
  }
  private read() {
    try {
      const file = path.join(this.root, 'analysis-models.json');
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 131072) return;
      const { name, endpoint, model, secret, revision } = JSON.parse(
        readFileSync(file, 'utf8'),
      ).service;
      if (
        ![name, endpoint, model, secret, revision].every((s) => typeof s === 'string') ||
        !name.trim() ||
        name.length > 120 ||
        !model.trim() ||
        model.length > 200 ||
        /[\r\n\0]/.test(name + model) ||
        secret.length > 32768
      )
        return;
      const baseUrl = validateProviderUrl(endpoint);
      if (!isRemoteEndpointUrl(baseUrl)) return;
      const token = createHash('sha256')
        .update(JSON.stringify([name, baseUrl, model, revision, secret]))
        .digest('hex');
      if (existsSync(this.marker()) && readFileSync(this.marker(), 'utf8') === token) return;
      return {
        info: { name: String(name), baseUrl, model: String(model), token },
        secret: String(secret),
      };
    } catch {
      return;
    }
  }
  status(): LegacyImportInfo {
    const info: LegacyImportInfo = { service: this.read()?.info };
    const directory = path.join(this.root, 'local-models');
    try {
      if (lstatSync(directory).isDirectory() && readdirSync(directory).length)
        info.directory = directory;
    } catch {
      /* Optional device directory. */
    }
    return info;
  }
  apply(action: 'migrate' | 'ignore', token: string) {
    const entry = this.read();
    if (!entry || entry.info.token !== token || !['migrate', 'ignore'].includes(action))
      throw Error('历史服务已变化或已处理，请刷新设置。');
    const { name, baseUrl, model } = entry.info;
    const staged = this.marker() + '.' + randomUUID();
    writeFileSync(staged, token, { flag: 'wx', mode: 0o600 });
    try {
      if (action === 'migrate') {
        let apiKey = '';
        if (entry.secret) {
          try {
            apiKey = this.decrypt(Buffer.from(entry.secret, 'base64'));
          } catch {
            throw Error('无法解密原服务密钥。请检查本机安全存储，或手动添加服务。');
          }
          if (!apiKey.trim()) throw Error('无法读取原服务密钥。');
        }
        this.providers.save({
          name,
          baseUrl,
          protocol: 'openai-compatible',
          models: [model],
          defaultModel: model,
          apiKey,
        });
      }
      renameSync(staged, this.marker());
    } finally {
      rmSync(staged, { force: true });
    }
    return this.status();
  }
}
