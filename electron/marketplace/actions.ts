import type {
  ActionDescriptor,
  ActionInput,
  ActionProvider,
  InstalledTool,
  ToolAction,
} from '../../src/marketplace-types';
import { builtinActions } from '../tools/actions.generated';
import { record, stringField, validateActionData } from './validation';

type Principal = { kind: ActionProvider | 'agent'; id: string; hash?: string };
export type Caller = Principal & { chain: string[]; parents: Principal[] };
export const hostCaller: Caller = { kind: 'host', id: 'workbench', chain: [], parents: [] };

function descriptor(
  provider: ActionProvider,
  providerId: string,
  action: ToolAction,
  permission?: string,
): ActionDescriptor {
  const id = [provider === 'host' ? 'host' : 'tool', providerId, action.name].join('.');
  return {
    ...action,
    id,
    provider,
    providerId,
    requiredPermission: permission ?? id.replaceAll('.', ':'),
  };
}
export class ActionRegistry {
  private readonly entries = new Map<string, ActionDescriptor>();
  private providers = new Map<string, InstalledTool>();
  constructor() {
    for (const tool of builtinActions)
      for (const action of tool.actions) this.add(descriptor('builtin-tool', tool.id, action));
  }
  addHost(domain: string, permission: string, action: ToolAction) {
    this.add(descriptor('host', domain, action, permission));
  }
  private add(entry: ActionDescriptor) {
    if (this.entries.has(entry.id)) throw Error('动作 ID 重复。');
    this.entries.set(entry.id, entry);
  }
  replaceTools(tools: InstalledTool[]) {
    for (const [id, entry] of this.entries)
      if (entry.provider === 'external-tool') this.entries.delete(id);
    this.providers = new Map(tools.map((t) => [t.id, t]));
    for (const tool of tools)
      for (const action of tool.actions) this.add(descriptor('external-tool', tool.id, action));
  }
  tool(id: string) {
    const provider = this.providers.get(id);
    if (!provider) throw Error('工具尚未安装或已卸载。');
    return provider;
  }
  all() {
    return [...this.entries.values()];
  }
  get(id: string) {
    const entry = this.entries.get(stringField(id, 180));
    if (!entry) throw Error('动作不存在或提供它的工具已卸载。');
    return entry;
  }
}

