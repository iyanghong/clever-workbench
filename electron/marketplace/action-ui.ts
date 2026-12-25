import { randomUUID } from 'node:crypto';
import type {
  ActionDescriptor,
  ActionDestination,
  ActionInput,
  ActionMessage,
} from '../../src/marketplace-types';
import type { AgentDiffLine } from '../../src/agent-types';
import type { ActionContext, Caller } from './actions';

type Prompt = Extract<ActionMessage, { kind: 'confirm' | 'navigate' }>;
type Launch = { id: string; caller: Caller; input: ActionInput; expires: number };
export type ConfirmDetails = Omit<Extract<Prompt, { kind: 'confirm' }>, 'token' | 'kind'> & {
  actionId?: string;
  noteExtension?: string;
  noteTarget?: import('../../src/knowledge-types').NoteTarget;
  selectNoteTarget?: (
    target: import('../../src/knowledge-types').NoteTarget,
  ) => import('../../src/knowledge-types').NoteTarget;
  diffLines?: AgentDiffLine[];
};
export type AgentUiHandler = {
  confirm(details: ConfirmDetails, ctx: ActionContext): Promise<void>;
  queueUi(
    card: {
      actionId: string;
      title: string;
      description?: string;
      destination: ActionDestination;
    },
    ctx: ActionContext,
  ): void;
};
export class ActionUI {
  private waiting = new Set<{ start: () => void; cancel: () => void }>();
  private current?: { token: string; finish: (yes: boolean, error?: string) => void };
  private tickets = new Map<string, Launch>();
  private agentHandlers = new Map<string, AgentUiHandler>();
  private changeListeners = new Set<
    (module: 'tasks' | 'documents' | 'ledger', objectId?: string) => void
  >();
  constructor(private send: (message: ActionMessage) => void) {}
  onChanged(listener: (module: 'tasks' | 'documents' | 'ledger', objectId?: string) => void) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }
  setAgentHandler(agentId: string, handler: AgentUiHandler | null) {
    if (handler) this.agentHandlers.set(agentId, handler);
    else this.agentHandlers.delete(agentId);
  }
  private handlerFor(ctx: ActionContext): AgentUiHandler | undefined {
    const actors = [...ctx.caller.parents, ctx.caller];
    for (const actor of actors) {
      if (actor.kind === 'agent') {
        const handler = this.agentHandlers.get(actor.id);
        if (handler) return handler;
      }
    }
    return undefined;
  }
  reset() {
    for (const pending of this.waiting) pending.cancel();
    this.tickets.clear();
    this.current?.finish(false, '动作已取消。');
  }
  respond(token: string, approved: boolean, error?: string) {
    if (token === this.current?.token && typeof approved === 'boolean')
      this.current?.finish(approved, typeof error === 'string' ? error.slice(0, 256) : undefined);
  }
  private request(message: Prompt, ctx: ActionContext) {
    ctx.check();
    const mcp = [...ctx.caller.parents, ctx.caller].some(
      (a) => a.kind === 'agent' && a.id === 'workbench-mcp',
    );
    if (this.current && !mcp) throw Error('请等待上一个工作台请求完成。');
    if (this.waiting.size >= 24) throw Error('审批队列已满。');
    return new Promise<void>((resolve, reject) => {
      const { token } = message;
      const cancel = () => finish(false, '操作已取消。');
      const finish = (yes: boolean, error?: string) => {
        const showing = this.current?.token === token;
        if (!this.waiting.delete(entry) && !showing) return;
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', cancel);
        if (showing) {
          this.current = undefined;
          if (!yes)
            try {
              this.send({ token, kind: 'cancel' });
            } catch {}
          queueMicrotask(() => {
            if (!this.current) this.waiting.values().next().value?.start();
          });
        }
        if (yes) resolve();
        else reject(Error(error || '已取消操作。'));
      };
      const start = () => {
        if (!this.waiting.delete(entry)) return;
        this.current = { token, finish };
        try {
          ctx.check();
          this.send(message.kind === 'confirm' && mcp ? { ...message, mcp: true } : message);
        } catch {
          cancel();
        }
      };
      const entry = { start, cancel };
      const timer = setTimeout(() => finish(false, '工作台请求已过期。'), mcp ? 300000 : 120000);
      this.waiting.add(entry);
      ctx.signal.addEventListener('abort', cancel, { once: true });
      if (!this.current) this.waiting.values().next().value?.start();
    });
  }
  reviewLedger(systemId: string, jobId: string, count: number, ctx: ActionContext) {
    const handler = this.handlerFor(ctx);
    if (!handler) throw Error('请在工作台 Agent 中发起导入。');
    handler.queueUi(
      {
        actionId: 'host.ledger.draft',
        title: '台账导入草稿',
        description:
          (count ? count + ' 条候选' : '来源已送入本机预检') + ' · 仅本次有效，校对后才可保存',
        destination: {
          module: 'ledger',
          objectId: systemId,
          section: 'knowledge-import',
          launchTicket: jobId,
        },
      },
      ctx,
    );
  }
  async navigate(destination: ActionDestination, ctx: ActionContext) {
    const agentHandler = this.handlerFor(ctx);
    if (agentHandler) {
      const labels: Record<ActionDestination['module'], string> = {
        home: '工作台首页',
        tools: '工具目录',
        tasks: '工作任务',
        documents: '技术文档',
        ledger: '技术台账',
      };
      agentHandler.queueUi(
        {
          actionId: 'host.ui.navigate',
          title: `前往${labels[destination.module]}`,
          destination,
        },
        ctx,
      );
      return { opened: false };
    }
    await this.request({ kind: 'navigate', token: randomUUID(), destination }, ctx);
    return { opened: true };
  }
  confirm(details: ConfirmDetails, ctx: ActionContext) {
    if (ctx.intercept) {
      ctx.check();
      return Promise.resolve(ctx.intercept(details));
    }
    const agentHandler = this.handlerFor(ctx);
    if (agentHandler) {
      return ctx.suspendTimeout
        ? ctx.suspendTimeout(() => agentHandler.confirm(details, ctx))
        : agentHandler.confirm(details, ctx);
    }
    const {
      actionId: _omit,
      diffLines: _omitDiff,
      noteExtension: _ext,
      noteTarget: _target,
      selectNoteTarget: _select,
      ...wire
    } = details;
    const ask = () => this.request({ kind: 'confirm', token: randomUUID(), ...wire }, ctx);
    return ctx.suspendTimeout ? ctx.suspendTimeout(ask) : ask();
  }
  changed(module: 'tasks' | 'documents' | 'ledger', objectId?: string) {
    this.send({ kind: 'refresh', token: randomUUID(), module, ...(objectId ? { objectId } : {}) });
    for (const listener of this.changeListeners) listener(module, objectId);
  }
  async open(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    const destination: ActionDestination = { module: 'tools', objectId: action.providerId };
    const agentHandler = this.handlerFor(ctx);
    if (agentHandler) {
      agentHandler.queueUi(
        {
          actionId: action.id,
          title: action.title,
          description: action.description,
          destination: { ...destination, toolLaunch: input },
        },
        ctx,
      );
      return { opened: false };
    }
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
