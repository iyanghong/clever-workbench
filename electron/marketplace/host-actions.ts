import type { JSONContent } from '@tiptap/core';
import type {
  ActionDescriptor,
  ActionDestination,
  ActionInput,
  ActionSchema,
} from '../../src/marketplace-types';
import type { KnowledgeSearchHit } from '../../src/agent-types';
import type { GuidanceCatalog } from '../../src/guidance/types';
import { text, choice, integer, object, opened } from '../../src/action-schema';
import { resourceConnectionText } from '../../src/ledger-fields';
import type { Store } from '../store';
import type { ActionRegistry, ActionContext } from './actions';
import type { ActionUI } from './action-ui';
import { stringField } from './validation';
import { stripLocalImages } from '../agent/rag-core';

export type HostActionExtensions = {
  isExcluded?: (kind: 'system' | 'document', id: string, systemId?: string | null) => boolean;
  allowsCategory?: (category: 'document' | 'task' | 'ledger') => boolean;
  getGuidance?: () => Promise<GuidanceCatalog | null>;
  knowledgeSearch?: (
    query: string,
    options: {
      kind?: 'document' | 'ledger' | 'task' | 'guidance';
      systemId?: string;
      limit?: number;
      signal?: AbortSignal;
    },
  ) => Promise<{ mode: 'hybrid' | 'keyword'; hits: KnowledgeSearchHit[] }>;
};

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
  private extensions: HostActionExtensions = {};
  constructor(
    private store: Store,
    private registry: ActionRegistry,
    private ui: ActionUI,
    private parse: (markdown: string, ctx: ActionContext) => Promise<JSONContent>,
    extensions?: HostActionExtensions,
  ) {
    if (extensions) this.extensions = extensions;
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
    registry.addHost('ledger', 'host:ledger:detail', {
      name: 'system-detail',
      title: '查看系统详细台账',
      description:
        '返回系统的完整非凭据台账详情（含服务仓库、部署节点地址/端口/路径与字段、资源连接、访问入口地址、运维清单、文档引用及账号用途/用户名/备注/凭据类型），不含 Vault 明文凭据。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object({ systemId: id }),
      outputSchema: object({
        id,
        name: text,
        url: text,
        notes: text,
        environments: many({ type: 'object' }),
        services: many({ type: 'object' }),
        nodes: many({ type: 'object' }),
        resources: many({ type: 'object' }),
        accessEntries: many({ type: 'object' }),
        operations: many({ type: 'object' }),
        accounts: many({ type: 'object' }),
      }),
    });
    registry.addHost('documents', 'host:documents:read', {
      name: 'outline',
      title: '查看技术文档大纲',
      description: '返回指定技术文档的标题层级大纲、行范围和长度，便于按需分段读取长文档。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object({ id }),
      outputSchema: object(
        {
          id,
          title: text,
          systemId: id,
          totalLines: integer,
          totalChars: integer,
          sections: many({ type: 'object' }),
        },
        ['id', 'title', 'totalLines', 'totalChars', 'sections'],
      ),
    });
    registry.addHost('documents', 'host:documents:read', {
      name: 'read-section',
      title: '分段读取技术文档',
      description: '按大纲序号或起止行号读取技术文档片段，本地图片以占位符替代。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object(
        {
          id,
          sectionIndex: { ...integer, minimum: 0, maximum: 500 },
          startLine: { ...integer, minimum: 1, maximum: 500000 },
          endLine: { ...integer, minimum: 1, maximum: 500000 },
        },
        ['id'],
      ),
      outputSchema: object(
        {
          id,
          title: text,
          systemId: id,
          startLine: integer,
          endLine: integer,
          totalLines: integer,
          text,
        },
        ['id', 'title', 'startLine', 'endLine', 'totalLines', 'text'],
      ),
    });
    registry.addHost('guidance', 'host:guidance:read', {
      name: 'list',
      title: '查看内置操作指引目录',
      description: '列出工作台内置功能操作指引的标识、标题和用途。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object({ keyword, limit }, []),
      outputSchema: many(object({ id, title: text, purpose: text, entry: text })),
    });
    registry.addHost('guidance', 'host:guidance:read', {
      name: 'get',
      title: '读取内置操作指引',
      description: '读取指定功能操作指引的用途、前提、入口、操作步骤、完成标准与常见问题。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object({ id }),
      outputSchema: object({
        id,
        title: text,
        purpose: text,
        entry: text,
        prerequisites: many(text),
        steps: many({ type: 'object' }),
        completion: text,
        faq: many({ type: 'object' }),
      }),
    });
    registry.addHost('knowledge', 'host:knowledge:read', {
      name: 'search',
      title: '混合知识检索',
      description:
        '仅面向工作台 Agent：融合关键词全文与向量语义检索技术文档、台账非凭据摘要、任务与操作指引，返回命中片段与对象归属；未启用向量时自动降级为关键词检索。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object(
        {
          query: { ...text, minLength: 1, maxLength: 1000 },
          kind: choice('document', 'ledger', 'task', 'guidance'),
          systemId: id,
          limit: { ...integer, minimum: 1, maximum: 30 },
        },
        ['query'],
      ),
      outputSchema: object({
        mode: choice('hybrid', 'keyword'),
        hits: many({ type: 'object' }),
      }),
    });
  }
  setExtensions(extensions: HostActionExtensions) {
    this.extensions = { ...this.extensions, ...extensions };
  }
  private isAgentChain(ctx: ActionContext) {
    return [...ctx.caller.parents, ctx.caller].some((p) => p.kind === 'agent');
  }
  private excluded(
    ctx: ActionContext,
    kind: 'system' | 'document',
    objectId: string,
    systemId?: string | null,
  ) {
    if (!this.isAgentChain(ctx) || !this.extensions.isExcluded) return false;
    return this.extensions.isExcluded(kind, objectId, systemId);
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
      case 'host.search.query': {
        const isAgent = this.isAgentChain(ctx);
        const snap = isAgent ? store.snapshot() : null;
        return store
          .globalSearch(String(input.query))
          .filter((hit) => {
            if (!snap) return true;
            if (hit.kind === 'document') {
              if (this.extensions.allowsCategory && !this.extensions.allowsCategory('document'))
                return false;
              const doc = snap.documents.find((d) => d.id === hit.id);
              return !this.excluded(ctx, 'document', hit.id, doc?.systemId);
            }
            if (hit.kind === 'task') {
              if (this.extensions.allowsCategory && !this.extensions.allowsCategory('task'))
                return false;
              const task = snap.tasks.find((t) => t.id === hit.id);
              return !(task?.systemId && this.excluded(ctx, 'system', task.systemId));
            }
            if (this.extensions.allowsCategory && !this.extensions.allowsCategory('ledger'))
              return false;
            if (hit.kind === 'system') return !this.excluded(ctx, 'system', hit.id);
            const sysId = this.ownerSystemId(snap, hit.kind, hit.id);
            return !(sysId && this.excluded(ctx, 'system', sysId));
          })
          .slice(0, take)
          .map(({ kind, id, title, context }) => ({ kind, id, title, context }));
      }
      case 'host.tasks.list':
        return store
          .snapshot()
          .tasks.filter(
            (task) =>
              visible(task) &&
              !(task.systemId && this.excluded(ctx, 'system', task.systemId)) &&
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
          .documents.filter(
            (doc) => visible(doc) && !this.excluded(ctx, 'document', doc.id, doc.systemId),
          )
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
        if (this.excluded(ctx, 'document', id, systemId))
          throw Error('该文档已被标记为禁止 Agent 读取。');
        const cleaned = this.isAgentChain(ctx) ? stripLocalImages(markdown) : markdown;
        return { id, title, markdown: cleaned, updatedAt, ...(systemId ? { systemId } : {}) };
      }
      case 'host.documents.outline':
        return this.documentOutline(String(input.id), ctx);
      case 'host.documents.read-section':
        return this.documentSection(input, ctx);
      case 'host.ledger.systems':
        return store
          .snapshot()
          .systems.filter((s) => matches(s.name) && !this.excluded(ctx, 'system', s.id))
          .slice(0, take)
          .map(({ id, name }) => ({ id, name }));
      case 'host.ledger.system-summary': {
        const systemId = String(input.systemId);
        if (this.excluded(ctx, 'system', systemId))
          throw Error('该系统已被标记为禁止 Agent 读取。');
        return this.summary(systemId);
      }
      case 'host.ledger.system-detail': {
        const systemId = String(input.systemId);
        if (this.excluded(ctx, 'system', systemId))
          throw Error('该系统已被标记为禁止 Agent 读取。');
        return this.systemDetail(systemId, ctx);
      }
      case 'host.guidance.list':
        return this.listGuidance(String(input.keyword ?? ''), take);
      case 'host.guidance.get':
        return this.getGuidanceDetail(String(input.id));
      case 'host.knowledge.search':
        return this.searchKnowledge(input, ctx);
      case 'host.ui.navigate': {
        const target = input as ActionDestination;
        const { module, objectId } = target;
        if (objectId) {
          if (module === 'tasks') {
            const task = store.task(objectId);
            if (task.deletedAt !== null) throw Error('任务不可用。');
            if (task.systemId && this.excluded(ctx, 'system', task.systemId))
              throw Error('该任务所属系统已被标记为禁止 Agent 访问。');
          } else if (module === 'documents') {
            const doc = store.document(objectId);
            if (doc.deletedAt !== null) throw Error('文档不可用。');
            if (this.excluded(ctx, 'document', doc.id, doc.systemId))
              throw Error('该文档已被标记为禁止 Agent 访问。');
          } else if (module === 'ledger') {
            this.systemName(objectId);
            if (this.excluded(ctx, 'system', objectId))
              throw Error('该系统已被标记为禁止 Agent 访问。');
          } else throw Error('此页面不支持按对象导航。');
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
  private ownerSystemId(
    snap: ReturnType<Store['snapshot']>,
    kind: string,
    objectId: string,
  ): string | null {
    if (kind === 'environment')
      return snap.environments.find((e) => e.id === objectId)?.systemId ?? null;
    if (kind === 'service') return snap.services.find((s) => s.id === objectId)?.systemId ?? null;
    if (kind === 'resource') return snap.resources.find((r) => r.id === objectId)?.systemId ?? null;
    if (kind === 'access')
      return snap.accessEntries.find((a) => a.id === objectId)?.systemId ?? null;
    if (kind === 'account') return snap.accounts.find((a) => a.id === objectId)?.systemId ?? null;
    if (kind === 'operation')
      return snap.operations.find((o) => o.id === objectId)?.systemId ?? null;
    if (kind === 'deployment') {
      const node = snap.deploymentNodes.find((n) => n.id === objectId);
      if (!node) return null;
      return snap.services.find((s) => s.id === node.serviceId)?.systemId ?? null;
    }
    return null;
  }
  private parseSections(markdown: string) {
    const lines = stripLocalImages(markdown).replace(/\r\n?/g, '\n').split('\n');
    const sections: Array<{
      index: number;
      level: number;
      title: string;
      startLine: number;
      endLine: number;
    }> = [];
    let inFence = false;
    let firstHeadingIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*```/.test(lines[i])) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const match = /^(#{1,6})\s+(.+?)\s*$/.exec(lines[i]);
      if (match) {
        if (firstHeadingIdx < 0) {
          firstHeadingIdx = i;
          const preamble = lines.slice(0, i).join('\n').trim();
          if (preamble) {
            sections.push({
              index: 0,
              level: 0,
              title: '导言',
              startLine: 1,
              endLine: i,
            });
          }
        }
        if (sections.length) sections[sections.length - 1].endLine = i;
        sections.push({
          index: sections.length,
          level: match[1].length,
          title: match[2].trim(),
          startLine: i + 1,
          endLine: lines.length,
        });
      }
    }
    if (!sections.length) {
      sections.push({
        index: 0,
        level: 0,
        title: '正文',
        startLine: 1,
        endLine: lines.length,
      });
    }
    return { lines, sections };
  }
  private documentOutline(docId: string, ctx: ActionContext) {
    const doc = this.store.document(docId);
    if (doc.deletedAt !== null) throw Error('文档不存在或已删除。');
    if (this.excluded(ctx, 'document', doc.id, doc.systemId))
      throw Error('该文档已被标记为禁止 Agent 读取。');
    const cleaned = stripLocalImages(doc.markdown);
    const { lines, sections } = this.parseSections(cleaned);
    return {
      id: doc.id,
      title: doc.title,
      ...(doc.systemId ? { systemId: doc.systemId } : {}),
      totalLines: lines.length,
      totalChars: cleaned.length,
      sections,
    };
  }
  private documentSection(input: ActionInput, ctx: ActionContext) {
    const doc = this.store.document(String(input.id));
    if (doc.deletedAt !== null) throw Error('文档不存在或已删除。');
    if (this.excluded(ctx, 'document', doc.id, doc.systemId))
      throw Error('该文档已被标记为禁止 Agent 读取。');
    const { lines, sections } = this.parseSections(doc.markdown);
    let startLine = 1;
    let endLine = lines.length;
    if (typeof input.sectionIndex === 'number') {
      const sec = sections[input.sectionIndex];
      if (!sec) throw Error('文档章节序号超出范围。');
      startLine = sec.startLine;
      endLine = sec.endLine;
    } else {
      if (typeof input.startLine === 'number') startLine = Math.min(input.startLine, lines.length);
      if (typeof input.endLine === 'number')
        endLine = Math.max(startLine, Math.min(input.endLine, lines.length));
    }
    let slice = lines.slice(startLine - 1, endLine).join('\n');
    if (slice.length > 12_000) slice = slice.slice(0, 12_000) + '\n…（分段内容已截断，请缩小行范围继续读取）';
    return {
      id: doc.id,
      title: doc.title,
      ...(doc.systemId ? { systemId: doc.systemId } : {}),
      startLine,
      endLine,
      totalLines: lines.length,
      text: slice,
    };
  }
  private async listGuidance(keywordRaw: string, take: number) {
    const catalog = await this.extensions.getGuidance?.();
    if (!catalog) return [];
    const q = keywordRaw.trim().normalize('NFKC').toLowerCase();
    return catalog.features
      .filter((f) =>
        q
          ? `${f.title} ${f.purpose} ${f.entry?.label ?? ''} ${f.id}`
              .normalize('NFKC')
              .toLowerCase()
              .includes(q)
          : true,
      )
      .slice(0, take)
      .map(({ id, title, purpose, entry }) => ({
        id,
        title,
        purpose,
        entry: entry?.label ?? '',
      }));
  }
  private async getGuidanceDetail(guideId: string) {
    const catalog = await this.extensions.getGuidance?.();
    const feature = catalog?.features.find((f) => f.id === guideId);
    if (!feature) throw Error('操作指引不存在。');
    return {
      id: feature.id,
      title: feature.title,
      purpose: feature.purpose,
      entry: feature.entry?.label ?? '',
      prerequisites: feature.prerequisites?.items ?? [],
      steps: feature.steps.map(({ title, action, expectedResult }) => ({
        title,
        action,
        expectedResult,
      })),
      completion: feature.completion,
      faq: feature.faq?.items ?? [],
    };
  }
  private async searchKnowledge(input: ActionInput, ctx: ActionContext) {
    const query = String(input.query ?? '').trim();
    const limit = Number(input.limit ?? 10);
    const kind = input.kind as 'document' | 'ledger' | 'task' | 'guidance' | undefined;
    const systemId = input.systemId ? String(input.systemId) : undefined;
    if (systemId && this.excluded(ctx, 'system', systemId)) {
      return { mode: 'keyword' as const, hits: [] };
    }
    if (this.extensions.knowledgeSearch) {
      return this.extensions.knowledgeSearch(query, { kind, systemId, limit, signal: ctx.signal });
    }
    // Lightweight fallback if KnowledgeIndex is not attached
    const snap = this.store.snapshot();
    const hits = this.store
      .globalSearch(query)
      .filter((h) => {
        const hitKind = h.kind === 'document' || h.kind === 'task' ? h.kind : 'ledger';
        if (kind && hitKind !== kind) return false;
        if (hitKind === 'document') {
          const doc = snap.documents.find((d) => d.id === h.id);
          if (systemId && doc?.systemId !== systemId) return false;
          return !this.excluded(ctx, 'document', h.id, doc?.systemId);
        }
        if (hitKind === 'task') {
          const task = snap.tasks.find((t) => t.id === h.id);
          if (systemId && task?.systemId !== systemId) return false;
          return !(task?.systemId && this.excluded(ctx, 'system', task.systemId));
        }
        const sys = h.kind === 'system' ? h.id : this.ownerSystemId(snap, h.kind, h.id);
        if (systemId && sys !== systemId) return false;
        return !(sys && this.excluded(ctx, 'system', sys));
      })
      .slice(0, limit)
      .map((h) => ({
        kind: (h.kind === 'document' || h.kind === 'task' ? h.kind : 'ledger') as
          | 'document'
          | 'ledger'
          | 'task',
        objectId: h.id,
        systemId:
          h.kind === 'system'
            ? h.id
            : h.kind === 'document'
              ? (snap.documents.find((d) => d.id === h.id)?.systemId ?? null)
              : h.kind === 'task'
                ? (snap.tasks.find((t) => t.id === h.id)?.systemId ?? null)
                : this.ownerSystemId(snap, h.kind, h.id),
        title: h.title,
        snippet: h.summary || h.context,
        score: 1,
        matchMode: 'keyword' as const,
      }));
    return { mode: 'keyword' as const, hits };
  }
  private systemDetail(systemId: string, ctx: ActionContext) {
    const system = this.store.ledger.system(systemId);
    if (!system) throw Error('系统不存在。');
    const data = this.store.snapshot();
    const inSystem = (value: { systemId: string }) => value.systemId === systemId;
    const services = data.services.filter(inSystem);
    const serviceIds = new Set(services.map((item) => item.id));
    const docTitles = new Map(
      data.documents
        .filter((d) => d.deletedAt === null && !this.excluded(ctx, 'document', d.id, d.systemId))
        .map((d) => [d.id, d.title]),
    );
    const envNames = new Map(
      data.environments.filter(inSystem).map((e) => [e.id, e.name]),
    );
    const resMap = new Map(data.resources.filter(inSystem).map((r) => [r.id, r]));
    const scopes = new Map(
      data.scopes
        .filter(inSystem)
        .map((scope) => [scope.kind + ':' + scope.ownerId, scope]),
    );
    const scopeInfo = (kind: string, ownerId: string, env?: string | null) => {
      const s = scopes.get(kind + ':' + ownerId);
      const envIds = s ? s.environmentIds : env ? [env] : [];
      return {
        environmentIds: envIds,
        environments: envIds.map((eid) => envNames.get(eid) ?? eid),
        tags: s?.tags ?? [],
        status: s?.status ?? 'active',
        statusNotes: s?.statusNotes ?? '',
      };
    };
    const safeDocs = (ids?: string[]) =>
      (ids ?? [])
        .filter((docId) => docTitles.has(docId))
        .map((docId) => ({ id: docId, title: docTitles.get(docId)! }));

    return {
      id: system.id,
      name: system.name,
      url: system.url,
      notes: system.notes,
      environments: data.environments
        .filter(inSystem)
        .map(({ id, name, notes }) => ({ id, name, notes })),
      services: services.map((svc) => ({
        id: svc.id,
        name: svc.name,
        repository: svc.repository,
        notes: svc.notes,
        documents: safeDocs(svc.documentIds),
        ...scopeInfo('service', svc.id),
      })),
      nodes: data.deploymentNodes
        .filter((node) => serviceIds.has(node.serviceId))
        .map((node) => {
          const server = node.serverId ? resMap.get(node.serverId) : undefined;
          return {
            id: node.id,
            name: node.name,
            serviceId: node.serviceId,
            environmentId: node.environmentId,
            environment: envNames.get(node.environmentId) ?? '',
            serverId: node.serverId,
            serverName: server?.name ?? '',
            address: node.address || server?.address || '',
            port: node.port,
            mode: node.mode,
            count: node.count,
            notes: node.notes,
            fields: node.fields ?? {},
            documents: safeDocs(node.documentIds),
          };
        }),
      resources: data.resources.filter(inSystem).map((res) => ({
        id: res.id,
        name: res.name,
        kind: res.kind,
        address: res.address,
        port: res.port,
        notes: res.notes,
        fields: res.fields,
        connections: res.connections ?? [],
        connectionSummary: resourceConnectionText(res, data.resources),
        preferredConnectionId: res.preferredConnectionId ?? null,
        ...scopeInfo('resource', res.id, res.environmentId),
      })),
      accessEntries: data.accessEntries.filter(inSystem).map((acc) => ({
        id: acc.id,
        name: acc.name,
        notes: acc.notes,
        addresses: acc.addresses,
        preferredAddressId: acc.preferredAddressId,
        ...scopeInfo('access', acc.id, acc.environmentId),
      })),
      operations: data.operations.filter(inSystem).map((op) => ({
        ...scopeInfo('operation', op.id, op.environmentId),
        id: op.id,
        name: op.name,
        kind: op.kind,
        frequency: op.frequency,
        status: op.status,
        notes: op.notes,
        fields: op.fields ?? {},
        serviceId: op.serviceId,
        resourceId: op.resourceId,
        document:
          op.documentId && docTitles.has(op.documentId)
            ? { id: op.documentId, title: docTitles.get(op.documentId)! }
            : null,
      })),
      // Strictly ordinary account metadata; Vault secrets are NEVER queried or returned.
      accounts: data.accounts.filter(inSystem).map((acc) => ({
        id: acc.id,
        name: acc.name,
        username: acc.username,
        notes: acc.notes,
        secretKinds: acc.secretKinds,
        resourceId: acc.resourceId,
        accessId: acc.accessId,
        environmentId: acc.environmentId,
      })),
    };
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
      {
        actionId: action.id,
        chain: [...chain, action.title],
        title: action.title,
        subject: title,
        markdown,
        system,
      },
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
