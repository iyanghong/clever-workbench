import { app, dialog, protocol, session, type BrowserWindow } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fetchUpdate as fetchOneHop } from '../update-fetch';
import { ToolSources } from './sources';
import type { Vault } from '../vault';
import type { Store } from '../store';
import type { SecretClipboard } from '../secret-clipboard';
import {
  compareVersions,
  type InstallItem,
  type InstallPreview,
  type InstallResult,
  type ToolSourceRef,
} from '../../src/marketplace-types';
import {
  inspectToolPackage,
  packageLimit,
  bundleLimit,
  inspectBundle,
  createBundle,
  type PackageEntry,
} from './package';
import { ToolRepository, builtin, readLimited } from './repository';
import { restrictToolRequests, Sandbox, toolScheme } from './sandbox';
import { NativeCapabilities } from './capabilities';
import { ActionBroker, ActionRegistry, hostCaller } from './actions';
import { ActionUI } from './action-ui';
import { ExternalRunner } from './runner';
import { HostActions } from './host-actions';
import { builtinRunner, markdownParser } from './builtin-runner';
import { list, stringField, uniqueStrings } from './validation';

type Dependencies = {
  store: Store;
  vault: Vault;
  flush: () => Promise<void>;
  resources: string;
  window: () => BrowserWindow;
  clipboard: SecretClipboard;
  guard: (generation: string) => void;
  backupBusy: () => boolean;
  onToolUninstalled?: (id: string) => void;
};
type Register = (channel: string, handler: (...args: any[]) => unknown) => void;
type PendingImport = {
  preview: InstallPreview;
  packages: Map<string, Buffer>;
  source?: ToolSourceRef;
  generation: string;
  previous: Map<string, string | undefined>;
};

