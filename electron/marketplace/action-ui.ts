import { randomUUID } from 'node:crypto';
import type {
  ActionDescriptor,
  ActionDestination,
  ActionInput,
  ActionMessage,
} from '../../src/marketplace-types';
import type { ActionContext, Caller } from './actions';

type Prompt = Extract<ActionMessage, { kind: 'confirm' | 'navigate' }>;
type Launch = { id: string; caller: Caller; input: ActionInput; expires: number };
export class ActionUI {
  private current?: { token: string; finish: (yes: boolean, error?: string) => void };
  private tickets = new Map<string, Launch>();
  constructor(private send: (message: ActionMessage) => void) {}
  reset() {
    this.tickets.clear();
    this.current?.finish(false, '动作已取消。');
  }
  respond(token: string, approved: boolean, error?: string) {
    if (token === this.current?.token && typeof approved === 'boolean')
      this.current?.finish(approved, typeof error === 'string' ? error.slice(0, 256) : undefined);
  }
  private request(message: Prompt, ctx: ActionContext) {
    ctx.check();
    if (this.current) throw Error('请等待上一个工作台请求完成。');
    return new Promise<void>((resolve, reject) => {
      const { token } = message;
      const cancel = () => finish(false, ctx.signal.reason?.message ?? '动作已取消。');
      const finish = (yes: boolean, error?: string) => {
        if (this.current?.token !== token) return;
        this.current = undefined;
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', cancel);
        if (yes) return resolve();
        reject(Error(error || '已取消操作。'));
        try {
          this.send({ token, kind: 'cancel' });
        } catch {
          /* The main window is closing. */
        }
      };
      const timer = setTimeout(() => finish(false, '工作台请求已过期。'), 120000);
      this.current = { token, finish };
      ctx.signal.addEventListener('abort', cancel, { once: true });
      try {
        this.send(message);
      } catch {
        finish(false, '主窗口已关闭。');
      }
    });
  }
  async navigate(destination: ActionDestination, ctx: ActionContext) {
    await this.request({ kind: 'navigate', token: randomUUID(), destination }, ctx);
    return { opened: true };
  }
  confirm(
    details: Omit<Extract<Prompt, { kind: 'confirm' }>, 'token' | 'kind'>,
    ctx: ActionContext,
  ) {
    return this.request({ kind: 'confirm', token: randomUUID(), ...details }, ctx);
  }
  changed(module: 'tasks' | 'documents') {
    this.send({ kind: 'refresh', token: randomUUID(), module });
  }
  async open(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    const destination: ActionDestination = { module: 'tools', objectId: action.providerId };
    if (action.provider === 'builtin-tool')
      return this.navigate({ ...destination, toolLaunch: input }, ctx);
    // The recipient can redeem this once. The invoking tool never receives its value.
    const launchTicket = randomUUID();
    for (const [token, launch] of this.tickets)
      if (launch.expires <= Date.now()) this.tickets.delete(token);
    if (this.tickets.size >= 16) throw Error('待打开的工具过多，请稍后再试。');
    this.tickets.set(launchTicket, {
      id: action.providerId,
      caller: ctx.caller,
      input,
      expires: Date.now() + 30000,
    });
    try {
      return await this.navigate({ ...destination, launchTicket }, ctx);
    } catch (error) {
      this.tickets.delete(launchTicket);
      throw error;
    }
  }
  consume(id: string, token: string) {
    const launch = this.tickets.get(token);
    this.tickets.delete(token);
    if (launch?.id !== id || launch.expires < Date.now()) throw Error('工具打开请求已失效。');
    return launch;
  }
}
