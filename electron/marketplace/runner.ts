import { BrowserWindow, session, type Session } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ActionContext } from './actions';
import type { ActionDescriptor, ActionInput } from '../../src/marketplace-types';
import type { ToolRepository } from './repository';
import { guardToolFrames, Sandbox, toolScheme } from './sandbox';
import { list, stringField } from './validation';

export class ExternalRunner {
  private readonly sandbox: Sandbox;
  private partition?: Session;
  private running = 0;
  private epoch = 0;
  private windows = new Set<BrowserWindow>();
  private idle = new Map<BrowserWindow, { key: string; timer: NodeJS.Timeout }>();
  reset() {
    this.epoch++;
    for (const slot of this.idle.values()) clearTimeout(slot.timer);
    this.idle.clear();
    for (const w of this.windows) if (!w.isDestroyed()) w.destroy();
    this.windows.clear();
  }
  private release(w: BrowserWindow, key: string) {
    this.idle.set(w, {
      key,
      timer: setTimeout(() => {
        if (!w.isDestroyed()) w.destroy();
      }, 30000).unref(),
    });
  }
  private take(key: string) {
    for (const [w, slot] of this.idle)
      if (slot.key === key && !w.isDestroyed()) {
        this.idle.delete(w);
        clearTimeout(slot.timer);
        return w;
      }
    if (this.windows.size >= 4) this.idle.keys().next().value?.destroy();
  }
  private readonly file: string;
  constructor(
    private repo: ToolRepository,
    private resources: string,
  ) {
    this.sandbox = new Sandbox(repo, resources, true);
    this.file = path.join(resources, 'tool-runner.html');
  }
  private isolatedSession() {
    if (this.partition) return this.partition;
    const partition = session.fromPartition('cwb-headless', { cache: false });
    partition.protocol.handle(toolScheme, (request) => this.sandbox.respond(request));
    const shell = pathToFileURL(this.file).href;
    partition.webRequest.onBeforeRequest((details, respond) => {
      const { url } = details;
      const allowed =
        details.resourceType === 'mainFrame'
          ? url === shell
          : url.startsWith(toolScheme + '://') ||
            url.startsWith('data:') ||
            url.startsWith('blob:');
      respond({ cancel: !allowed });
    });
    partition.setPermissionRequestHandler((_w, _p, reply) => reply(false));
    partition.setPermissionCheckHandler(() => false);
    partition.on('will-download', (event) => event.preventDefault());
    this.partition = partition;
    return partition;
  }
  async run(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    if (this.running >= 4) throw Error('同时执行的外部动作过多，请稍后重试。');
    const epoch = this.epoch,
      key = action.providerId + ':' + this.repo.get(action.providerId).packageHash;
    this.running++;
    let reusable = false;
    let cleanup = () => {};
    let frame: { token: string; url: string } | undefined, win: BrowserWindow | undefined;
    try {
      frame = await this.sandbox.open(action.providerId);
      ctx.check();
      if (epoch !== this.epoch) throw Error('工具已关闭。');
      const cached = this.take(key);
      const target =
        cached ??
        new BrowserWindow({
          show: false,
          focusable: false,
          skipTaskbar: true,
          webPreferences: {
            preload: path.join(this.resources, 'runner-preload.cjs'),
            session: this.isolatedSession(),
            sandbox: true,
            nodeIntegration: false,
            contextIsolation: true,
            webSecurity: true,
            backgroundThrottling: false,
            devTools: false,
            disableDialogs: true,
            webviewTag: false,
          },
        });
      win = target;
      const contents = target.webContents;
      if (!cached) {
        this.windows.add(target);
        target.once('closed', () => {
          this.windows.delete(target);
          clearTimeout(this.idle.get(target)?.timer);
          this.idle.delete(target);
        });
        guardToolFrames(contents);
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.on('will-navigate', (event) => event.preventDefault());
      }
      const source = frame;
      return await new Promise<unknown>((resolve, reject) => {
        const abort = () => reject(ctx.signal.reason);
        ctx.signal.addEventListener('abort', abort, { once: true });
        const closed = () => reject(Error('无头执行窗口已关闭，本次操作已取消。'));
        const failed = () => reject(Error('工具运行异常，已终止。'));
        target.once('closed', closed);
        contents.once('render-process-gone', failed);
        cleanup = () => {
          ctx.signal.removeEventListener('abort', abort);
          target.off('closed', closed);
          if (!target.isDestroyed()) {
            contents.off('render-process-gone', failed);
            contents.ipc.removeHandler('run-call');
            contents.ipc.removeAllListeners('run-complete');
          }
        };
        contents.ipc.handle('run-call', (event, token, method, args) => {
          if (token !== source.token) throw Error('工具调用已失效。');
          if (event.sender !== contents || event.senderFrame !== contents.mainFrame)
            throw Error('动作来源无效。');
          ctx.check();
          this.sandbox.current(source.token);
          const params = list(args, 8),
            op = stringField(method, 100);
          if (op === 'actions.invoke') return ctx.invoke(stringField(params[0], 180), params[1]);
          if (op.startsWith('storage.'))
            return this.repo.storage(action.providerId, op.slice(8), params);
          throw Error('不支持此无头接口。');
        });
        contents.ipc.on('run-complete', (event, token, value, error) => {
          if (source.token !== token) return;
          if (event.sender !== contents || event.senderFrame !== contents.mainFrame) return;
          if (error)
            return reject(
              Error(typeof error === 'string' ? error.slice(0, 500) : '外部工具执行失败。'),
            );
          reusable = true;
          resolve(value);
        });
        void (cached ? Promise.resolve() : target.loadFile(this.file))
          .then(() => {
            ctx.check();
            contents.send('run-action', { ...source, name: action.name, input });
          })
          .catch(() => reject(Error('无法加载无头执行环境。')));
      });
    } finally {
      cleanup();
      this.running--;
      if (frame) this.sandbox.close(frame.token);
      if (win && !win.isDestroyed()) {
        if (reusable && epoch === this.epoch && !ctx.signal.aborted) this.release(win, key);
        else win.destroy();
      }
    }
  }
}
