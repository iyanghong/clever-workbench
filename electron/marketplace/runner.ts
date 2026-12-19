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
    this.running++;
    let frame: { token: string; url: string } | undefined, win: BrowserWindow | undefined;
    try {
      frame = await this.sandbox.open(action.providerId);
      ctx.check();
      const target = new BrowserWindow({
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
      guardToolFrames(contents);
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      contents.on('will-navigate', (event) => event.preventDefault());
      const source = frame;
      return await new Promise<unknown>((resolve, reject) => {
        const abort = () => reject(ctx.signal.reason);
        ctx.signal.addEventListener('abort', abort, { once: true });
        target.once('closed', () => {
          ctx.signal.removeEventListener('abort', abort);
          reject(Error('无头执行窗口已关闭。'));
        });
        contents.once('render-process-gone', () => reject(Error('工具运行异常，已终止。')));
        contents.ipc.handle('run-call', (event, method, args) => {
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
        contents.ipc.on('run-complete', (event, value, error) => {
          if (event.sender !== contents || event.senderFrame !== contents.mainFrame) return;
          if (error)
            return reject(
              Error(typeof error === 'string' ? error.slice(0, 500) : '外部工具执行失败。'),
            );
          resolve(value);
        });
        void target
          .loadFile(this.file)
          .then(() => {
            ctx.check();
            contents.send('run-action', { ...source, name: action.name, input });
          })
          .catch(() => reject(Error('无法加载无头执行环境。')));
      });
    } finally {
      this.running--;
      if (frame) this.sandbox.close(frame.token);
      if (win && !win.isDestroyed()) win.destroy();
    }
  }
}
