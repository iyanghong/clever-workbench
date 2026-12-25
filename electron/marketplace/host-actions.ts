import type { JSONContent } from '@tiptap/core';
import type {
  ActionDescriptor,
  ActionDestination,
  ActionInput,
  ActionSchema,
} from '../../src/marketplace-types';
import type {
  AgentDiffLine,
  AgentDocumentUndoMeta,
  KnowledgeSearchHit,
} from '../../src/agent-types';
import type { GuidanceCatalog } from '../../src/guidance/types';
import { text, choice, integer, object, opened } from '../../src/action-schema';
import { resourceConnectionText } from '../../src/ledger-fields';
import type { Store } from '../store';
import { documentIds as readDocumentRefs, saveDocumentRefs } from '../ledger-details';
import type { ActionRegistry, ActionContext } from './actions';
import type { ActionUI } from './action-ui';
import { validateActionData, stringField } from './validation';
import { marked } from 'marked';
import {
  matchesDirectory,
  type KnowledgeLocator,
  type NoteTarget,
} from '../../src/knowledge-types';
import type { DocumentRecord, DocumentSummary } from '../../src/document-types';
import { stripLocalImages } from '../agent/rag-core';
import { inspectCredentials } from '../knowledge/sensitive';

export type AgentExecutionScope = {
  locked: boolean;
  systemIds: Set<string>;
  documentIds: Set<string>;
  taskIds: Set<string>;
  allowedSystemRefDocIds: Set<string>;
  includesFile?: (id: string) => boolean;
  folders?: { spaceId: string; directory: string }[];
};

import {
  registerAgentActions,
  taskFilter,
  planning,
  taskMatches,
  taskInfo,
  parsePlanning,
  grepLines,
} from './agent-actions';
import { directoryAllowed } from '../../src/knowledge-types';
import { planLedger, candidatesFor, rejectSecrets } from './agent-ledger';
import { digest } from '../agent/refs';
export type HostActionExtensions = {
  imports?: () => import('../ledger-import').LocalLedgerImports;
  spaces?: () => import('../../src/knowledge-types').SpacePermissions;
  attachLedgerUndo?: (undo: () => void) => void;
  noteTargets?: () => NoteTarget[];
  isExcluded?: (kind: 'system' | 'document', id: string, systemId?: string | null) => boolean;
  allowsCategory?: (category: 'document' | 'task' | 'ledger') => boolean;
  getActiveScope?: () => AgentExecutionScope | null;
  getGuidance?: () => Promise<GuidanceCatalog | null>;
  knowledgeSearch?: (
    query: string,
    options: {
      kind?: 'document' | 'ledger' | 'task' | 'guidance';
      systemId?: string;
      focusSystemIds?: string[];
      allowedChunkFilter?: (chunk: {
        kind: 'document' | 'ledger' | 'task' | 'guidance';
        objectId: string;
        systemId: string | null;
      }) => boolean;
      limit?: number;
      signal?: AbortSignal;
    },
  ) => Promise<{ mode: 'hybrid' | 'keyword'; hits: KnowledgeSearchHit[] }>;
  upsertPreference?: (input: {
    id?: string;
    category: import('../../src/agent-types').AgentPreferenceCategory;
    content: string;
  }) => { id: string; category: string; content: string };
  validatePreferenceUpsert?: (input: {
    id?: string;
    category: import('../../src/agent-types').AgentPreferenceCategory;
    content: string;
  }) => void;
  flushRenderer?: () => Promise<void>;
  onDocumentPatched?: (undo: AgentDocumentUndoMeta) => void;
};

function extractLocalImageTokens(markdown: string): Map<string, number> {
  const counts = new Map<string, number>();
  // Track both full Markdown image tokens and bare workbench-asset URLs so partial snippet corruption is caught.
  if (markdown.includes('![') || /<img\b/i.test(markdown))
    marked.walkTokens(marked.lexer(markdown), (token) => {
      if (token.type === 'image' && !/^https?:\/\//i.test(token.href)) {
        const key = JSON.stringify([token.raw, token.href]);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      } else if (token.type === 'html' && /<img\b/i.test(token.raw)) {
        counts.set(token.raw, (counts.get(token.raw) ?? 0) + 1);
      }
    });
  for (const m of markdown.matchAll(/workbench-asset:\/\/[^)\s]+/gi)) {
    counts.set(`url:${m[0]}`, (counts.get(`url:${m[0]}`) ?? 0) + 1);
  }
  return counts;
}

function scanMarkdownSections(markdown: string) {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const sections: Array<{
    index: number;
    level: number;
    title: string;
    startLine: number;
    endLine: number;
  }> = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let firstHeadingIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      const ch = fence[1][0];
      const len = fence[1].length;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = len;
        continue;
      }
      if (ch === fenceChar && len >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(lines[i])) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
        continue;
      }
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

function markdownField(value: unknown, max: number, required = false): string {
  if (typeof value !== 'string') throw Error('正文内容格式无效。');
  if (value.length > max || value.includes('\x00')) throw Error('正文内容过长或包含无效字符。');
  if (required && !value.trim()) throw Error('正文内容不能为空。');
  return value;
}

export function computeLineDiff(
  beforeText: string,
  afterText: string,
  maxLines = 160,
): AgentDiffLine[] {
  const before = beforeText.replace(/\r\n?/g, '\n').split('\n');
  const after = afterText.replace(/\r\n?/g, '\n').split('\n');

  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix++;
  }

  const out: AgentDiffLine[] = [];
  const ctxBeforeStart = Math.max(0, prefix - 2);
  for (let i = ctxBeforeStart; i < prefix; i++) {
    out.push({ kind: 'context', text: before[i] });
  }
  const delEnd = before.length - suffix;
  const addEnd = after.length - suffix;
  for (let i = prefix; i < delEnd; i++) {
    out.push({ kind: 'del', text: before[i] });
  }
  for (let i = prefix; i < addEnd; i++) {
    out.push({ kind: 'add', text: after[i] });
  }
  const ctxAfterEnd = Math.min(after.length, addEnd + 2);
  for (let i = addEnd; i < ctxAfterEnd; i++) {
    out.push({ kind: 'context', text: after[i] });
  }
  if (out.length > maxLines) {
    return [
      ...out.slice(0, maxLines - 1),
      { kind: 'context', text: `…（其余 ${out.length - maxLines + 1} 行已省略）` },
    ];
  }
  return out;
}

