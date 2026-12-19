import type { JSONContent } from '@tiptap/core';
import type {
  ActionDescriptor,
  ActionDestination,
  ActionInput,
  ActionSchema,
} from '../../src/marketplace-types';
import { text, choice, integer, object, opened } from '../../src/action-schema';
import type { Store } from '../store';
import type { ActionRegistry, ActionContext } from './actions';
import type { ActionUI } from './action-ui';
import { stringField } from './validation';

const id = { ...text, minLength: 1, maxLength: 128 };
const limit = { ...integer, minimum: 1, maximum: 100 };
const keyword = { ...text, maxLength: 256 };
const many = (items: ActionSchema): ActionSchema => ({ type: 'array', items });
const named = object({ id, name: text });
const created = object({ id });
const createInput = object(
  {
    title: { ...text, minLength: 1, maxLength: 1000 },
    markdown: { ...text, maxLength: 200000 },
    systemId: id,
  },
  ['title'],
);
const documentSummary = { id, title: text, systemId: id, updatedAt: integer };
const queryOptions = { keyword, limit, systemId: id };
const summaryOutput = object({
  id,
  name: text,
  environments: many(named),
  services: many({ type: 'object' }),
  nodes: many({ type: 'object' }),
  resources: many({ type: 'object' }),
  accessEntries: many({ type: 'object' }),
  accounts: many({ type: 'object' }),
});
const register = (
  registry: ActionRegistry,
  domain: string,
  name: string,
  title: string,
  description: string,
  inputSchema: ActionSchema,
  outputSchema: ActionSchema,
) => {
  const effect = name === 'create' ? 'write' : 'read',
    mode = name === 'navigate' ? 'ui' : 'headless';
  registry.addHost(domain, 'host:' + domain + ':' + (mode === 'ui' ? 'navigate' : effect), {
    name,
    title,
    description,
    inputSchema,
    outputSchema,
    mode,
    effect,
  });
};
export class HostActions {
  constructor(
    private store: Store,
    private registry: ActionRegistry,
    private ui: ActionUI,
    private parse: (markdown: string, ctx: ActionContext) => Promise<JSONContent>,
  ) {
    register(
      registry,
      'search',
      'query',
      '搜索工作台',
      '搜索普通资料，仅返回对象类型、标识、名称和归属。',
      object({ query: { ...text, minLength: 1, maxLength: 1000 }, limit }, ['query']),
      many(object({ id, kind: text, title: text, context: text })),
    );
    register(
      registry,
      'tasks',
      'list',
      '查看任务',
      '按系统、状态与标题关键词筛选未删除任务，默认最多 30 条。',
      object({ ...queryOptions, status: choice('open', 'completed', 'all') }, []),
      many(
        object(
          {
            id,
            title: text,
            systemId: id,
            status: choice('open', 'completed'),
            startedAt: integer,
            completedAt: integer,
          },
          ['id', 'title', 'status', 'startedAt'],
        ),
      ),
    );
    register(
      registry,
      'documents',
      'list',
      '查看技术文档目录',
      '按系统与标题关键词筛选未删除的技术文档。',
      object(queryOptions, []),
      many(object(documentSummary, ['id', 'title', 'updatedAt'])),
    );
    register(
      registry,
      'documents',
      'get',
      '读取技术文档',
      '读取指定技术文档的 Markdown 正文。',
      object({ id }),
      object({ ...documentSummary, markdown: text }, ['id', 'title', 'updatedAt', 'markdown']),
    );
    register(
      registry,
      'ledger',
      'systems',
      '查看系统',
      '按名称关键词列出系统。',
      object({ keyword, limit }, []),
      many(named),
    );
    register(
      registry,
      'ledger',
      'system-summary',
      '查看系统摘要',
      '仅含系统结构与账号角色，不含凭据、用户名和连接详情。',
      object({ systemId: id }),
      summaryOutput,
    );
    register(
      registry,
      'ui',
      'navigate',
      '打开工作台页面',
      '前往工作台、工具目录、任务、文档或系统。',
      object({ module: choice('home', 'tools', 'tasks', 'documents', 'ledger'), objectId: id }, [
        'module',
      ]),
      opened,
    );
    register(
      registry,
      'tasks',
      'create',
      '创建任务',
      '确认后创建一条任务，可附正文和系统归属。',
      createInput,
      created,
    );
    register(
      registry,
      'documents',
      'create',
      '创建技术文档',
      '确认后创建技术文档，可附 Markdown 正文和系统归属。',
      createInput,
      created,
    );
  }
  execute(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    const { store } = this;
    const take = Number(input.limit ?? 30);
    const matches = (value: string) =>
      value
        .normalize('NFKC')
        .toLowerCase()
        .includes(
          String(input.keyword ?? '')
            .trim()
            .normalize('NFKC')
            .toLowerCase(),
        );
    const visible = (v: { title: string; deletedAt: number | null; systemId?: string | null }) =>
      v.deletedAt === null &&
      (!input.systemId || v.systemId === input.systemId) &&
      matches(v.title);
    switch (action.id) {
      case 'host.search.query':
        return store
          .globalSearch(String(input.query))
          .slice(0, take)
          .map(({ kind, id, title, context }) => ({ kind, id, title, context }));
      case 'host.tasks.list':
        return store
          .snapshot()
          .tasks.filter(
            (task) =>
              visible(task) &&
              (!input.status ||
                input.status === 'all' ||
                input.status === (task.completedAt === null ? 'open' : 'completed')),
          )
          .sort((a, b) => b.startedAt - a.startedAt)
          .slice(0, take)
          .map(({ id, title, systemId, startedAt, completedAt }) => ({
            id,
            title,
            startedAt,
            ...(systemId ? { systemId } : {}),
            ...(completedAt === null ? { status: 'open' } : { status: 'completed', completedAt }),
          }));
      case 'host.documents.list':
        return store
          .snapshot()
          .documents.filter(visible)
          .slice(0, take)
          .map(({ id, title, systemId, updatedAt }) => ({
            id,
            title,
            updatedAt,
            ...(systemId ? { systemId } : {}),
          }));
      case 'host.documents.get': {
        const { id, title, systemId, markdown, updatedAt, deletedAt } = store.document(
          String(input.id),
        );
        if (deletedAt !== null) throw Error('文档不存在或已删除。');
        return { id, title, markdown, updatedAt, ...(systemId ? { systemId } : {}) };
      }
      case 'host.ledger.systems':
        return store
          .snapshot()
          .systems.filter((s) => matches(s.name))
          .slice(0, take)
          .map(({ id, name }) => ({ id, name }));
      case 'host.ledger.system-summary':
        return this.summary(String(input.systemId));
      case 'host.ui.navigate': {
        const target = input as ActionDestination;
        const { module, objectId } = target;
        if (objectId) {
          if (module === 'tasks') {
            if (store.task(objectId).deletedAt !== null) throw Error('任务不可用。');
          } else if (module === 'documents') {
            if (store.document(objectId).deletedAt !== null) throw Error('文档不可用。');
          } else if (module === 'ledger') this.systemName(objectId);
          else throw Error('此页面不支持按对象导航。');
        }
        return this.ui.navigate(target, ctx);
      }
      case 'host.tasks.create':
      case 'host.documents.create':
        return this.create(action, input, ctx);
      default:
        throw Error('工作台动作不存在。');
    }
  }
  private systemName(id: string) {
    const system = this.store.ledger.system(id);
    if (!system) throw Error('系统不存在。');
    return system.name;
  }
  private summary(systemId: string) {
    const name = this.systemName(systemId);
    const data = this.store.snapshot();
    const inSystem = (value: { systemId: string }) => value.systemId === systemId;
    const services = data.services.filter(inSystem);
    const serviceIds = new Set(services.map((item) => item.id));
    const scopes = new Map(
      data.scopes
        .filter(inSystem)
        .map((scope) => [scope.kind + ':' + scope.ownerId, scope.environmentIds]),
    );
    const scope = (kind: string, id: string, env?: string | null) =>
      scopes.get(kind + ':' + id) ?? (env ? [env] : []);
    return {
      id: systemId,
      name,
      environments: data.environments.filter(inSystem).map(({ id, name }) => ({ id, name })),
      services: services.map(({ id, name }) => ({
        id,
        name,
        environmentIds: scope('service', id),
      })),
      nodes: data.deploymentNodes
        .filter((node) => serviceIds.has(node.serviceId))
        .map(({ id, name, serviceId, environmentId, serverId }) => ({
          id,
          name,
          serviceId,
          environmentId,
          serverId,
        })),
      resources: data.resources.filter(inSystem).map(({ id, name, kind, environmentId }) => ({
        id,
        name,
        kind,
        environmentIds: scope('resource', id, environmentId),
      })),
      accessEntries: data.accessEntries.filter(inSystem).map(({ id, name, environmentId }) => ({
        id,
        name,
        environmentIds: scope('access', id, environmentId),
      })),
      accounts: data.accounts
        .filter(inSystem)
        .map(({ id, name, resourceId, accessId, environmentId }) => ({
          id,
          name,
          resourceId,
          accessId,
          environmentId,
        })),
    };
  }
  private async create(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    const title = stringField(input.title, 1000).trim(),
      markdown = String(input.markdown ?? '');
    const systemId = input.systemId ? String(input.systemId) : null;
    const system = systemId ? this.systemName(systemId) : undefined;
    if (/workbench-asset:|\x00/i.test(markdown)) throw Error('请移除本地附件引用或无效字符。');
    const chain = [...ctx.caller.parents, ctx.caller]
      .filter((person) => person.kind !== 'host')
      .map((person) =>
        person.kind === 'external-tool'
          ? this.registry.tool(person.id).name + ' (' + person.id + ')'
          : person.id,
      );
    await this.ui.confirm(
      { chain: [...chain, action.title], title: action.title, subject: title, markdown, system },
      ctx,
    );
    ctx.check();
    const content = markdown
      ? await this.parse(markdown, ctx)
      : { type: 'doc', content: [{ type: 'paragraph' }] };
    ctx.check();
    if (systemId && this.systemName(systemId) !== system)
      throw Error('系统已发生变化，请重新确认。');
    const initial = { title, content, markdown };
    const task = action.id === 'host.tasks.create';
    const { createdId } = this.store.mutate(
      task
        ? {
            type: 'task.create',
            draft: { ...initial, projectId: null, systemId },
            consumeDraft: false,
          }
        : { type: 'document.create', initial, context: { systemId } },
    );
    this.ui.changed(task ? 'tasks' : 'documents');
    return { id: createdId };
  }
}
