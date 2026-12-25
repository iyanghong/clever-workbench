import { Worker } from 'node:worker_threads';
import { choice, integer, object, text } from '../../src/action-schema';
import { taskTimeBoundary, validateTaskTime, type TaskTime } from '../../src/task-time';
import type { TaskSummary } from '../../src/types';
import type { TaskTag } from '../../src/task-tags';
import type { ActionInput, ActionSchema } from '../../src/marketplace-types';
import type { ActionRegistry } from './actions';
import { ledgerImportKinds } from '../../src/ledger-import-types';

const names: ActionSchema = {
  type: 'array',
  items: { ...text, maxLength: 80, minLength: 1 },
  maxItems: 50,
};
const time = { ...text, description: 'YYYY-MM-DD 或本地 YYYY-MM-DDTHH:mm，空字符串清除' };
export const planning = {
  dueAt: time,
  urgentAt: time,
  tagIds: names,
  tags: { ...names, description: '已存在的任务颜色标签名称' },
};
export const taskFilter = {
  tag: text,
  tagId: text,
  timing: choice('urgent', 'overdue', 'all'),
  from: { ...integer, description: '开始时间下界，毫秒' },
  to: { ...integer, description: '开始时间上界，毫秒' },
};
const labels = (t: TaskSummary, tags: TaskTag[]) =>
  tags.filter((tag) => t.tagIds?.includes(tag.id)).map((tag) => tag.name);
export function taskInfo(t: TaskSummary, tags: TaskTag[]) {
  const now = Date.now(),
    open = t.completedAt === null;
  const overdue = !!(open && t.dueAt && now >= taskTimeBoundary(t.dueAt, true));
  const urgent = !!(open && !overdue && t.urgentAt && now >= taskTimeBoundary(t.urgentAt));
  return {
    tagIds: t.tagIds ?? [],
    tags: labels(t, tags),
    ...(t.dueAt ? { dueAt: t.dueAt } : {}),
    ...(t.urgentAt ? { urgentAt: t.urgentAt } : {}),
    urgent,
    overdue,
  };
}
export function taskMatches(t: TaskSummary, i: ActionInput, tags: TaskTag[]) {
  const info = taskInfo(t, tags);
  return (
    (!i.tagId || info.tagIds.includes(String(i.tagId))) &&
    (!i.tag || info.tags.includes(String(i.tag))) &&
    (!i.timing || i.timing === 'all' || (i.timing === 'urgent' ? info.urgent : info.overdue)) &&
    t.startedAt >= Number(i.from ?? 0) &&
    t.startedAt <= Number(i.to ?? Infinity)
  );
}
export function parsePlanning(input: ActionInput, tags: TaskTag[]) {
  function parse(raw: unknown): TaskTime | null | undefined {
    if (raw === undefined) return;
    if (raw === '') return null;
    const value = String(raw);
    const t: TaskTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)
      ? { kind: 'time', value: Date.parse(value) }
      : { kind: 'date', value };
    validateTaskTime(t);
    return t;
  }
  const tagIds = input.tags
    ? (input.tags as string[]).map((name) => {
        const tag = tags.find((t) => t.name === name);
        if (!tag)
          throw Error('请使用已有的任务颜色标签。可选 ' + tags.map((t) => t.name).join('、'));
        return tag.id;
      })
    : (input.tagIds as string[] | undefined);
  return { dueAt: parse(input.dueAt), urgentAt: parse(input.urgentAt), tagIds };
}
export const ledgerFields = {
  name: text,
  notes: text,
  address: text,
  port: text,
  repository: text,
  username: text,
  environmentId: text,
  serviceId: text,
  resourceId: text,
  accessId: text,
  frequency: text,
  status: choice('active', 'inactive', 'unverified'),
  mode: choice('fixed', 'scheduled'),
  count: text,
};
export function registerAgentActions(registry: ActionRegistry) {
  const add = (
    domain: string,
    name: string,
    permission: string,
    title: string,
    properties: Record<string, ActionSchema>,
    required: string[],
    write = false,
  ) =>
    registry.addHost(domain, 'host:' + domain + ':' + permission, {
      name,
      title,
      description: title,
      mode: domain === 'ledger' && name === 'draft' ? 'ui' : 'headless',
      effect: write ? 'write' : 'read',
      inputSchema: object(properties, required),
    });
  add(
    'tasks',
    'update',
    'edit',
    '调整任务状态、计划时间、颜色标签与系统归属',
    { id: text, systemId: text, status: choice('completed', 'open'), ...planning },
    ['id'],
    true,
  );
  add('documents', 'spaces', 'read', '查询授权知识空间、目录和文档统计', {}, []);
  add(
    'documents',
    'grep',
    'read',
    '在指定知识文档内精确或正则查找，返回行号与位置',
    {
      id: text,
      query: { ...text, minLength: 1, maxLength: 256 },
      regex: { type: 'boolean' },
      limit: { ...integer, minimum: 1, maximum: 100 },
    },
    ['id', 'query'],
  );
  add(
    'documents',
    'metadata',
    'edit',
    '调整知识文档标签与系统归属，不改写原文件',
    { id: text, tags: names, systemId: text },
    ['id'],
    true,
  );
  const kind = choice(...Object.keys(ledgerImportKinds));
  add(
    'ledger',
    'upsert',
    'write',
    '新增或局部修改一条非凭据台账，修改时提供记录 id',
    { systemId: text, kind, id: text, fields: object(ledgerFields, []) },
    ['systemId', 'kind', 'fields'],
    true,
  );
  add(
    'ledger',
    'draft',
    'write',
    '按授权文档 ID、非凭据文本或候选创建单系统临时导入草稿，只返回校对台卡片',
    {
      systemId: text,
      documentId: text,
      documentIds: { type: 'array', minItems: 1, maxItems: 20, items: text },
      text: { type: 'string', maxLength: 16000 },
      candidates: {
        type: 'array',
        minItems: 1,
        maxItems: 100,
        items: object({ kind, ...ledgerFields, environmentNames: names, tags: names }, [
          'kind',
          'name',
        ]),
      },
    },
    ['systemId'],
    true,
  );
}

// Run untrusted regexes outside the Electron main thread. The script is fixed, only data is passed.
export function grepLines(lines: string[], input: ActionInput, signal: AbortSignal) {
  if (lines.reduce((n, s) => n + s.length, 0) > 10_000_000) throw Error('文本过大，请分段读取。');
  return new Promise<{ line: number; column: number; text: string }[]>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(
      `
   const {parentPort,workerData:{lines,query,regex,limit}}=require('node:worker_threads')
   const pattern=regex?new RegExp(query,'u'):null,out=[]
   for(let i=0;i<lines.length&&out.length<limit;i++){
     const line=lines[i],pos=pattern?line.search(pattern):line.indexOf(query)
     if(pos>=0)out.push({line:i+1,column:pos+1,text:line.slice(Math.max(0,pos-100),pos+260)})
   }
   parentPort.postMessage(out)
  `,
      {
        eval: true,
        workerData: { lines, query: input.query, regex: input.regex, limit: input.limit ?? 30 },
        resourceLimits: { maxOldGenerationSizeMb: 96 },
      },
    );
    const stop = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      void worker.terminate();
    };
    const abort = () => {
      stop();
      reject(Error('检索已停止或超时，请简化正则表达式。'));
    };
    const timer = setTimeout(abort, 1500);
    signal.addEventListener('abort', abort, { once: true });
    worker
      .once('message', (rows) => {
        stop();
        resolve(rows);
      })
      .once('error', () => {
        stop();
        reject(Error('检索失败，请检查正则表达式。'));
      });
  });
}