export interface ActionContext {
  review?: {
    input: ActionInput;
    preview: (edits: ActionInput) => Promise<import('./action-ui').ConfirmDetails>;
    edits?: ActionInput;
    target?: import('../../src/knowledge-types').NoteTarget;
  };
  intercept?: (details: import('./action-ui').ConfirmDetails) => void | Promise<void>;
  // Created in the main process. No caller identity, depth or permissions come from an input payload.
  caller: Caller;
  signal: AbortSignal;
  check: () => void;
  invoke: (id: string, input: unknown) => Promise<unknown>;
  suspendTimeout?: <T>(fn: () => Promise<T>) => Promise<T>;
}
export type ExecuteAction = (
  action: ActionDescriptor,
  input: ActionInput,
  ctx: ActionContext,
) => unknown;
type Dependencies = {
  registry: ActionRegistry;
  generation: () => string;
  guard: (generation: string) => void;
  builtin?: ExecuteAction;
  open: ExecuteAction;
  external: ExecuteAction;
  host?: ExecuteAction;
  prepareGit?: (input: ActionInput) => ActionInput;
  agentPolicy?: (agent: string, permission: string, action?: ActionDescriptor) => boolean;
  confirmWrite?: (
    action: ActionDescriptor,
    input: ActionInput,
    ctx: ActionContext,
  ) => Promise<void>;
  headlessTimeoutMs?: number;
};
export function computeBuiltin(action: ActionDescriptor, input: ActionInput) {
  const tool = builtinActions.find((t) => t.id === action.providerId);
  if (!tool || !Object.hasOwn(tool.handlers, action.name)) throw Error('内置动作不可用。');
  return (tool.handlers as Record<string, (input: never) => unknown>)[action.name](input as never);
}
type Active = { ids: string[]; controller: AbortController };
export class ActionBroker {
  private active = new Set<Active>();
  constructor(private options: Dependencies) {}
  setAgentHandlers(handlers: {
    prepareGit?: (input: ActionInput) => ActionInput;
    agentPolicy?: (agent: string, permission: string, action?: ActionDescriptor) => boolean;
    confirmWrite?: (
      action: ActionDescriptor,
      input: ActionInput,
      ctx: ActionContext,
    ) => Promise<void>;
  }) {
    this.options.prepareGit = handlers.prepareGit;
    if (handlers.agentPolicy !== undefined) this.options.agentPolicy = handlers.agentPolicy;
    if (handlers.confirmWrite !== undefined) this.options.confirmWrite = handlers.confirmWrite;
  }
  agentCaller(id = 'workbench-chat'): Caller {
    return { kind: 'agent', id, chain: [], parents: [] };
  }
  caller(id: string, previous?: Caller): Caller {
    const tool = this.options.registry.tool(id);
    return {
      kind: 'external-tool',
      id,
      hash: tool.packageHash,
      parents: previous ? [...previous.parents, principal(previous)] : [],
      chain: previous?.chain ?? [],
    };
  }
  private resolve(person: Principal) {
    const tool = this.options.registry.tool(person.id);
    if (person.hash !== tool.packageHash) throw Error('调用工具已变化，请重新打开。');
    return tool;
  }
  private allows(person: Principal, permission: string) {
    if (person.kind === 'agent') return this.options.agentPolicy?.(person.id, permission) ?? false;
    if (person.kind !== 'external-tool') return true;
    const permissions = this.resolve(person).permissions;
    if (permissions.includes(permission)) return true;
    return (
      permission.startsWith('tool:') &&
      (permissions.includes('tools:invoke') ||
        permissions.includes(permission.split(':', 2).join(':') + ':*'))
    );
  }
  private authorized(caller: Caller, action: ActionDescriptor) {
    const chain = [...caller.parents, caller];
    const hasAgent = chain.some((actor) => actor.kind === 'agent');
    const actors = action.provider === 'host' || hasAgent ? chain : [caller];
    if (action.providerId === 'zip-text' && caller.kind !== 'agent') return false;
    return actors.every((actor) =>
      actor.kind === 'agent'
        ? this.options.agentPolicy?.(actor.id, action.requiredPermission, action) === true
        : this.allows(actor, action.requiredPermission),
    );
  }
  requireCapability(caller: Caller, permission: string) {
    if (![...caller.parents, caller].every((actor) => this.allows(actor, permission)))
      throw Error('调用链未获此权限。');
  }
  private checkCaller(caller: Caller) {
    for (const actor of [...caller.parents, caller])
      if (actor.kind === 'external-tool') this.resolve(actor);
  }
  list(caller: Caller, filter: unknown = {}) {
    this.options.guard(this.options.generation());
    this.checkCaller(caller);
    const query = record(filter, ['provider', 'providerId', 'mode', 'effect']);
    const checks = Object.entries(query).map(([k, v]) => [k, stringField(v, 64)] as const);
    return this.options.registry
      .all()
      .filter(
        (action) =>
          checks.every(([key, value]) => action[key as keyof ActionDescriptor] === value) &&
          this.authorized(caller, action),
      );
  }
  cancel(toolId?: string) {
    for (const job of this.active)
      if (!toolId || job.ids.includes(toolId))
        job.controller.abort(Error('工具已关闭或发生变化，调用已取消。'));
  }
  async invoke(
    caller: Caller,
    id: string,
    value: unknown,
    signal?: AbortSignal,
    parentSuspend?: <T>(fn: () => Promise<T>) => Promise<T>,
  ): Promise<unknown> {
    const { registry, generation, guard } = this.options;
    const action = registry.get(id);
    validateActionData(value, action.inputSchema);
    const input = value as ActionInput,
      expected = generation();
    guard(expected);
    this.checkCaller(caller);
    if (caller.chain.length >= 4) throw Error('调用深度最多为 4 层。');
    if (caller.chain.includes(id)) throw Error('拒绝动作调用环路。');
    if (!this.authorized(caller, action)) throw Error('调用链未获此动作权限。');
    if (this.active.size >= 32) throw Error('正在执行的动作过多，请稍后再试。');
    const current = { ...caller, chain: [...caller.chain, id] };
    const next =
      action.provider === 'external-tool' ? this.caller(action.providerId, current) : current;
    const job = {
      ids: [...next.parents, next].map((p) => p.id),
      controller: new AbortController(),
    };
    const effective = signal
      ? AbortSignal.any([signal, job.controller.signal])
      : job.controller.signal;
    const check = () => {
      effective.throwIfAborted();
      guard(expected);
      this.checkCaller(next);
      if (!this.authorized(caller, action)) throw Error('调用链动作权限已变更。');
    };
    const needsTimeout = action.mode === 'headless' && action.provider !== 'host';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let remainingMs = this.options.headlessTimeoutMs ?? 10000;
    let timerStartedAt = 0;
    let suspendedDepth = 0;
    const armTimer = () => {
      if (!needsTimeout || suspendedDepth > 0 || timer || remainingMs <= 0) return;
      timerStartedAt = Date.now();
      timer = setTimeout(
        () => job.controller.abort(Error('执行超时，已在 10 秒后停止工具动作。')),
        remainingMs,
      );
    };
    const pauseTimer = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = undefined;
      remainingMs = Math.max(100, remainingMs - (Date.now() - timerStartedAt));
    };
    const suspendTimeout = async <T>(fn: () => Promise<T>): Promise<T> => {
      const runOwn = async () => {
        suspendedDepth++;
        pauseTimer();
        try {
          return await fn();
        } finally {
          suspendedDepth--;
          if (suspendedDepth === 0 && !effective.aborted) armTimer();
        }
      };
      return parentSuspend ? parentSuspend(runOwn) : runOwn();
    };
    const ctx: ActionContext = {
      caller: next,
      signal: effective,
      check,
      suspendTimeout,
      invoke: (actionId, params) => {
        check();
        return this.invoke(next, actionId, params, effective, suspendTimeout);
      },
    };
    const execute =
      action.provider === 'host'
        ? this.options.host
        : action.mode === 'ui'
          ? this.options.open
          : action.provider === 'builtin-tool'
            ? (this.options.builtin ?? computeBuiltin)
            : this.options.external;
    if (!execute) throw Error('该动作不可用。');
    this.active.add(job);
    try {
      check();
      const hasAgent = [...next.parents, next].some((actor) => actor.kind === 'agent');
      if (hasAgent && action.provider !== 'host' && action.effect === 'write') {
        if (!this.options.confirmWrite) throw Error('写动作确认通道不可用。');
        await suspendTimeout(() => this.options.confirmWrite!(action, input, ctx));
        check();
      }
      // Start the 10-second headless execution timeout only after human approval resolves.
      armTimer();
      const params = action.providerId === 'zip-text' ? this.options.prepareGit?.(input) : input;
      if (!params) throw Error('未授权的 Git 目录。');
      const result = await execute(action, params, ctx);
      check();
      validateActionData(result, action.outputSchema, '动作结果');
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      this.active.delete(job);
      job.controller.abort(Error('上层动作已结束。'));
    }
  }
}
function principal({ kind, id, hash }: Principal): Principal {
  return { kind, id, hash };
}