const id = { ...text, minLength: 1, maxLength: 128 };
const limit = { ...integer, minimum: 1, maximum: 100 };
const keyword = { ...text, maxLength: 256 };
const many = (items: ActionSchema): ActionSchema => ({ type: 'array', items });
const named = object({ id, name: text });
const created = object({ id });
const creationFields = {
  title: { ...text, minLength: 1, maxLength: 1000 },
  markdown: { ...text, maxLength: 200000 },
  systemId: id,
};
const createInput = object(creationFields, ['title']);
const noteInput = object(
  {
    ...creationFields,
    spaceId: id,
    directory: { ...text, maxLength: 4096 },
    extension: choice('md', 'txt'),
  },
  ['title'],
);
const fileFilters = {
  spaceId: id,
  directory: { ...text, maxLength: 4096 },
  tag: { ...text, maxLength: 80 },
  mediaKind: { ...text, maxLength: 30 },
  extension: { ...text, maxLength: 20 },
};
const documentSummary = {
  id,
  title: text,
  systemId: id,
  updatedAt: integer,
  spaceId: id,
  relativePath: text,
  mediaKind: text,
  extension: text,
  tags: many(text),
};
// An installed tool's pre-existing permission is for Markdown only. Passing
// through an Agent conversation cannot grant it access to arbitrary local files.
function toolReadable(doc: DocumentSummary) {
  return (
    doc.deletedAt === null &&
    (!doc.spaceId ||
      (!doc.missingAt &&
        doc.sensitivityStatus !== 'pending-review' &&
        (doc.extension === 'md' || doc.extension === 'markdown')))
  );
}
function filterFile(doc: DocumentSummary, input: ActionInput) {
  return (
    (!input.spaceId || input.spaceId === doc.spaceId) &&
    (!input.directory || matchesDirectory(doc.relativePath ?? '', String(input.directory))) &&
    (!input.tag || doc.tags?.includes(String(input.tag))) &&
    (!input.mediaKind || doc.mediaKind === input.mediaKind) &&
    (!input.extension || doc.extension === input.extension)
  );
}
function fileInfo(doc: DocumentSummary) {
  return doc.spaceId
    ? {
        spaceId: doc.spaceId,
        relativePath: doc.relativePath,
        mediaKind: doc.mediaKind,
        extension: doc.extension,
        tags: doc.tags ?? [],
      }
    : {};
}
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
    registerAgentActions(registry);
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
      object({ ...queryOptions, ...taskFilter, status: choice('open', 'completed', 'all') }, []),
      many(
        object(
          {
            id,
            title: text,
            systemId: id,
            status: choice('open', 'completed'),
            startedAt: integer,
            dueAt: { type: 'object' },
            urgentAt: { type: 'object' },
            tagIds: many(text),
            tags: many(text),
            urgent: { type: 'boolean' },
            overdue: { type: 'boolean' },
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
      '查看知识文档目录',
      '按系统、知识空间、相对目录、标签、文件类型、扩展名与标题筛选知识文档。',
      object({ ...queryOptions, ...fileFilters }, []),
      many(object(documentSummary, ['id', 'title', 'updatedAt'])),
    );
    register(
      registry,
      'documents',
      'get',
      '读取知识文档',
      '读取原生笔记正文或已授权文件的解析文本和定位信息。',
      object({ id }),
      object({ ...documentSummary, markdown: text, locations: many({ type: 'object' }) }, [
        'id',
        'title',
        'updatedAt',
        'markdown',
      ]),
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
      object({ ...creationFields, ...planning }, ['title']),
      created,
    );
    register(
      registry,
      'documents',
      'create',
      '创建技术文档',
      '确认后在授权的可写目录创建 Markdown 或 TXT 笔记，可附正文和系统归属。用户可在审批时选择目录。',
      noteInput,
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
      title: '查看知识文档大纲',
      description:
        '返回知识文档的标题、页码、工作表或幻灯片大纲及行范围和长度，便于按需分段读取长文档。',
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
      title: '分段读取知识文档',
      description:
        '按大纲序号或起止行号读取知识文档片段，文件资料返回解析文本和可引用位置，本地图片以占位符替代。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object(
        {
          id,
          sectionIndex: { ...integer, minimum: 0, maximum: 39999 },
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
          locations: many({ type: 'object' }),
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
    registry.addHost('tasks', 'host:tasks:read', {
      name: 'get',
      title: '读取工作任务正文',
      description:
        '按任务 ID 读取未删除工作任务的完整 Markdown 正文、所属系统、状态、时间跨度与标签，本地图片以占位符替代。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object({ id }),
      outputSchema: object(
        {
          id,
          title: text,
          systemId: id,
          systemName: text,
          status: choice('open', 'completed'),
          startedAt: integer,
          completedAt: integer,
          dueAt: { type: 'object' },
          tags: many(text),
          markdown: text,
        },
        ['id', 'title', 'status', 'startedAt', 'markdown'],
      ),
    });
    registry.addHost('ledger', 'host:ledger:detail', {
      name: 'search-assets',
      title: '跨系统反查非凭据台账设施',
      description:
        '仅面向工作台 Agent：在全部未排除系统中按资源类型、地址/IP 片段、端口、服务仓库或账号用户名反查服务、部署节点、资源连接、访问入口、运维清单与非凭据账号元信息，结果附带来源系统名称，永不含 Vault 明文凭据。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object(
        {
          query: keyword,
          kind: choice(
            'service',
            'node',
            'database',
            'redis',
            'server',
            'other',
            'resource',
            'access',
            'operation',
            'account',
          ),
          address: keyword,
          port: { ...text, maxLength: 16 },
          username: keyword,
          systemId: id,
          limit: { ...integer, minimum: 1, maximum: 50 },
        },
        [],
      ),
      outputSchema: many({ type: 'object' }),
    });
    registry.addHost('documents', 'host:documents:references', {
      name: 'references',
      title: '查询知识文档反向引用',
      description:
        '查询指定知识文档被哪些未排除系统的服务、部署节点或运维清单引用，便于评估修订影响范围。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object({ id }),
      outputSchema: object(
        {
          id,
          title: text,
          systemId: id,
          systemName: text,
          referencedBy: many({ type: 'object' }),
        },
        ['id', 'title', 'referencedBy'],
      ),
    });
    registry.addHost('documents', 'host:documents:edit', {
      name: 'patch',
      title: '受控修订原生笔记',
      description:
        '对授权可写目录中的 Markdown 或 TXT 笔记发起局部修订（仅支持 replace_snippet 精确片段替换、replace_section 按章节替换或 append 文末追加，禁止整篇重写）。在对话中呈现行级 Diff 审批卡片，落库前执行乐观锁与本地图片防丢失校验，确认后提供单步撤销。',
      mode: 'headless',
      effect: 'write',
      inputSchema: object(
        {
          id,
          mode: choice('replace_snippet', 'replace_section', 'append'),
          oldSnippet: { ...text, maxLength: 50000 },
          sectionTitle: { ...text, maxLength: 300 },
          newContent: { ...text, minLength: 1, maxLength: 100000 },
          reason: { ...text, maxLength: 300 },
          expectedUpdatedAt: integer,
        },
        ['id', 'mode', 'newContent'],
      ),
      outputSchema: object(
        {
          id,
          title: text,
          mode: choice('replace_snippet', 'replace_section', 'append'),
          updatedAt: integer,
        },
        ['id', 'title', 'mode', 'updatedAt'],
      ),
    });
    registry.addHost('ledger', 'host:ledger:edit', {
      name: 'link-document',
      title: '关联文档引用',
      description:
        '经用户确认后，将指定本系统或通用知识文档关联到某系统的服务或部署节点（遵守 ADR 0013，不复制文档正文）。',
      mode: 'headless',
      effect: 'write',
      inputSchema: object(
        {
          ownerKind: choice('service', 'node'),
          ownerId: id,
          documentId: id,
        },
        ['ownerKind', 'ownerId', 'documentId'],
      ),
      outputSchema: object(
        {
          ownerKind: choice('service', 'node'),
          ownerId: id,
          documentId: id,
          linked: { type: 'boolean' },
          alreadyLinked: { type: 'boolean' },
        },
        ['ownerKind', 'ownerId', 'documentId', 'linked'],
      ),
    });
    registry.addHost('tasks', 'host:tasks:edit', {
      name: 'append',
      title: '追加任务进展记录',
      description:
        '经用户确认后，向指定未删除工作任务文末追加一条带时间戳的进展记录；绝不修改任务标题、系统归属或完成状态。',
      mode: 'headless',
      effect: 'write',
      inputSchema: object(
        {
          id,
          note: { ...text, minLength: 1, maxLength: 20000 },
        },
        ['id', 'note'],
      ),
      outputSchema: object({ id, title: text, appended: { type: 'boolean' } }, [
        'id',
        'title',
        'appended',
      ]),
    });
    registry.addHost('preferences', 'host:preferences:write', {
      name: 'upsert',
      title: '记住个人工作偏好',
      description:
        '仅用于经用户确认后新增或更新一条「Agent 工作偏好」常用约定（如术语别名、排查习惯、输出格式）；严禁把具体系统的 IP、配置或排障结论写入工作偏好，具体系统事实应沉淀回技术台账或知识文档。',
      mode: 'headless',
      effect: 'write',
      inputSchema: object(
        {
          id,
          category: choice('术语别名', '排查习惯', '输出格式', '通用约定'),
          content: { ...text, minLength: 1, maxLength: 200 },
        },
        ['category', 'content'],
      ),
      outputSchema: object({ id, category: text, content: text }, ['id', 'category', 'content']),
    });
    registry.addHost('knowledge', 'host:knowledge:read', {
      name: 'search',
      title: '混合知识检索',
      description:
        '仅面向工作台 Agent：融合关键词全文与向量语义检索知识文档、台账非凭据摘要、任务与操作指引，返回命中片段与对象归属；未启用向量时自动降级为关键词检索。',
      mode: 'headless',
      effect: 'read',
      inputSchema: object(
        {
          query: { ...text, minLength: 1, maxLength: 1000 },
          kind: choice('document', 'ledger', 'task', 'guidance'),
          ...fileFilters,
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
  parseMarkdown(markdown: string, signal: AbortSignal = AbortSignal.timeout(15_000)) {
    const ctx: ActionContext = {
      caller: { kind: 'host', id: 'workbench', chain: [], parents: [] },
      signal,
      check: () => signal.throwIfAborted(),
      invoke: async () => {
        throw Error('不可用。');
      },
    };
    return this.parse(markdown, ctx);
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
  private inScope(
    ctx: ActionContext,
    kind: 'system' | 'document' | 'task',
    objectId: string,
    systemId?: string | null,
  ): boolean {
    if (!this.isAgentChain(ctx)) return true;
    const scope = this.extensions.getActiveScope?.();
    if (!scope || !scope.locked) return true;
    if (kind === 'system') return scope.systemIds.has(objectId);
    if (kind === 'document') {
      return (
        scope.documentIds.has(objectId) ||
        scope.includesFile?.(objectId) === true ||
        Boolean(systemId && scope.systemIds.has(systemId)) ||
        scope.allowedSystemRefDocIds.has(objectId)
      );
    }
    return scope.taskIds.has(objectId) || Boolean(systemId && scope.systemIds.has(systemId));
  }
  private assertInScope(
    ctx: ActionContext,
    kind: 'system' | 'document' | 'task',
    objectId: string,
    systemId?: string | null,
  ) {
    if (!this.inScope(ctx, kind, objectId, systemId)) {
      throw Error('当前会话已开启「仅限所选」范围锁定，无法访问所选范围外的资料。');
    }
  }
  execute(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    if (
      action.id === 'host.ledger.draft' ||
      action.effect !== 'write' ||
      ctx.caller.kind !== 'agent' ||
      ctx.caller.id !== 'workbench-chat'
    )
      return this.dispatch(action, input, ctx);
    return this.reviewable(action, input, ctx);
  }
  private async reviewable(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    type Details = import('./action-ui').ConfirmDetails;
    const identity = () => {
      if (action.id === 'host.ledger.upsert') return digest(planLedger(this.store, input));
      if (action.id === 'host.documents.patch' || action.id === 'host.documents.metadata')
        return digest(this.store.document(String(input.id)));
      if (action.id.startsWith('host.tasks.') && input.id)
        return digest(this.store.task(String(input.id)));
      return null;
    };
    let baseline: string | null = null;
    const redo = Symbol();
    const preview = async (edits: ActionInput) => {
      ctx.check();
      validateActionData(edits, action.inputSchema);
      if (edits.id !== input.id || edits.kind !== input.kind) throw Error('请保留原审批目标。');
      if (action.id.startsWith('host.ledger.')) rejectSecrets(edits);
      let captured: Details | undefined;
      const stop = Symbol();
      try {
        await this.dispatch(action, edits, {
          ...ctx,
          review: undefined,
          intercept: (d) => {
            captured = d;
            throw stop;
          },
        });
      } catch (e) {
        if (e !== stop) throw e;
      }
      if (!captured) throw Error('动作不支持微调。');
      return captured;
    };
    const review: NonNullable<ActionContext['review']> = { input, preview };
    const guarded = { ...ctx, review, intercept: undefined } as ActionContext;
    const originalConfirm = async (d: Details) => {
      baseline = identity();
      await this.ui.confirm(d, guarded);
      if (review.edits) throw redo;
    };
    try {
      return await this.dispatch(action, input, { ...guarded, intercept: originalConfirm });
    } catch (e) {
      if (e !== redo || !review.edits) throw e;
      ctx.check();
      if (identity() !== baseline) throw Error('审批期间目标已变化，请重新确认。');
      const edits = review.edits;
      validateActionData(edits, action.inputSchema);
      let applied = false;
      return this.dispatch(action, edits, {
        ...ctx,
        intercept: (d) => {
          if (applied || identity() !== baseline) throw Error('审批期间目标已变化。');
          applied = true;
          if (review.target) d.selectNoteTarget?.(review.target);
        },
      });
    }
  }
  private dispatch(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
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
        const accessible =
          ctx.caller.kind === 'agent'
            ? null
            : new Set(
                (snap?.documents ?? store.documents.snapshot())
                  .filter(toolReadable)
                  .map((d) => d.id),
              );
        return store
          .globalSearch(String(input.query))
          .filter((hit) => {
            if (hit.kind === 'document' && accessible && !accessible.has(hit.id)) return false;
            if (!snap) return true;
            if (hit.kind === 'document') {
              if (this.extensions.allowsCategory && !this.extensions.allowsCategory('document'))
                return false;
              const doc = snap.documents.find((d) => d.id === hit.id);
              return (
                !this.excluded(ctx, 'document', hit.id, doc?.systemId) &&
                this.inScope(ctx, 'document', hit.id, doc?.systemId)
              );
            }
            if (hit.kind === 'task') {
              if (this.extensions.allowsCategory && !this.extensions.allowsCategory('task'))
                return false;
              const task = snap.tasks.find((t) => t.id === hit.id);
              return (
                !(task?.systemId && this.excluded(ctx, 'system', task.systemId)) &&
                this.inScope(ctx, 'task', hit.id, task?.systemId)
              );
            }
            if (this.extensions.allowsCategory && !this.extensions.allowsCategory('ledger'))
              return false;
            if (hit.kind === 'system')
              return !this.excluded(ctx, 'system', hit.id) && this.inScope(ctx, 'system', hit.id);
            const sysId = this.ownerSystemId(snap, hit.kind, hit.id);
            return (
              !(sysId && this.excluded(ctx, 'system', sysId)) &&
              Boolean(sysId && this.inScope(ctx, 'system', sysId))
            );
          })
          .slice(0, take)
          .map(({ kind, id, title, context }) => ({ kind, id, title, context }));
      }
      case 'host.tasks.list': {
        const snapshot = store.snapshot(),
          tags = snapshot.taskTags ?? [];
        return snapshot.tasks
          .filter(
            (task) =>
              visible(task) &&
              taskMatches(task, input, tags) &&
              !(task.systemId && this.excluded(ctx, 'system', task.systemId)) &&
              this.inScope(ctx, 'task', task.id, task.systemId) &&
              (!input.status ||
                input.status === 'all' ||
                input.status === (task.completedAt === null ? 'open' : 'completed')),
          )
          .sort((a, b) => b.startedAt - a.startedAt)
          .slice(0, take)
          .map((t) => {
            const { id, title, systemId, startedAt, completedAt } = t;
            return {
              ...taskInfo(t, tags),
              id,
              title,
              startedAt,
              ...(systemId ? { systemId } : {}),
              ...(completedAt === null ? { status: 'open' } : { status: 'completed', completedAt }),
            };
          });
      }
      case 'host.documents.spaces': {
        if (ctx.caller.kind !== 'agent') throw Error('仅提供给授权的 Agent。');
        const config = this.extensions.spaces?.() ?? {},
          snap = store.snapshot(),
          scope = this.extensions.getActiveScope?.();
        return (
          snap.knowledgeSpaces
            ?.filter((s) => s.ready && Object.hasOwn(config, s.id))
            .flatMap((s) => {
              const docs = snap.documents.filter(
                (d) =>
                  d.spaceId === s.id &&
                  !d.deletedAt &&
                  !d.missingAt &&
                  !this.excluded(ctx, 'document', d.id, d.systemId) &&
                  this.inScope(ctx, 'document', d.id, d.systemId),
              );
              if (scope?.locked && !docs.length) return [];
              const directories = ['', ...s.directories].filter(
                (d) =>
                  directoryAllowed(config, s.id, d) &&
                  (!scope?.locked ||
                    docs.some((doc) => !d || doc.relativePath?.startsWith(d + '/'))),
              );
              return [
                {
                  id: s.id,
                  name: s.name,
                  accessMode: s.accessMode,
                  directories: [...new Set(directories)],
                  count: docs.length,
                },
              ];
            }) ?? []
        );
      }
      case 'host.documents.grep':
        return this.grep(input, ctx);
      case 'host.documents.metadata':
      case 'host.tasks.update':
      case 'host.ledger.upsert':
      case 'host.ledger.draft':
        return this.controlledWrite(action, input, ctx);
      case 'host.tasks.get':
        return this.taskDetail(String(input.id), ctx);
      case 'host.documents.list':
        return store
          .snapshot()
          .documents.filter(
            (doc) =>
              visible(doc) &&
              this.documentMatches(doc, input, ctx) &&
              !this.excluded(ctx, 'document', doc.id, doc.systemId) &&
              this.inScope(ctx, 'document', doc.id, doc.systemId),
          )
          .slice(0, take)
          .map((doc) => ({
            id: doc.id,
            title: doc.title,
            updatedAt: doc.updatedAt,
            ...(doc.systemId ? { systemId: doc.systemId } : {}),
            ...(ctx.caller.kind === 'agent' ? fileInfo(doc) : {}),
          }));
      case 'host.documents.get': {
        const doc = this.readDocument(String(input.id), ctx);
        const { id, title, systemId, markdown, updatedAt, deletedAt } = doc;
        if (deletedAt !== null) throw Error('文档不存在或已删除。');
        if (this.excluded(ctx, 'document', id, systemId))
          throw Error('该文档已被标记为禁止 Agent 读取。');
        this.assertInScope(ctx, 'document', id, systemId);
        const view = ctx.caller.kind === 'agent' ? this.agentDocument(doc) : null;
        return {
          id,
          title,
          markdown: view ? view.lines.join('\n') : markdown,
          updatedAt,
          ...(systemId ? { systemId } : {}),
          ...(view
            ? { ...fileInfo(doc), locations: view.sections.map((s) => s.locator).slice(0, 300) }
            : {}),
        };
      }
      case 'host.documents.outline':
        return this.documentOutline(String(input.id), ctx);
      case 'host.documents.read-section':
        return this.documentSection(input, ctx);
      case 'host.documents.references':
        return this.documentReferences(String(input.id), ctx);
      case 'host.ledger.systems':
        return store
          .snapshot()
          .systems.filter(
            (s) =>
              matches(s.name) &&
              !this.excluded(ctx, 'system', s.id) &&
              this.inScope(ctx, 'system', s.id),
          )
          .slice(0, take)
          .map(({ id, name }) => ({ id, name }));
      case 'host.ledger.system-summary': {
        const systemId = String(input.systemId);
        if (this.excluded(ctx, 'system', systemId))
          throw Error('该系统已被标记为禁止 Agent 读取。');
        this.assertInScope(ctx, 'system', systemId);
        return this.summary(systemId);
      }
      case 'host.ledger.system-detail': {
        const systemId = String(input.systemId);
        if (this.excluded(ctx, 'system', systemId))
          throw Error('该系统已被标记为禁止 Agent 读取。');
        this.assertInScope(ctx, 'system', systemId);
        return this.systemDetail(systemId, ctx);
      }
      case 'host.ledger.search-assets':
        return this.searchLedgerAssets(input, ctx);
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
            this.assertInScope(ctx, 'task', task.id, task.systemId);
          } else if (module === 'documents') {
            const doc = store.document(objectId);
            if (doc.deletedAt !== null) throw Error('文档不可用。');
            if (this.excluded(ctx, 'document', doc.id, doc.systemId))
              throw Error('该文档已被标记为禁止 Agent 访问。');
            this.assertInScope(ctx, 'document', doc.id, doc.systemId);
          } else if (module === 'ledger') {
            this.systemName(objectId);
            if (this.excluded(ctx, 'system', objectId))
              throw Error('该系统已被标记为禁止 Agent 访问。');
            this.assertInScope(ctx, 'system', objectId);
          } else throw Error('此页面不支持按对象导航。');
        }
        return this.ui.navigate(target, ctx);
      }
      case 'host.tasks.create':
      case 'host.documents.create':
        return this.create(action, input, ctx);
      case 'host.documents.patch':
        return this.patchDocument(action, input, ctx);
      case 'host.ledger.link-document':
        return this.linkDocument(action, input, ctx);
      case 'host.tasks.append':
        return this.appendTaskNote(action, input, ctx);
      case 'host.preferences.upsert':
        return this.upsertPreference(action, input, ctx);
      default:
        throw Error('工作台动作不存在。');
    }
  }
  private systemName(id: string) {
    const system = this.store.ledger.system(id);
    if (!system) throw Error('系统不存在。');
    return system.name;
  }
  private checkedDoc(id: string, ctx: ActionContext) {
    const doc = this.store.document(id);
    if (
      ctx.caller.kind !== 'agent' ||
      doc.deletedAt !== null ||
      doc.missingAt ||
      doc.fileError ||
      doc.sensitivityStatus === 'pending-review' ||
      this.excluded(ctx, 'document', id, doc.systemId)
    )
      throw Error('文档未授权、失联或待审。');
    this.assertInScope(ctx, 'document', id, doc.systemId);
    return doc;
  }
  private async grep(input: ActionInput, ctx: ActionContext) {
    const doc = this.checkedDoc(String(input.id), ctx);
    const { lines, sections } = this.agentDocument(doc);
    const hits = await grepLines(lines, input, ctx.signal);
    ctx.check();
    if (this.checkedDoc(doc.id, ctx).contentHash !== doc.contentHash)
      throw Error('文档已变化，请重新查询。');
    return {
      id: doc.id,
      title: doc.title,
      hits: hits.map((h) => {
        const loc = sections.find((s) => s.startLine <= h.line && s.endLine >= h.line)?.locator;
        return { ...h, ...(loc ? { locator: loc } : {}) };
      }),
    };
  }
  private async controlledWrite(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    if (ctx.caller.kind !== 'agent') throw Error('只能由授权的 Agent 直接请求。');
    const { store } = this,
      id = String(input.id ?? ''),
      systemId = String(input.systemId ?? '');
    const system = () => {
      if (!systemId) return;
      if (this.excluded(ctx, 'system', systemId)) throw Error('系统已排除。');
      this.assertInScope(ctx, 'system', systemId);
      return this.systemName(systemId);
    };
    const confirm = async (subject: string, markdown: string, diffLines?: AgentDiffLine[]) => {
      const name = system();
      await this.ui.confirm(
        {
          actionId: action.id,
          chain: this.formatChain(action, ctx),
          title: action.title,
          system: name,
          subject,
          markdown,
          diffLines,
        },
        ctx,
      );
      ctx.check();
      if (name !== system()) throw Error('系统已变化，请重新确认。');
    };
    if (action.id === 'host.tasks.update') {
      const read = () => {
        const t = store.task(id);
        if (t.deletedAt !== null || (t.systemId && this.excluded(ctx, 'system', t.systemId)))
          throw Error('任务不可访问。');
        this.assertInScope(ctx, 'task', id, t.systemId);
        return t;
      };
      const task = read();
      await confirm(task.title, JSON.stringify(input, null, 2));
      if (digest(read()) !== digest(task)) throw Error('任务已变化，请重新确认。');
      store.mutate({
        type: 'task.edit',
        id,
        title: task.title,
        content: task.content,
        markdown: task.markdown,
        projectId: null,
        systemId: input.systemId === undefined ? task.systemId : systemId || null,
        ...parsePlanning(input, store.snapshot().taskTags ?? []),
        complete: input.status === undefined ? undefined : input.status === 'completed',
      });
      this.ui.changed('tasks', id);
      return this.taskDetail(id, ctx);
    }
    if (action.id === 'host.documents.metadata') {
      const doc = this.checkedDoc(id, ctx);
      await confirm(doc.title, JSON.stringify(input, null, 2));
      const latest = this.checkedDoc(id, ctx);
      if (latest.updatedAt !== doc.updatedAt || doc.contentHash !== latest.contentHash)
        throw Error('文档已变化，请重新确认。');
      const changed = input.systemId !== undefined && systemId !== (doc.systemId ?? '');
      store.mutate({
        type: 'document.properties',
        id,
        title: doc.title,
        projectId: changed ? null : doc.projectId,
        systemId: changed ? systemId || null : doc.systemId,
        environmentId: changed ? null : doc.environmentId,
        resourceId: changed ? null : doc.resourceId,
        tags: input.tags as string[] | undefined,
      });
      this.ui.changed('documents', id);
      return { id, updated: true };
    }
    if (!systemId || !system()) throw Error('请选择一个系统。');
    rejectSecrets(input);
    if (action.id === 'host.ledger.draft') {
      const imports = this.extensions.imports?.();
      if (!imports || imports.busy || imports.pending) throw Error('请先完成或放弃上次台账导入。');
      if (ctx.caller.kind !== 'agent' || ctx.caller.id !== 'workbench-chat')
        throw Error('请在工作台 Agent 中发起导入。');
      const documentIds = [
        ...((input.documentIds as string[]) ?? []),
        ...(input.documentId ? [String(input.documentId)] : []),
      ];
      const docs = documentIds.map((id) => this.checkedDoc(id, ctx));
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      const candidates = input.candidates
        ? candidatesFor(store, systemId, input.candidates as ActionInput[])
        : [];
      if (!docs.length && !text && !candidates.length)
        throw Error('请选择文档或提供非凭据文本、候选。');
      if (candidates.length && (text || docs.length > 1))
        throw Error('已整理的候选可附带一份来源文档。请将需要提取的文本或多份文档另行送入校对台。');
      if (candidates.length && docs[0]?.systemId && docs[0].systemId !== systemId)
        throw Error('候选只可关联本系统或通用的来源文档。');
      const count = candidates.length;
      await confirm(
        '送入校对台 · ' +
          (count
            ? count + ' 条候选' + (docs.length ? '及 1 份来源' : '')
            : docs.length
              ? docs.length + ' 份文档'
              : '临时文本'),
        '只创建内存草稿。请打开校对台核对，在确认保存前不会写入台账。',
      );
      for (const doc of docs) {
        const fresh = this.checkedDoc(doc.id, ctx);
        if (fresh.contentHash !== doc.contentHash || fresh.updatedAt !== doc.updatedAt)
          throw Error('来源文档已变化。');
      }
      const job = count
        ? imports.stageAgent(systemId, candidates, docs[0]?.id)
        : imports.prepare({ systemId, kind: 'all', documentIds, text }).job!.id;
      this.ui.reviewLedger(systemId, job, count, ctx);
      return { reviewId: job, count, saved: false };
    }
    const plan = planLedger(store, input);
    const revision = digest(plan);
    const diff = Object.entries(plan.fields).flatMap(([key, v]): AgentDiffLine[] => [
      ...(id ? [{ kind: 'del' as const, text: key + ' = ' + plan.before[key] }] : []),
      { kind: 'add', text: key + ' = ' + v },
    ]);
    await confirm(
      (id ? '修改' : '新增') + ' · ' + input.kind,
      JSON.stringify(plan.fields, null, 2),
      diff,
    );
    if (revision !== digest(planLedger(store, input)))
      throw Error('审批期间台账已变化，请重新读取。');
    const result = store.mutate(plan.command);
    const savedId = id || result.createdId!;
    const applied = store.get('revision', 0),
      generation = store.generation;
    if (plan.restore)
      this.extensions.attachLedgerUndo?.(() => {
        if (
          store.generation !== generation ||
          store.get('revision', 0) !== applied ||
          this.excluded(ctx, 'system', systemId)
        )
          throw Error('台账或授权已变化，不能撤销。');
        store.mutate(plan.restore!(savedId));
        this.ui.changed('ledger', systemId);
      });
    this.ui.changed('ledger', systemId);
    return { id: savedId, systemId, fields: plan.fields };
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
  private readDocument(id: string, ctx: ActionContext) {
    if (ctx.caller.kind === 'agent') return this.store.document(id);
    const summary = this.store.documents.summary(id);
    if (!toolReadable(summary)) throw Error('该文档不在工具的读取范围内。');
    const doc = this.store.document(id);
    if (
      doc.spaceId &&
      (doc.fileError ||
        doc.contentHash !== summary.contentHash ||
        (doc.sensitivityStatus !== 'approved' &&
          inspectCredentials(doc.markdown.split(/\r?\n/)).length))
    ) {
      throw Error('该文档不在工具的读取范围内。');
    }
    return doc;
  }
  private documentMatches(doc: DocumentSummary, input: ActionInput, ctx: ActionContext) {
    if (ctx.caller.kind !== 'agent')
      return toolReadable(doc) && !Object.keys(fileFilters).some((key) => input[key] !== undefined);
    return filterFile(doc, input);
  }
  private agentDocument(doc: DocumentRecord) {
    const { doc: anchor } = this.store.knowledge.file(doc.id);
    if (doc.fileError || anchor.contentHash !== doc.contentHash)
      throw Error('文件已变化，请刷新后读取。');
    if (doc.mediaKind === 'note' && doc.extension !== 'txt') {
      const { lines, sections } = this.parseSections(doc.markdown);
      return {
        lines,
        sections: sections.map((s) => ({
          ...s,
          locator: (s.level
            ? { type: 'heading', label: s.title, anchor: s.title }
            : {
                type: 'line',
                label: '第 ' + s.startLine + ' 行',
                anchor: String(s.startLine),
              }) as KnowledgeLocator,
        })),
      };
    }
    const parsed = this.store.knowledge.parsed(doc.id);
    const lines: string[] = [],
      sections: Array<{
        index: number;
        level: number;
        title: string;
        startLine: number;
        endLine: number;
        locator: KnowledgeLocator;
      }> = [];
    for (const part of parsed?.sections ?? []) {
      const startLine = lines.length + 1,
        locator = part.locator;
      lines.push('## ' + locator.label);
      for (const line of stripLocalImages(
        part.text + (part.notes ? '\n讲稿\n' + part.notes : ''),
      ).split('\n'))
        lines.push(line);
      sections.push({
        index: sections.length,
        level: 2,
        title: locator.label,
        startLine,
        endLine: lines.length,
        locator,
      });
    }
    if (!sections.length && doc.extension === 'txt') {
      const source = stripLocalImages(doc.markdown).split('\n');
      return {
        lines: source,
        sections: [
          {
            index: 0,
            level: 0,
            title: '正文',
            startLine: 1,
            endLine: source.length,
            locator: { type: 'line', anchor: '1', label: '第 1 行' } as KnowledgeLocator,
          },
        ],
      };
    }
    return { lines, sections };
  }
  private parseSections(markdown: string) {
    return scanMarkdownSections(stripLocalImages(markdown));
  }
  private taskDetail(taskId: string, ctx: ActionContext) {
    const task = this.store.task(taskId);
    if (task.deletedAt !== null) throw Error('任务不存在或已删除。');
    if (task.systemId && this.excluded(ctx, 'system', task.systemId))
      throw Error('该任务所属系统已被标记为禁止 Agent 读取。');
    this.assertInScope(ctx, 'task', task.id, task.systemId);
    const snap = this.store.snapshot();
    const sysName = task.systemId
      ? snap.systems.find((s) => s.id === task.systemId)?.name
      : undefined;
    const tagMap = new Map((snap.taskTags ?? []).map((t) => [t.id, t.name]));
    const tags = (task.tagIds ?? [])
      .map((id) => tagMap.get(id))
      .filter((v): v is string => Boolean(v));
    const markdown = this.isAgentChain(ctx) ? stripLocalImages(task.markdown) : task.markdown;
    return {
      id: task.id,
      title: task.title,
      ...(task.systemId ? { systemId: task.systemId } : {}),
      ...(sysName ? { systemName: sysName } : {}),
      status: task.completedAt === null ? ('open' as const) : ('completed' as const),
      startedAt: task.startedAt,
      ...(task.completedAt !== null ? { completedAt: task.completedAt } : {}),
      ...(task.dueAt ? { dueAt: task.dueAt } : {}),
      tags,
      markdown,
    };
  }
  private documentReferences(docId: string, ctx: ActionContext) {
    if (this.extensions.allowsCategory && !this.extensions.allowsCategory('document'))
      throw Error('当前策略未允许读取知识文档。');
    const doc = this.store.document(docId);
    if (doc.deletedAt !== null) throw Error('文档不存在或已删除。');
    if (this.excluded(ctx, 'document', doc.id, doc.systemId))
      throw Error('该文档已被标记为禁止 Agent 读取。');
    this.assertInScope(ctx, 'document', doc.id, doc.systemId);
    const snap = this.store.snapshot();
    const sysMap = new Map(snap.systems.map((s) => [s.id, s.name]));
    const envMap = new Map(snap.environments.map((e) => [e.id, e.name]));
    const svcMap = new Map(snap.services.map((s) => [s.id, s]));
    const referencedBy: Array<{
      ownerKind: 'service' | 'node' | 'operation';
      ownerId: string;
      ownerName: string;
      systemId: string;
      systemName: string;
      serviceName?: string;
      environment?: string;
    }> = [];

    for (const svc of snap.services) {
      if (this.excluded(ctx, 'system', svc.systemId) || !this.inScope(ctx, 'system', svc.systemId))
        continue;
      if ((svc.documentIds ?? []).includes(doc.id)) {
        referencedBy.push({
          ownerKind: 'service',
          ownerId: svc.id,
          ownerName: svc.name,
          systemId: svc.systemId,
          systemName: sysMap.get(svc.systemId) ?? '',
        });
      }
    }
    for (const node of snap.deploymentNodes) {
      const svc = svcMap.get(node.serviceId);
      if (
        !svc ||
        this.excluded(ctx, 'system', svc.systemId) ||
        !this.inScope(ctx, 'system', svc.systemId)
      )
        continue;
      if ((node.documentIds ?? []).includes(doc.id)) {
        referencedBy.push({
          ownerKind: 'node',
          ownerId: node.id,
          ownerName: node.name,
          systemId: svc.systemId,
          systemName: sysMap.get(svc.systemId) ?? '',
          serviceName: svc.name,
          environment: envMap.get(node.environmentId) ?? '',
        });
      }
    }
    for (const op of snap.operations) {
      if (this.excluded(ctx, 'system', op.systemId) || !this.inScope(ctx, 'system', op.systemId))
        continue;
      if (op.documentId === doc.id) {
        referencedBy.push({
          ownerKind: 'operation',
          ownerId: op.id,
          ownerName: op.name,
          systemId: op.systemId,
          systemName: sysMap.get(op.systemId) ?? '',
          environment: op.environmentId ? (envMap.get(op.environmentId) ?? '') : '',
        });
      }
    }
    const sysName = doc.systemId ? sysMap.get(doc.systemId) : undefined;
    return {
      id: doc.id,
      title: doc.title,
      ...(doc.systemId ? { systemId: doc.systemId } : {}),
      ...(sysName ? { systemName: sysName } : {}),
      referencedBy,
    };
  }
  private searchLedgerAssets(input: ActionInput, ctx: ActionContext) {
    const query = String(input.query ?? '')
      .trim()
      .normalize('NFKC')
      .toLowerCase();
    const kindFilter = input.kind ? String(input.kind) : '';
    const addressFilter = String(input.address ?? '')
      .trim()
      .normalize('NFKC')
      .toLowerCase();
    const portFilter = String(input.port ?? '').trim();
    const usernameFilter = String(input.username ?? '')
      .trim()
      .normalize('NFKC')
      .toLowerCase();
    const systemFilter = input.systemId ? String(input.systemId) : '';
    const maxResults = Math.max(1, Math.min(50, Number(input.limit ?? 20)));

    if (
      !query &&
      !kindFilter &&
      !addressFilter &&
      !portFilter &&
      !usernameFilter &&
      !systemFilter
    ) {
      throw Error('请至少提供一个检索条件（query、kind、address、port、username 或 systemId）。');
    }
    if (systemFilter && this.excluded(ctx, 'system', systemFilter)) {
      return [];
    }

    const snap = this.store.snapshot();
    const sysMap = new Map(snap.systems.map((s) => [s.id, s]));
    const envMap = new Map(snap.environments.map((e) => [e.id, e.name]));
    const resMap = new Map(snap.resources.map((r) => [r.id, r]));
    const svcMap = new Map(snap.services.map((s) => [s.id, s]));
    const scopes = new Map(snap.scopes.map((s) => [`${s.kind}:${s.ownerId}`, s]));
    const scopeMeta = (kind: string, ownerId: string, fallbackEnvId?: string | null) => {
      const s = scopes.get(`${kind}:${ownerId}`);
      const envIds = s ? s.environmentIds : fallbackEnvId ? [fallbackEnvId] : [];
      return {
        environments: envIds.map((eid) => envMap.get(eid) ?? eid),
        tags: s?.tags ?? [],
      };
    };
    const matchText = (hay: string) =>
      !query || hay.normalize('NFKC').toLowerCase().includes(query);

    const results: Array<Record<string, unknown>> = [];
    const visibleSystem = (sysId: string) =>
      (!systemFilter || sysId === systemFilter) &&
      sysMap.has(sysId) &&
      !this.excluded(ctx, 'system', sysId) &&
      this.inScope(ctx, 'system', sysId);

    const wantServices = !kindFilter || kindFilter === 'service';
    const wantNodes = !kindFilter || kindFilter === 'node';
    const wantResources =
      !kindFilter ||
      kindFilter === 'resource' ||
      ['database', 'redis', 'server', 'other'].includes(kindFilter);
    const wantAccess = !kindFilter || kindFilter === 'access';
    const wantOps = !kindFilter || kindFilter === 'operation';
    const wantAccounts = !kindFilter || kindFilter === 'account';

    if (wantResources && !usernameFilter) {
      for (const res of snap.resources) {
        if (!visibleSystem(res.systemId)) continue;
        if (kindFilter && kindFilter !== 'resource' && res.kind !== kindFilter) continue;
        const connText = resourceConnectionText(res, snap.resources);
        const connAddresses = (res.connections ?? []).map((c) => c.address).join(' ');
        const connPorts = (res.connections ?? []).map((c) => c.port).join(' ');
        const addrHay = `${res.address} ${connAddresses} ${connText}`
          .normalize('NFKC')
          .toLowerCase();
        const portHay = `${res.port} ${connPorts}`;
        if (addressFilter && !addrHay.includes(addressFilter)) continue;
        if (
          portFilter &&
          !portHay.split(/\s+/).includes(portFilter) &&
          !connText.includes(portFilter)
        )
          continue;
        const fieldsText = Object.entries(res.fields)
          .map(([k, v]) => `${k}:${v}`)
          .join(' ');
        const sysName = sysMap.get(res.systemId)!.name;
        const fullHay = `${sysName} ${res.name} ${res.kind} ${addrHay} ${portHay} ${fieldsText} ${res.notes}`;
        if (!matchText(fullHay)) continue;
        results.push({
          assetKind: `resource:${res.kind}`,
          id: res.id,
          name: res.name,
          systemId: res.systemId,
          systemName: sysName,
          address: res.address,
          port: res.port,
          connectionSummary: connText,
          notes: res.notes,
          fields: res.fields,
          ...scopeMeta('resource', res.id, res.environmentId),
        });
        if (results.length >= maxResults) return results;
      }
    }

    if (wantNodes && !usernameFilter) {
      for (const node of snap.deploymentNodes) {
        const svc = svcMap.get(node.serviceId);
        if (!svc || !visibleSystem(svc.systemId)) continue;
        const server = node.serverId ? resMap.get(node.serverId) : undefined;
        const addr = node.address || server?.address || '';
        if (addressFilter && !addr.normalize('NFKC').toLowerCase().includes(addressFilter))
          continue;
        if (portFilter && node.port !== portFilter) continue;
        const fieldsText = Object.entries(node.fields ?? {})
          .map(([k, v]) => `${k}:${v}`)
          .join(' ');
        const sysName = sysMap.get(svc.systemId)!.name;
        const fullHay = `${sysName} ${svc.name} ${node.name} ${addr} ${node.port} ${fieldsText} ${node.notes}`;
        if (!matchText(fullHay)) continue;
        results.push({
          assetKind: 'node',
          id: node.id,
          name: node.name,
          serviceName: svc.name,
          systemId: svc.systemId,
          systemName: sysName,
          environments: [envMap.get(node.environmentId) ?? ''].filter(Boolean),
          address: addr,
          port: node.port,
          notes: node.notes,
          fields: node.fields ?? {},
        });
        if (results.length >= maxResults) return results;
      }
    }

    if (wantServices && !addressFilter && !portFilter && !usernameFilter) {
      for (const svc of snap.services) {
        if (!visibleSystem(svc.systemId)) continue;
        const sysName = sysMap.get(svc.systemId)!.name;
        const fullHay = `${sysName} ${svc.name} ${svc.repository} ${svc.notes}`;
        if (!matchText(fullHay)) continue;
        results.push({
          assetKind: 'service',
          id: svc.id,
          name: svc.name,
          systemId: svc.systemId,
          systemName: sysName,
          repository: svc.repository,
          notes: svc.notes,
          ...scopeMeta('service', svc.id),
        });
        if (results.length >= maxResults) return results;
      }
    }

    if (wantAccess && !portFilter && !usernameFilter) {
      for (const acc of snap.accessEntries) {
        if (!visibleSystem(acc.systemId)) continue;
        const urls = acc.addresses.map((a) => `${a.label}:${a.url}`).join(' ');
        if (addressFilter && !urls.normalize('NFKC').toLowerCase().includes(addressFilter))
          continue;
        const sysName = sysMap.get(acc.systemId)!.name;
        const fullHay = `${sysName} ${acc.name} ${urls} ${acc.notes}`;
        if (!matchText(fullHay)) continue;
        results.push({
          assetKind: 'access',
          id: acc.id,
          name: acc.name,
          systemId: acc.systemId,
          systemName: sysName,
          addresses: acc.addresses,
          notes: acc.notes,
          ...scopeMeta('access', acc.id, acc.environmentId),
        });
        if (results.length >= maxResults) return results;
      }
    }

    if (wantOps && !addressFilter && !portFilter && !usernameFilter) {
      for (const op of snap.operations) {
        if (!visibleSystem(op.systemId)) continue;
        const sysName = sysMap.get(op.systemId)!.name;
        const fieldsText = Object.entries(op.fields ?? {})
          .map(([k, v]) => `${k}:${v}`)
          .join(' ');
        const fullHay = `${sysName} ${op.name} ${op.kind} ${op.frequency} ${op.status} ${fieldsText} ${op.notes}`;
        if (!matchText(fullHay)) continue;
        results.push({
          assetKind: `operation:${op.kind}`,
          id: op.id,
          name: op.name,
          systemId: op.systemId,
          systemName: sysName,
          frequency: op.frequency,
          status: op.status,
          notes: op.notes,
          ...scopeMeta('operation', op.id, op.environmentId),
        });
        if (results.length >= maxResults) return results;
      }
    }

    if (wantAccounts && !addressFilter && !portFilter) {
      for (const acct of snap.accounts) {
        if (!visibleSystem(acct.systemId)) continue;
        if (
          usernameFilter &&
          !acct.username.normalize('NFKC').toLowerCase().includes(usernameFilter)
        )
          continue;
        const sysName = sysMap.get(acct.systemId)!.name;
        const ownerRes = acct.resourceId ? resMap.get(acct.resourceId)?.name : undefined;
        const fullHay = `${sysName} ${acct.name} ${acct.username} ${ownerRes ?? ''} ${acct.notes}`;
        if (!matchText(fullHay)) continue;
        // Strictly ordinary account metadata; Vault secrets are NEVER queried or returned.
        results.push({
          assetKind: 'account',
          id: acct.id,
          name: acct.name,
          username: acct.username,
          secretKinds: acct.secretKinds,
          notes: acct.notes,
          systemId: acct.systemId,
          systemName: sysName,
          ...(ownerRes ? { resourceName: ownerRes } : {}),
          environments: acct.environmentId
            ? [envMap.get(acct.environmentId) ?? ''].filter(Boolean)
            : [],
        });
        if (results.length >= maxResults) return results;
      }
    }

    return results;
  }
  private documentOutline(docId: string, ctx: ActionContext) {
    const doc = this.readDocument(docId, ctx);
    if (doc.deletedAt !== null) throw Error('文档不存在或已删除。');
    if (this.excluded(ctx, 'document', doc.id, doc.systemId))
      throw Error('该文档已被标记为禁止 Agent 读取。');
    this.assertInScope(ctx, 'document', doc.id, doc.systemId);
    const { lines, sections } =
      ctx.caller.kind === 'agent' ? this.agentDocument(doc) : this.parseSections(doc.markdown);
    const cleaned = lines.join('\n');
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
    const doc = this.readDocument(String(input.id), ctx);
    if (doc.deletedAt !== null) throw Error('文档不存在或已删除。');
    if (this.excluded(ctx, 'document', doc.id, doc.systemId))
      throw Error('该文档已被标记为禁止 Agent 读取。');
    this.assertInScope(ctx, 'document', doc.id, doc.systemId);
    const view = ctx.caller.kind === 'agent' ? this.agentDocument(doc) : null;
    const { lines, sections } = view ?? this.parseSections(doc.markdown);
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
    if (slice.length > 12_000)
      slice = slice.slice(0, 12_000) + '\n…（分段内容已截断，请缩小行范围继续读取）';
    return {
      id: doc.id,
      title: doc.title,
      ...(doc.systemId ? { systemId: doc.systemId } : {}),
      startLine,
      endLine,
      totalLines: lines.length,
      text: slice,
      ...(view
        ? {
            locations: view.sections
              .filter(
                (s) =>
                  s.endLine >= startLine &&
                  s.startLine <= Math.min(endLine, startLine + slice.split('\n').length - 1),
              )
              .map((s) => s.locator)
              .slice(0, 200),
          }
        : {}),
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
    const scope = this.isAgentChain(ctx) ? (this.extensions.getActiveScope?.() ?? null) : null;
    if (scope?.locked && systemId && !scope.systemIds.has(systemId)) {
      return { mode: 'keyword' as const, hits: [] };
    }
    const filtered = Object.keys(fileFilters).some((key) => input[key] !== undefined);
    const matching = filtered
      ? new Set(
          this.store
            .snapshot()
            .documents.filter((doc) => filterFile(doc, input))
            .map((doc) => doc.id),
        )
      : null;
    const allowedChunkFilter =
      scope?.locked || filtered
        ? (chunk: {
            kind: 'document' | 'ledger' | 'task' | 'guidance';
            objectId: string;
            systemId: string | null;
          }) => {
            if (matching && (chunk.kind !== 'document' || !matching.has(chunk.objectId)))
              return false;
            if (chunk.kind === 'guidance') return false;
            if (chunk.kind === 'ledger') return this.inScope(ctx, 'system', chunk.objectId);
            if (chunk.kind === 'document')
              return this.inScope(ctx, 'document', chunk.objectId, chunk.systemId);
            return this.inScope(ctx, 'task', chunk.objectId, chunk.systemId);
          }
        : undefined;
    const focusSystemIds =
      scope && !scope.locked && scope.systemIds.size ? [...scope.systemIds] : undefined;
    if (this.extensions.knowledgeSearch) {
      return this.extensions.knowledgeSearch(query, {
        kind,
        systemId,
        focusSystemIds,
        allowedChunkFilter,
        limit,
        signal: ctx.signal,
      });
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
          'document' | 'ledger' | 'task',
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
    const envNames = new Map(data.environments.filter(inSystem).map((e) => [e.id, e.name]));
    const resMap = new Map(data.resources.filter(inSystem).map((r) => [r.id, r]));
    const scopes = new Map(
      data.scopes.filter(inSystem).map((scope) => [scope.kind + ':' + scope.ownerId, scope]),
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
    const task = action.id === 'host.tasks.create';
    const agentNote = !task && this.isAgentChain(ctx);
    const checkSystem = () => {
      if (systemId && this.isAgentChain(ctx)) {
        if (this.excluded(ctx, 'system', systemId)) throw Error('系统已排除。');
        this.assertInScope(ctx, 'system', systemId);
      }
    };
    checkSystem();
    const extension = input.extension === 'txt' ? 'txt' : 'md';
    let target: NoteTarget | undefined;
    const chooseTarget = (candidate?: NoteTarget) => {
      const options = this.extensions.noteTargets?.() ?? [];
      const match =
        candidate === undefined
          ? options[0]
          : options.find(
              (t) => t.spaceId === candidate?.spaceId && t.directory === candidate?.directory,
            );
      if (!match) throw Error('请选择已授权且可读写的知识空间和目录，只读空间无法创建笔记。');
      this.store.knowledge.spaces.root(match.spaceId, true);
      if (systemId && this.excluded(ctx, 'system', systemId))
        throw Error('此系统已禁止 Agent 访问。');
      return (target = match);
    };
    if (agentNote) {
      if (input.directory !== undefined && !input.spaceId)
        throw Error('指定目录时须同时提供空间标识。');
      chooseTarget(
        input.spaceId
          ? { spaceId: String(input.spaceId), directory: String(input.directory ?? '') }
          : undefined,
      );
      if (extractLocalImageTokens(markdown).size) throw Error('请移除未验证的本地图片引用。');
    } else if (
      input.spaceId !== undefined ||
      input.directory !== undefined ||
      input.extension !== undefined
    )
      throw Error('该调用不支持指定本地目录或扩展名。');
    if (/workbench-asset:|\x00/i.test(markdown)) throw Error('请移除本地附件引用或无效字符。');
    await this.ui.confirm(
      {
        actionId: action.id,
        chain: this.formatChain(action, ctx),
        title: action.title,
        subject: title,
        ...(target
          ? { noteTarget: target, noteExtension: extension, selectNoteTarget: chooseTarget }
          : {}),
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
    checkSystem();
    const initial = { title, content, markdown };
    if (agentNote) chooseTarget(target);
    const { createdId } = this.store.mutate(
      task
        ? {
            type: 'task.create',
            draft: {
              ...initial,
              ...parsePlanning(input, this.store.snapshot().taskTags ?? []),
              projectId: null,
              systemId,
            },
            consumeDraft: false,
          }
        : { type: 'document.create', initial, context: { systemId }, ...target, extension },
    );
    this.ui.changed(task ? 'tasks' : 'documents');
    return { id: createdId };
  }
  private formatChain(action: ActionDescriptor, ctx: ActionContext): string[] {
    const chain = [...ctx.caller.parents, ctx.caller]
      .filter((person) => person.kind !== 'host')
      .map((person) =>
        person.kind === 'external-tool'
          ? this.registry.tool(person.id).name + ' (' + person.id + ')'
          : person.id,
      );
    return [...chain, action.title];
  }
  private computePatchedMarkdown(
    docMarkdown: string,
    mode: 'replace_snippet' | 'replace_section' | 'append',
    oldSnippet: string,
    sectionTitle: string,
    newContent: string,
  ): string {
    const normalizedOrig = docMarkdown.replace(/\r\n?/g, '\n');
    const normalizedNew = newContent.replace(/\r\n?/g, '\n');

    if (mode === 'append') {
      const trimmedNew = normalizedNew.trim();
      if (!trimmedNew) throw Error('追加内容不能为空。');
      return normalizedOrig
        ? normalizedOrig +
            (normalizedOrig.endsWith('\n\n') ? '' : normalizedOrig.endsWith('\n') ? '\n' : '\n\n') +
            trimmedNew
        : trimmedNew;
    }

    if (mode === 'replace_snippet') {
      const target = oldSnippet.replace(/\r\n?/g, '\n');
      if (!target.trim()) throw Error('精确片段替换必须提供非空的原片段。');
      if (/workbench-asset:/i.test(target)) {
        throw Error(
          '目标修订区间包含本地图片附件，为防止图片丢失已拦截替换；请仅替换图片之外的文本片段或改为文末追加。',
        );
      }
      if (target.trim() === normalizedOrig.trim())
        throw Error('请使用局部片段替换，禁止整篇覆盖。');
      const firstIdx = normalizedOrig.indexOf(target);
      if (firstIdx < 0) throw Error('未在当前文档中找到完全匹配的原片段，请重新读取文档后再试。');
      const secondIdx = normalizedOrig.indexOf(target, firstIdx + 1);
      if (secondIdx >= 0) throw Error('原片段在文档中出现多次，请提供更多上下文确保唯一匹配。');
      return (
        normalizedOrig.slice(0, firstIdx) +
        normalizedNew +
        normalizedOrig.slice(firstIdx + target.length)
      );
    }

    // replace_section (uses unified fenced-code-safe section scanner)
    const wantHeading = sectionTitle.replace(/^\s*#{1,6}\s+/, '').trim();
    if (!wantHeading) throw Error('按章节替换必须提供目标章节标题。');
    const { lines: rawLines, sections: allSections } = scanMarkdownSections(normalizedOrig);
    const sections = allSections.filter((s) => s.level > 0);
    const exactMatches = sections.filter((s) => s.title === wantHeading);
    const matched = exactMatches.length
      ? exactMatches
      : sections.filter((s) => s.title.toLowerCase() === wantHeading.toLowerCase());
    if (matched.length === 0) throw Error(`未在文档中找到标题为「${wantHeading}」的章节。`);
    if (matched.length > 1)
      throw Error(`文档中存在多个同名章节「${wantHeading}」，请改用精确片段替换。`);

    const sec = matched[0];
    const targetSlice = rawLines.slice(sec.startLine - 1, sec.endLine).join('\n');
    if (/workbench-asset:/i.test(targetSlice)) {
      throw Error(
        '目标修订章节包含本地图片附件，为防止图片丢失已拦截替换；请仅替换图片之外的文本片段或改为文末追加。',
      );
    }
    const replacementLines = /^\s*#{1,6}\s+/.test(normalizedNew.trimStart())
      ? normalizedNew.split('\n')
      : [rawLines[sec.startLine - 1], ...normalizedNew.split('\n')];
    return [
      ...rawLines.slice(0, sec.startLine - 1),
      ...replacementLines,
      ...rawLines.slice(sec.endLine),
    ].join('\n');
  }
  private async patchDocument(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    const docId = stringField(input.id, 128);
    const mode = stringField(input.mode, 32) as 'replace_snippet' | 'replace_section' | 'append';
    const newContent = markdownField(input.newContent, 100000, true);
    const oldSnippet = input.oldSnippet !== undefined ? markdownField(input.oldSnippet, 50000) : '';
    const sectionTitle =
      input.sectionTitle !== undefined ? stringField(input.sectionTitle, 300) : '';
    const reason = input.reason !== undefined ? stringField(input.reason, 300).trim() : '';
    if (/workbench-asset:|\x00/i.test(newContent)) throw Error('请移除本地附件引用或无效字符。');

    // Flush any pending unsaved editor buffer before reading baseline version!
    await this.extensions.flushRenderer?.();
    ctx.check();

    const { doc: anchor } = this.store.knowledge.file(docId, true);
    if (anchor.mediaKind !== 'note' || !['md', 'markdown', 'txt'].includes(anchor.extension))
      throw Error('文件资料只读，仅支持修订 Markdown 或 TXT 原生笔记。');
    if (anchor.extension === 'txt' && mode === 'replace_section')
      throw Error('纯文本笔记请使用片段替换或文末追加。');
    const doc = this.store.document(docId);
    const matchesVersion = (row: DocumentRecord) =>
      !row.fileError &&
      row.spaceId === anchor.spaceId &&
      row.relativePath === anchor.relativePath &&
      row.fileMtime === anchor.fileMtime &&
      row.contentHash === anchor.contentHash;
    if (!matchesVersion(doc)) throw Error('文档的磁盘版本已变化，请先刷新后重新读取。');
    if (doc.deletedAt !== null) throw Error('文档不存在或已删除。');
    if (this.excluded(ctx, 'document', doc.id, doc.systemId))
      throw Error('该文档已被标记为禁止 Agent 访问。');
    this.assertInScope(ctx, 'document', doc.id, doc.systemId);

    if (typeof input.expectedUpdatedAt === 'number' && input.expectedUpdatedAt !== doc.updatedAt) {
      throw Error('文档已被修改（版本不一致），请重新读取最新内容后再发起修订。');
    }

    const baselineUpdatedAt = doc.updatedAt;
    const baselineMarkdown = doc.markdown;
    const normalized = this.computePatchedMarkdown(
      baselineMarkdown,
      mode,
      oldSnippet,
      sectionTitle,
      newContent,
    );
    const nextMarkdown = baselineMarkdown.includes('\r\n')
      ? normalized.replace(/\n/g, '\r\n')
      : normalized;
    if (normalized === baselineMarkdown.replace(/\r\n?/g, '\n')) {
      throw Error('修订后文档内容未发生变化。');
    }

    // Strict local image integrity check: every full Markdown image token & asset URL count must stay intact.
    const beforeTokens = extractLocalImageTokens(baselineMarkdown);
    const afterTokens = extractLocalImageTokens(nextMarkdown);
    if (afterTokens.size > beforeTokens.size) throw Error('请勿加入未验证的本地图片引用。');
    for (const [token, count] of beforeTokens) {
      if ((afterTokens.get(token) ?? 0) !== count) {
        throw Error(
          '目标修订区间触及本地图片附件语法，为防止图片丢失已拦截替换；请改为替换图片外文本或文末追加。',
        );
      }
    }

    const diffLines = computeLineDiff(baselineMarkdown, nextMarkdown, 5001);
    if (diffLines.length > 5000) throw Error('修订内容过多，请分为较小的局部修改后再审批。');
    const system = doc.systemId ? this.systemName(doc.systemId) : undefined;
    const modeLabel =
      mode === 'append'
        ? '文末追加'
        : mode === 'replace_section'
          ? `章节修订「${sectionTitle}」`
          : '局部替换';
    const summaryText = reason ? `${modeLabel}：${reason}` : modeLabel;

    await this.ui.confirm(
      {
        actionId: action.id,
        chain: this.formatChain(action, ctx),
        title: action.title,
        subject: `${this.store.knowledge.spaces.get(doc.spaceId).name} / ${doc.relativePath}（${summaryText}）`,
        markdown: diffLines
          .map((l) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '} ${l.text}`)
          .join('\n'),
        system,
        diffLines,
      },
      ctx,
    );
    ctx.check();

    // Flush any edits typed while waiting for approval, then re-verify optimistic lock!
    await this.extensions.flushRenderer?.();
    ctx.check();

    const latest = this.store.document(docId);
    if (latest.deletedAt !== null) throw Error('文档已被删除，修订已取消。');
    if (!matchesVersion(latest)) throw Error('等待确认期间磁盘文件已被修改，已拦截旧修订。');
    if (this.excluded(ctx, 'document', latest.id, latest.systemId))
      throw Error('文档已被标记为禁止 Agent 访问，修订已取消。');
    if (latest.updatedAt !== baselineUpdatedAt || latest.markdown !== baselineMarkdown) {
      throw Error('等待确认期间文档已被手动修改，已拦截旧修订以防覆盖；请重新读取后再试。');
    }

    const parsedContent = await this.parse(nextMarkdown, ctx);
    ctx.check();

    // Re-check once more after async parse
    const latestAfterParse = this.store.document(docId);
    if (
      latestAfterParse.deletedAt !== null ||
      !matchesVersion(latestAfterParse) ||
      this.excluded(ctx, 'document', latestAfterParse.id, latestAfterParse.systemId) ||
      latestAfterParse.updatedAt !== baselineUpdatedAt ||
      latestAfterParse.markdown !== baselineMarkdown
    ) {
      throw Error('文档在保存前发生了并发修改，已拦截旧修订以防覆盖。');
    }

    this.store.mutate({
      type: 'document.edit',
      id: latest.id,
      fileMtime: anchor.fileMtime,
      contentHash: anchor.contentHash,
      title: latest.title,
      markdown: nextMarkdown,
      content: parsedContent,
      projectId: latest.projectId,
      systemId: latest.systemId,
      environmentId: latest.environmentId,
      resourceId: latest.resourceId,
    });
    const saved = this.store.document(docId);
    this.extensions.onDocumentPatched?.({
      documentId: saved.id,
      documentTitle: saved.title || '未命名文档',
      previousMarkdown: baselineMarkdown,
      previousUpdatedAt: baselineUpdatedAt,
      appliedUpdatedAt: saved.updatedAt,
      appliedVersion: {
        fileMtime: saved.fileMtime!,
        contentHash: saved.contentHash!,
        spaceId: saved.spaceId!,
        relativePath: saved.relativePath!,
      },
      status: 'available',
    });
    this.ui.changed('documents', saved.id);
    return {
      id: saved.id,
      title: saved.title,
      mode,
      updatedAt: saved.updatedAt,
    };
  }
  private async linkDocument(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    const ownerKind = stringField(input.ownerKind, 16) as 'service' | 'node';
    const ownerId = stringField(input.ownerId, 128);
    const documentId = stringField(input.documentId, 128);
    const snap = this.store.snapshot();

    let ownerName = '';
    let ownerSystemId = '';
    if (ownerKind === 'service') {
      const svc = snap.services.find((s) => s.id === ownerId);
      if (!svc) throw Error('服务不存在。');
      ownerName = `服务「${svc.name}」`;
      ownerSystemId = svc.systemId;
    } else {
      const node = snap.deploymentNodes.find((n) => n.id === ownerId);
      if (!node) throw Error('部署节点不存在。');
      const svc = snap.services.find((s) => s.id === node.serviceId);
      if (!svc) throw Error('部署节点所属服务不存在。');
      ownerName = `部署节点「${svc.name} / ${node.name}」`;
      ownerSystemId = svc.systemId;
    }

    if (this.excluded(ctx, 'system', ownerSystemId))
      throw Error('目标系统已被标记为禁止 Agent 访问。');
    this.assertInScope(ctx, 'system', ownerSystemId);

    const doc = this.store.document(documentId);
    if (doc.deletedAt !== null) throw Error('文档不存在或已删除。');
    if (this.excluded(ctx, 'document', doc.id, doc.systemId))
      throw Error('该文档已被标记为禁止 Agent 访问。');
    this.assertInScope(ctx, 'document', doc.id, doc.systemId);
    if (doc.systemId !== null && doc.systemId !== ownerSystemId) {
      throw Error('只能关联本系统文档或通用文档（遵循 ADR 0013 文档引用规则）。');
    }

    const currentRefs = readDocumentRefs(this.store.db, ownerKind, ownerId);
    if (currentRefs.includes(doc.id)) {
      return { ownerKind, ownerId, documentId: doc.id, linked: true, alreadyLinked: true };
    }

    const system = this.systemName(ownerSystemId);
    await this.ui.confirm(
      {
        actionId: action.id,
        chain: this.formatChain(action, ctx),
        title: action.title,
        subject: `将文档「${doc.title || '未命名文档'}」关联到${ownerName}`,
        markdown: `目标对象：${ownerName}\n所属系统：${system}\n关联文档：${doc.title || '未命名文档'}（不复制正文，仅建立可移除引用）`,
        system,
      },
      ctx,
    );
    ctx.check();

    // Re-verify owner, document, and exclusion state right before committing to prevent orphan refs!
    const latestSnap = this.store.snapshot();
    const ownerStillValid =
      ownerKind === 'service'
        ? latestSnap.services.some((s) => s.id === ownerId && s.systemId === ownerSystemId)
        : latestSnap.deploymentNodes.some((n) => {
            if (n.id !== ownerId) return false;
            const svc = latestSnap.services.find((s) => s.id === n.serviceId);
            return svc?.systemId === ownerSystemId;
          });
    if (!ownerStillValid) throw Error('目标服务或部署节点已被删除或变更，文档引用关联已取消。');
    if (this.excluded(ctx, 'system', ownerSystemId))
      throw Error('目标系统已被标记为禁止 Agent 访问，关联已取消。');
    const latestDoc = this.store.document(documentId);
    if (latestDoc.deletedAt !== null) throw Error('目标文档已被删除，关联已取消。');
    if (this.excluded(ctx, 'document', latestDoc.id, latestDoc.systemId))
      throw Error('目标文档已被标记为禁止 Agent 访问，关联已取消。');

    const latestRefs = readDocumentRefs(this.store.db, ownerKind, ownerId);
    if (!latestRefs.includes(doc.id)) {
      this.store.db.exec('BEGIN IMMEDIATE');
      try {
        saveDocumentRefs(this.store.db, ownerKind, ownerId, ownerSystemId, [...latestRefs, doc.id]);
        this.store.markChanged();
        this.store.db.exec('COMMIT');
      } catch (cause) {
        this.store.db.exec('ROLLBACK');
        throw cause;
      }
      this.ui.changed('ledger', ownerSystemId);
    }
    return { ownerKind, ownerId, documentId: doc.id, linked: true, alreadyLinked: false };
  }
  private async appendTaskNote(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    const taskId = stringField(input.id, 128);
    const note = markdownField(input.note, 20000, true).trim();
    if (!note) throw Error('进展记录内容不能为空。');
    if (/workbench-asset:|\x00/i.test(note)) throw Error('请移除本地附件引用或无效字符。');

    await this.extensions.flushRenderer?.();
    ctx.check();

    const task = this.store.task(taskId);
    if (task.deletedAt !== null) throw Error('任务不存在或已删除。');
    if (task.systemId && this.excluded(ctx, 'system', task.systemId))
      throw Error('该任务所属系统已被标记为禁止 Agent 访问。');
    this.assertInScope(ctx, 'task', task.id, task.systemId);

    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const entry = `**进展记录（${stamp}）**\n\n${note}`;
    const baselineMarkdown = task.markdown;
    const nextMarkdown = baselineMarkdown.trim()
      ? `${baselineMarkdown.trimEnd()}\n\n---\n\n${entry}`
      : entry;
    const diffLines = computeLineDiff(baselineMarkdown, nextMarkdown);
    const system = task.systemId ? this.systemName(task.systemId) : undefined;

    await this.ui.confirm(
      {
        actionId: action.id,
        chain: this.formatChain(action, ctx),
        title: action.title,
        subject: task.title,
        markdown: entry,
        system,
        diffLines,
      },
      ctx,
    );
    ctx.check();

    await this.extensions.flushRenderer?.();
    ctx.check();

    const latest = this.store.task(taskId);
    if (latest.deletedAt !== null) throw Error('任务已被删除，追加已取消。');
    if (latest.systemId && this.excluded(ctx, 'system', latest.systemId))
      throw Error('该任务所属系统已被标记为禁止 Agent 访问，追加已取消。');
    if (latest.markdown !== baselineMarkdown) {
      throw Error('等待确认期间任务正文已被手动修改，已拦截以防覆盖；请重新读取后再试。');
    }
    const content = await this.parse(nextMarkdown, ctx);
    ctx.check();

    const latestAfterParse = this.store.task(taskId);
    if (
      latestAfterParse.deletedAt !== null ||
      (latestAfterParse.systemId && this.excluded(ctx, 'system', latestAfterParse.systemId)) ||
      latestAfterParse.markdown !== baselineMarkdown
    ) {
      throw Error('任务在保存前发生了并发修改，已拦截以防覆盖。');
    }

    this.store.mutate({
      type: 'task.edit',
      id: latest.id,
      title: latest.title,
      content,
      markdown: nextMarkdown,
      projectId: latest.projectId,
      systemId: latest.systemId,
      dueAt: latest.dueAt,
      urgentAt: latest.urgentAt,
      tagIds: latest.tagIds,
    });
    this.ui.changed('tasks', latest.id);
    return { id: latest.id, title: latest.title, appended: true };
  }
  private async upsertPreference(action: ActionDescriptor, input: ActionInput, ctx: ActionContext) {
    if (!this.extensions.upsertPreference) throw Error('工作偏好存储不可用。');
    const category = stringField(
      input.category,
      32,
    ) as import('../../src/agent-types').AgentPreferenceCategory;
    const content = stringField(input.content, 200).trim();
    if (!content) throw Error('常用约定内容不能为空。');
    const prefId = input.id ? stringField(input.id, 64) : undefined;
    // Validate category & 30-item cap BEFORE showing an approval card!
    this.extensions.validatePreferenceUpsert?.({ id: prefId, category, content });
    await this.ui.confirm(
      {
        actionId: action.id,
        chain: this.formatChain(action, ctx),
        title: action.title,
        subject: `[${category}] ${content.slice(0, 60)}`,
        markdown: `分类：${category}\n内容：${content}`,
      },
      ctx,
    );
    ctx.check();
    return this.extensions.upsertPreference({ id: prefId, category, content });
  }
}