export class ToolMarketplace {
  readonly runner: ExternalRunner;
  private active = 0;
  private acting = new Set<Promise<unknown>>();
  private changing = false;
  private pending?: PendingImport;
  readonly registry = new ActionRegistry();
  readonly broker: ActionBroker;
  readonly ui: ActionUI;
  readonly hostActions: HostActions;
  private epoch = 0;
  readonly repo: ToolRepository;
  readonly sources: ToolSources;
  readonly sandbox: Sandbox;
  private readonly native: NativeCapabilities;
  get busy() {
    return this.active > 0;
  }
  constructor(
    private options: Dependencies,
    register: Register,
  ) {
    this.repo = new ToolRepository(options.store, (id) => this.changed(id));
    this.sources = new ToolSources(options.store, options.vault, fetchOneHop);
    this.sandbox = new Sandbox(this.repo, options.resources);
    this.native = new NativeCapabilities(
      options.window,
      options.clipboard,
      app.getPath('userData'),
    );
    this.ui = new ActionUI((msg) => {
      const win = options.window();
      if (msg.kind === 'confirm' && msg.mcp) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.moveTop();
        win.focus();
      }
      win.webContents.send('action-request', msg);
    });
    this.registry.replaceTools(this.repo.installed());
    const host = new HostActions(
      options.store,
      this.registry,
      this.ui,
      markdownParser(options.resources),
    );
    this.hostActions = host;
    const runner = (this.runner = new ExternalRunner(this.repo, options.resources));
    this.broker = new ActionBroker({
      registry: this.registry,
      generation: () => options.store.generation,
      guard: options.guard,
      open: (action, input, ctx) => this.ui.open(action, input, ctx),
      builtin: builtinRunner(options.resources),
      host: (action, input, ctx) => host.execute(action, input, ctx),
      external: (action, input, ctx) => runner.run(action, input, ctx),
    });
    register('action-respond', (token, yes, error) => this.ui.respond(token, yes, error));
    register('action-list', (filter) => this.broker.list(hostCaller, filter));
    register('action-invoke', (id, input) =>
      this.action(this.track(() => this.broker.invoke(hostCaller, id, input))),
    );
    protocol.handle(toolScheme, (request) => this.sandbox.respond(request));
    restrictToolRequests(session.defaultSession);
    register('marketplace-state', () => ({
      appVersion: app.getVersion(),
      installed: this.repo.installed(),
      sources: this.sources.list(),
    }));
    register('marketplace-builtin-manifest', async (id) => {
      const pkg = await this.builtinPackage(id);
      return pkg.manifest;
    });
    register('marketplace-source-save', (draft) =>
      this.track((check) => this.sources.save(draft, check), true),
    );
    register('marketplace-source-test', (draft) =>
      this.track((check) => this.sources.test(draft, check)),
    );
    register('marketplace-source-remove', (id) =>
      this.track(async () => this.sources.remove(id), true),
    );
    register('marketplace-source-refresh', (id) =>
      this.track((check) => this.sources.refresh(id, check)),
    );
    register('marketplace-download', (sourceId, id, hash) =>
      this.track(async (check) => {
        const source = this.sources.get(sourceId),
          pkg = await this.sources.download(sourceId, id, hash, check);
        const item = source.registry?.tools.find((tool) => tool.id === id);
        const preview = await this.preview(pkg.bytes, check, { id: source.id, name: source.name });
        preview.items[0].changelog = item?.changelog;
        return preview;
      }),
    );
    register('marketplace-import', () =>
      this.track(async (check) => {
        const selected = await dialog.showOpenDialog(options.window(), {
          title: '导入工具',
          filters: [{ name: '工作台工具包', extensions: ['cwbtool', 'cwbtools'] }],
          properties: ['openFile'],
        });
        check();
        if (selected.canceled || selected.filePaths.length !== 1) return null;
        const bundle = path.extname(selected.filePaths[0]).toLowerCase() === '.cwbtools';
        const bytes = await readLimited(selected.filePaths[0], bundle ? bundleLimit : packageLimit);
        if (bundle) return this.prepare(await inspectBundle(bytes, app.getVersion()), true, check);
        return this.preview(bytes, check);
      }),
    );
    register('marketplace-export', (ids, bundle) =>
      this.track((check) => this.export(uniqueStrings(ids, 50, 64), bundle, check)),
    );
    register('marketplace-uninstall', (id, hash) =>
      this.track(async (check) => {
        await this.repo.uninstall(id, hash, check);
        this.options.onToolUninstalled?.(stringField(id, 64));
      }, true),
    );
    register('marketplace-install', (token, ids) =>
      this.track((check) => this.install(token, ids, check), true),
    );
    register('marketplace-discard', (token) => {
      if (this.pending?.preview.token === token) this.pending = undefined;
    });
    register('sandbox-open', (id, ticket) =>
      this.track(async (check) => {
        const launch = ticket === undefined ? undefined : this.ui.consume(id, ticket);
        const caller = launch?.caller ?? this.broker.caller(id);
        const session = await this.sandbox.open(id, launch?.input, caller);
        try {
          check();
          this.broker.list(caller);
          return session;
        } catch (e) {
          this.sandbox.close(session.token);
          throw e;
        }
      }),
    );
    register('sandbox-close', (token) => this.sandbox.close(token));
    register('sandbox-call', (token, method, args) => {
      const pending = this.track((check) =>
        this.call(token, stringField(method, 100), list(args, 8), check),
      );
      return method === 'actions.invoke' ? this.action(pending) : pending;
    });
  }
  private async action(pending: Promise<unknown>) {
    this.acting.add(pending);
    try {
      return await pending;
    } finally {
      this.acting.delete(pending);
    }
  }
  async cancelActions() {
    this.broker.cancel();
    await Promise.allSettled([...this.acting]);
  }
  private async track<T>(fn: (check: () => void) => Promise<T>, change = false) {
    const generation = this.options.store.generation,
      epoch = this.epoch;
    const check = () => {
      if (this.epoch !== epoch) throw Error('工作台已重新加载，请重试。');
      this.options.guard(generation);
      if (change && this.options.backupBusy()) throw Error('请等待备份完成后再修改工具。');
    };
    check();
    if (this.changing && change) throw Error('正在修改工具，请稍后重试。');
    if (change) this.changing = true;
    this.active++;
    try {
      return await fn(check);
    } finally {
      this.active--;
      if (change) this.changing = false;
    }
  }
  private async preview(bytes: Buffer, check: () => void, source?: ToolSourceRef) {
    const { manifest, hash } = await inspectToolPackage(bytes, app.getVersion());
    return this.prepare(
      [
        {
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          manifest,
          sha256: hash,
          size: bytes.length,
          bytes,
        },
      ],
      false,
      check,
      source,
    );
  }
  private prepare(
    entries: PackageEntry[],
    bundle: boolean,
    check: () => void,
    source?: ToolSourceRef,
  ) {
    check();
    const packages = new Map<string, Buffer>(),
      previous = new Map<string, string | undefined>();
    const items = entries.map(({ bytes, ...info }): InstallItem => {
      const { id, version } = info;
      if (!info.manifest || !bytes) return { ...info, kind: 'invalid' };
      if (builtin(id)) {
        if (!bundle) throw Error('该工具已内置，不能覆盖。');
        return { ...info, kind: 'builtin-skip' };
      }
      const current = this.repo.find(id),
        order = current ? compareVersions(version, current.version) : 0;
      packages.set(id, bytes);
      previous.set(id, current?.packageHash);
      return {
        ...info,
        previous: current?.version,
        previousPermissions: current?.permissions,
        kind: !current ? 'install' : order > 0 ? 'upgrade' : order < 0 ? 'downgrade' : 'reinstall',
      };
    });
    const preview = {
      token: randomUUID(),
      sourceName: source?.name ?? '本地导入',
      items,
      bundle,
      verified: !!source,
    };
    this.pending = { preview, packages, source, previous, generation: this.repo.store.generation };
    return preview;
  }
  private async builtinPackage(id: string) {
    if (!builtin(id) || id === 'zip-text') throw Error('此工具没有可导出的离线包。');
    const data = await readLimited(
      path.join(this.options.resources, 'builtin-tool-packages', id + '.cwbtool'),
      packageLimit,
    );
    const pkg = await inspectToolPackage(data, app.getVersion());
    if (pkg.manifest.id !== id) throw Error('工具包与目录不一致。');
    return pkg;
  }
  private async export(ids: string[], bundle: boolean, check: () => void) {
    if (
      typeof bundle !== 'boolean' ||
      !ids.length ||
      (!bundle && ids.length !== 1) ||
      ids.includes('zip-text')
    )
      throw Error('请选择可导出的纯前端工具。');
    await this.options.flush();
    check();
    const packages: Buffer[] = [];
    let total = 0,
      filename = '';
    for (const id of ids) {
      const { manifest, bytes: data } = builtin(id)
        ? await this.builtinPackage(id)
        : await inspectToolPackage(await this.repo.packageBytes(id));
      if ((total += data.length) > bundleLimit) throw Error('合集超过 200 MB，请分批导出。');
      if (manifest.id !== id) throw Error('工具包与目录不一致。');
      filename = manifest.id + '-' + manifest.version + '.cwbtool';
      packages.push(data);
    }
    check();
    const ext = bundle ? 'cwbtools' : 'cwbtool';
    const selection = await dialog.showSaveDialog(this.options.window(), {
      title: bundle ? '导出工具合集' : '导出工具包',
      defaultPath: bundle ? '我的工具.cwbtools' : filename,
      filters: [{ name: '工作台工具包', extensions: [ext] }],
    });
    if (selection.canceled || !selection.filePath) return false;
    const data = bundle ? await createBundle(packages) : packages[0];
    check();
    const target = selection.filePath;
    await this.native.outsideData(target);
    const temporary = target + '.' + randomUUID() + '.tmp';
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      check();
      await fs.rename(temporary, target);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    return true;
  }
  private async install(token: unknown, ids: unknown, check: () => void) {
    const pending = this.pending,
      selected = uniqueStrings(ids, 50, 64);
    if (
      !pending ||
      pending.preview.token !== token ||
      pending.generation !== this.repo.store.generation ||
      !selected.length ||
      selected.some((id) => !pending.packages.has(id))
    )
      throw Error('导入确认已失效，请重新选择。');
    this.pending = undefined;
    const results: InstallResult[] = [];
    for (const id of selected) {
      const item = pending.preview.items.find((item) => item.id === id)!;
      try {
        check();
        if (pending.source) {
          const source = this.sources.get(pending.source.id);
          if (
            !source.enabled ||
            source.registry?.tools.find((tool) => tool.id === id)?.sha256 !== item.sha256
          )
            throw Error('工具源已变更，请重新选择。');
        }
        const pkg = await inspectToolPackage(pending.packages.get(id)!, app.getVersion());
        if (
          pkg.hash !== item.sha256 ||
          pending.previous.get(id) !== this.repo.find(id)?.packageHash
        )
          throw Error('工具信息有变化，请重新确认。');
        await this.repo.install(pkg, pending.source, check);
        results.push({ id, name: item.name });
      } catch (error) {
        results.push({
          id,
          name: item.name,
          error: error instanceof Error ? error.message : '安装失败。',
        });
      }
    }
    return results;
  }
  private async call(token: string, method: string, args: unknown[], guard: () => void) {
    const check = () => {
      guard();
      this.sandbox.current(token);
    };
    const { tool, caller, lifetime } = this.sandbox.current(token);
    if (!caller) throw Error('工具会话无效。');
    if (method === 'actions.list') return this.broker.list(caller, args[0]);
    if (method === 'actions.invoke')
      return this.broker.invoke(caller, stringField(args[0], 180), args[1], lifetime.signal);
    const [scope, key, extra] = method.split('.');
    if (!key || extra !== undefined) throw Error('工具请求格式无效。');
    if (scope === 'storage') return this.repo.storage(tool.id, key, args);
    const permission =
      scope === 'clipboard'
        ? 'clipboard'
        : scope === 'files'
          ? key.startsWith('open')
            ? 'file-read'
            : 'file-write'
          : null;
    if (!permission) throw Error('工具未声明此权限。');
    this.broker.requireCapability(caller, permission);
    return this.native.invoke(tool.name, method, args, check);
  }
  private changed(id: string) {
    this.broker.cancel(id);
    this.runner.reset();
    this.sandbox.reset(id);
    this.registry.replaceTools(this.repo.installed());
  }
  reset() {
    this.epoch++;
    this.sources.cancelPrivate();
    this.pending = undefined;
    this.sandbox.reset();
    this.broker.cancel();
    this.runner.reset();
    this.ui.reset();
    this.registry.replaceTools(this.repo.installed());
  }
}
