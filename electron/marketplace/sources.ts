import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Store } from '../store';
import type { Vault } from '../vault';
import type { SourceSettings, ToolSource } from '../../src/marketplace-types';
import { record, stringField, safePath } from './validation';
import { readRegistry, registryLimit, verifyDownload } from './registry';
import { directRead, sourceMessage, SourceError, usesGit } from './transport';
import { gitRead, credential } from './git';
import { mutation } from './repository';

const fields = ['name', 'repoUrl', 'branch', 'subdir', 'transport', 'authMode', 'enabled'];
export function sourceId(value: unknown) {
  const id = stringField(value, 64);
  if (id !== 'official' && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
    throw Error('工具源 ID 无效。');
  return id;
}
export function repositoryAddress(
  value: unknown,
  transport: SourceSettings['transport'],
  authMode: SourceSettings['authMode'],
) {
  const input = stringField(value, 2048);
  if (input.startsWith('-') || /[\s\\?#]/.test(input) || input.includes('..'))
    throw Error('请输入无参数、无凭据的 Git 地址。');
  if (/^git@[\w.-]+:[\w./-]+$/.test(input)) {
    if (transport === 'https' || authMode !== 'none')
      throw Error('SSH 地址请使用本机 Git 和 SSH 密钥。');
    return input;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw Error('工具源地址无效。');
  }
  const allowFile = transport === 'git-cli' && url.protocol === 'file:' && !url.host;
  const ssh = url.protocol === 'ssh:' && transport !== 'https';
  const loopback =
    url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]'].includes(url.hostname) &&
    transport !== 'git-cli';
  if (
    url.pathname.startsWith('//') ||
    url.password ||
    (!ssh && url.username) ||
    (ssh && url.username && !/^[\w][a-zA-Z0-9_.-]*$/.test(url.username)) ||
    (url.protocol !== 'https:' && !loopback && !ssh && !allowFile) ||
    ((ssh || allowFile) && authMode !== 'none') ||
    /%0[ad]|%00|%2e|%2f|%5c/i.test(input)
  )
    throw Error('请使用 HTTPS 仓库、SSH 地址或本机 Git 文件仓库，凭据请单独填写。');
  return url.href.replace(/\/$/, '');
}
export function sourceSettings(value: unknown): SourceSettings {
  const data = record(value, fields);
  const { transport, authMode, enabled } = data;
  if (
    (transport !== 'auto' && transport !== 'https' && transport !== 'git-cli') ||
    (authMode !== 'none' && authMode !== 'token' && authMode !== 'git-credential') ||
    typeof enabled !== 'boolean'
  )
    throw Error('工具源访问方式无效。');
  const branch = stringField(data.branch || 'main', 200);
  if (
    !/^[\p{L}\p{N}_][\p{L}\p{N}./_-]*$/u.test(branch) ||
    branch.includes('..') ||
    branch.endsWith('.') ||
    branch.split('/').some((s) => !s || s.startsWith('.') || s.endsWith('.lock'))
  )
    throw Error('请输入有效的分支或标签。');
  const subdir = data.subdir === '' || data.subdir === undefined ? '' : safePath(data.subdir);
  if (subdir.split('/').some((s) => s.toLowerCase() === '.git'))
    throw Error('子目录不允许为 .git。');
  return {
    name: stringField(data.name, 100),
    branch,
    subdir,
    transport,
    authMode,
    enabled,
    repoUrl: repositoryAddress(data.repoUrl, transport, authMode),
  };
}
export function readSources(db: DatabaseSync): ToolSource[] {
  const rows = db
    .prepare(
      'SELECT s.*, EXISTS(SELECT 1 FROM tool_source_secrets t WHERE t.sourceId=s.id) AS hasToken FROM tool_sources s ORDER BY builtin DESC,createdAt,id',
    )
    .all();
  return rows.map((r) => {
    const id = sourceId(r.id);
    const settings = sourceSettings({
      ...Object.fromEntries(fields.map((f) => [f, r[f]])),
      enabled: !!r.enabled,
    });
    if (
      !!r.hasToken !== (settings.authMode === 'token') ||
      ![0, 1].includes(Number(r.enabled)) ||
      Number(r.builtin) !== Number(id === 'official') ||
      (r.lastSyncedAt !== null && !Number.isSafeInteger(r.lastSyncedAt)) ||
      !Number.isSafeInteger(r.createdAt) ||
      !Number.isSafeInteger(r.updatedAt)
    )
      throw Error('工具源配置与凭据不一致。');
    return {
      ...settings,
      id,
      builtin: !!r.builtin,
      hasToken: !!r.hasToken,
      lastSyncedAt: r.lastSyncedAt as number | null,
      lastError: r.lastError === null ? null : stringField(r.lastError, 500),
      registry:
        r.cachedRegistryJson === null
          ? undefined
          : readRegistry(Buffer.from(String(r.cachedRegistryJson))),
    };
  });
}

export class ToolSources {
  constructor(
    private store: Store,
    private vault: Vault,
    private request: typeof fetch,
    private executable = 'git',
  ) {}
  list() {
    return readSources(this.store.db);
  }
  get(id: string) {
    const source = this.list().find((s) => s.id === sourceId(id));
    if (!source) throw Error('工具源已删除，请刷新。');
    return source;
  }
  private draft(input: unknown) {
    const { id: rawId, token: rawToken, ...rest } = record(input, [...fields, 'id', 'token']);
    const settings = sourceSettings(rest);
    const current = rawId === undefined ? undefined : this.get(sourceId(rawId));
    const id = current?.id ?? randomUUID();
    const old = current?.hasToken ? this.vault.toolSourceToken(id) : undefined;
    let token: string | undefined;
    if (settings.authMode === 'token') {
      if (rawToken !== undefined && rawToken !== '') {
        token = stringField(rawToken, 8192);
        if (!/^[!-~]+$/.test(token)) throw Error('Token 不能包含空格或控制字符。');
      } else if (current?.repoUrl === settings.repoUrl) token = old;
      if (!token) throw Error('请重新填写此地址的 Token。');
    }
    return { settings, current, id, token };
  }
  async save(input: unknown, check = () => {}) {
    const { settings: s, current, id, token } = this.draft(input);
    const { db } = this.store;
    const sealed = token ? this.vault.sealToolSourceToken(id, token) : null;
    const keep =
      current &&
      ['repoUrl', 'branch', 'subdir', 'transport', 'authMode'].every(
        (key) => current[key as keyof SourceSettings] === s[key as keyof SourceSettings],
      );
    mutation(this.store, () => {
      const now = Date.now();
      db.prepare(
        'INSERT INTO tool_sources VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,repoUrl=excluded.repoUrl,branch=excluded.branch,subdir=excluded.subdir,transport=excluded.transport,authMode=excluded.authMode,enabled=excluded.enabled,updatedAt=excluded.updatedAt',
      ).run(
        id,
        s.name,
        s.repoUrl,
        s.branch,
        s.subdir,
        s.transport,
        s.authMode,
        Number(s.enabled),
        Number(current?.builtin ?? false),
        now,
        now,
      );
      if (!keep)
        db.prepare(
          'UPDATE tool_sources SET cachedRegistryJson=NULL,lastSyncedAt=NULL,lastError=NULL WHERE id=?',
        ).run(id);
      if (sealed)
        db.prepare(
          'INSERT INTO tool_source_secrets VALUES(?,?,?) ON CONFLICT(sourceId) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
        ).run(id, sealed, now);
      else db.prepare('DELETE FROM tool_source_secrets WHERE sourceId=?').run(id);
    });
    if (s.enabled) await this.refresh(id, check);
    return this.get(id);
  }
  private pending = new Set<AbortController>();
  cancelPrivate() {
    for (const request of this.pending) request.abort();
  }
  private async read(
    source: SourceSettings,
    id: string,
    token: string | undefined,
    file: string,
    limit: number,
    check: () => void,
  ) {
    const controller = new AbortController();
    if (token || source.authMode === 'git-credential') this.pending.add(controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    try {
      check();
      const options = { executable: this.executable, cwd: this.store.root, signal };
      const useGit = usesGit(source);
      let bytes: Buffer;
      if (useGit && !file.startsWith('https://'))
        bytes = await gitRead(source, id, file, limit, token, options);
      else {
        if (source.authMode === 'git-credential' && !file.startsWith('https://'))
          token = await credential(new URL(source.repoUrl), options);
        bytes = await directRead(this.request, source, file, limit, token, signal);
      }
      check();
      if (signal.aborted) throw new SourceError('拉取已取消或超时。');
      if (token && token.length >= 8 && bytes.includes(Buffer.from(token)))
        throw new SourceError('工具源返回了凭据内容，已拒绝缓存。');
      return { bytes, credential: token };
    } catch (error) {
      throw new SourceError(sourceMessage(error));
    } finally {
      this.pending.delete(controller);
    }
  }
  private async index(
    source: SourceSettings,
    id: string,
    token: string | undefined,
    check: () => void,
  ) {
    const { bytes, credential } = await this.read(
      source,
      id,
      token,
      'registry.json',
      registryLimit,
      check,
    );
    let registry;
    try {
      registry = readRegistry(bytes);
    } catch {
      throw new SourceError('工具源的 registry.json 无效，请检查索引格式和工具版本。');
    }
    // Validate the decoded index too. The source may have escaped characters in JSON.
    if (
      credential &&
      JSON.stringify(registry).includes(
        credential.length >= 8
          ? JSON.stringify(credential).slice(1, -1)
          : JSON.stringify(credential),
      )
    )
      throw new SourceError('工具源返回了凭据内容，已拒绝缓存。');
    return registry;
  }
  async test(input: unknown, check = () => {}) {
    const { settings, token, id } = this.draft(input);
    return (await this.index(settings, id, token, check)).tools.length;
  }
  async refresh(id: string, check = () => {}) {
    const source = this.get(id);
    if (!source.enabled) throw Error('工具源已停用。');
    const token = source.hasToken ? this.vault.toolSourceToken(id) : undefined;
    const { store } = this;
    const updated = () =>
      store.db.prepare('SELECT updatedAt FROM tool_sources WHERE id=?').get(id)?.updatedAt;
    const previous = updated();
    let registry, error;
    try {
      registry = await this.index(source, id, token, check);
    } catch (e) {
      error = sourceMessage(e);
    }
    check();
    if (previous !== updated()) throw Error('工具源已变化，请重新刷新。');
    if (registry)
      store.db
        .prepare(
          'UPDATE tool_sources SET cachedRegistryJson=?,lastSyncedAt=?,lastError=NULL WHERE id=?',
        )
        .run(JSON.stringify(registry), Date.now(), id);
    else
      store.db
        .prepare('UPDATE tool_sources SET lastError=? WHERE id=?')
        .run(error ?? '同步失败。', id);
    return this.get(id);
  }
  async download(id: string, toolId: string, hash: string, check = () => {}) {
    const source = this.get(id),
      entry = source.registry?.tools.find((t) => t.id === toolId);
    if (!source.enabled || !entry || entry.sha256 !== hash)
      throw Error('索引已更新或源不可用，请重新选择工具。');
    const token = source.hasToken ? this.vault.toolSourceToken(id) : undefined;
    const { bytes, credential } = await this.read(
      source,
      id,
      token,
      entry.package,
      entry.size,
      check,
    );
    const pkg = await verifyDownload(entry, bytes);
    if (
      credential &&
      credential.length >= 8 &&
      [...pkg.files.values()].some((data) => data.includes(Buffer.from(credential)))
    )
      throw new SourceError('工具包包含凭据内容，已拒绝安装。');
    check();
    if (this.get(id).registry?.tools.find((t) => t.id === toolId)?.sha256 !== hash)
      throw Error('索引已更新，请重新确认。');
    return pkg;
  }
  remove(id: string) {
    const source = this.get(id);
    if (source.builtin) throw Error('官方源可停用或修改。');
    if (source.hasToken) this.vault.toolSourceToken(id);
    mutation(this.store, () => {
      this.store.db.prepare('DELETE FROM tool_sources WHERE id=?').run(id);
    });
  }
}
