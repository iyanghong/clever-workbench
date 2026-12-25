import { randomUUID } from 'node:crypto';
import { choice, integer, object, text } from '../src/action-schema';
import type { ActionSchema } from '../src/marketplace-types';
import type { ChatToolDef, ProviderChatMessage } from './agent/providers';
import type { ImportAccess } from './ledger-import-gate';
import type { ParsedLedgerFile } from './ledger-import-source';
import { validateActionData } from './marketplace/validation';
import {
  type ImportCandidate,
  type ImportDraft,
  type LedgerImportState,
} from '../src/ledger-import-types';
import { importChanges, importTargets } from '../src/ledger-import-matches';
import { importCandidateProblems } from '../src/ledger-import-review';
import { validateLedgerImport } from './ledger-import-save';
import { normalizeImportCandidates } from './ledger-import-model';
import { inspectCredentials } from './knowledge/sensitive';
import type { Snapshot } from '../src/types';

const range = {
  start: { ...integer, minimum: 1 },
  limit: { ...integer, minimum: 1, maximum: 100 },
  query: { ...text, maxLength: 120 },
};
const ids: ActionSchema = { type: 'array', items: { ...text, maxLength: 100 }, maxItems: 100 };
const readers: ChatToolDef[] = [
  {
    name: 'read_import',
    description:
      '按序号分页查看已脱敏的来源，outline 返回章节与行号，query 搜索内容。start 从 1 开始。',
    inputSchema: object({ ...range, outline: { type: 'boolean' } }, []),
  },
  {
    name: 'read_ledger',
    description:
      '分页读取本次目标系统获准使用的非凭据台账，environmentsOnly 只读环境。传 nextStart 作为下一页 start。',
    inputSchema: object({ ...range, environmentsOnly: { type: 'boolean' } }, []),
  },
];
const edits: ChatToolDef[] = [
  {
    name: 'read_draft',
    description: '查看候选、来源 ID、待建环境及校验问题，按 start 和 limit 分页。',
    inputSchema: object(range, []),
  },
  {
    name: 'edit_draft',
    description:
      '只改内存候选。change 批量改字段或用 newEnvironment 建环境并映射，environmentIds 为空数组表示通用。merge 合并到首个 id，split 将 partIds 中的附属记录分离到新名称；skip 跳过，restore 恢复。recommend 用 targetId 推荐更新。create 用 records 传提取格式的 JSON 字符串（含 candidates 数组，每个字段带 source 和 value）。',
    inputSchema: object(
      {
        action: choice(
          'change',
          'merge',
          'split',
          'skip',
          'restore',
          'recommend',
          'create',
          'removeEnvironment',
        ),
        ids,
        partIds: ids,
        environmentIds: ids,
        tags: ids,
        newEnvironment: { ...text, maxLength: 100 },
        name: { ...text, maxLength: 1000 },
        notes: { ...text, maxLength: 10000 },
        address: { ...text, maxLength: 1000 },
        port: { ...text, maxLength: 5 },
        targetId: text,
        records: { ...text, maxLength: 100000 },
      },
      ['action'],
    ),
  },
];
function read<T>(values: T[], args: Record<string, unknown>) {
  const start = Number(args.start ?? 1) - 1,
    query = String(args.query ?? '').toLowerCase();
  const hits = query
    ? values.filter((v) => JSON.stringify(v).toLowerCase().includes(query))
    : values;
  // Keep records intact across pages. Slicing the serialized response can
  // leave an invalid JSON string and lose the offset needed to resume.
  const items: unknown[] = [];
  let remaining = 24000;
  for (const hit of hits.slice(start, start + Number(args.limit ?? 40))) {
    const json = JSON.stringify(hit);
    if (json.length > remaining) {
      if (!items.length) items.push({ truncated: true, preview: json.slice(0, 8000) });
      break;
    }
    items.push(hit);
    remaining -= json.length + 1;
  }
  const end = start + items.length;
  return {
    total: hits.length,
    start: start + 1,
    items,
    nextStart: end < hits.length ? end + 1 : undefined,
  };
}
export function ledgerPage(access: ImportAccess, args: Record<string, unknown>) {
  if (args.environmentsOnly) return read(access.environments, args);
  const environments =
    JSON.stringify(access.environments).length <= 5000
      ? access.environments
      : {
          total: access.environments.length,
          hint: '使用 read_ledger 的 environmentsOnly 分页读取',
        };
  return { environments, ...read(access.targets, args) };
}
export function ensurePublic(value: unknown, secrets: Iterable<Buffer>) {
  const serialized = JSON.stringify(value);
  if (
    inspectCredentials([serialized]).length ||
    /-----BEGIN [^-]*PRIVATE KEY|\bsk-[\w-]{12,}|\bBearer\s+[^\s]+/i.test(serialized)
  )
    throw Error('发现疑似凭据，请移除后重试。密码仅可在校对台的密码栏填写。');
  for (const b of secrets)
    if (b.length >= 4 && serialized.includes(b.toString()))
      throw Error('内容包含来源密码或不支持的凭据，请先移除。');
}

// The provider and tool wire format are shared with ordinary Agent turns. This
// bounded loop deliberately has no session DB, write broker or attachment store.
export async function importTurn(
  access: ImportAccess,
  file: ParsedLedgerFile,
  messages: ProviderChatMessage[],
  signal: AbortSignal,
  draft?: DraftTools,
) {
  const tools = draft ? [...readers, ...edits] : readers;
  for (let step = 0; step < 12; step++) {
    const response = await access.chat(messages, tools, signal);
    if (!response.toolCalls.length) return response;
    if (response.toolCalls.length > 24) throw Error('一次工具调用过多，请分批调整。');
    messages.push({ role: 'assistant', content: response.content, toolCalls: response.toolCalls });
    for (const call of response.toolCalls) {
      const tool = tools.find((t) => t.name === call.name);
      if (!tool) throw Error('导入会话不允许执行此动作。');
      const args = call.arguments;
      validateActionData(args, tool.inputSchema);
      let result: unknown;
      if (call.name === 'read_import') {
        result = args.outline
          ? read(
              file.blocks.map((b) => ({
                location: b.location,
                first: b.rows[0]?.[0],
                rows: b.rows.length,
              })),
              args,
            )
          : read(file.sources, args);
      } else if (call.name === 'read_ledger') result = ledgerPage(access, args);
      else if (draft) result = call.name === 'read_draft' ? draft.read(args) : draft.edit(args);
      messages.push({
        role: 'tool',
        name: call.name,
        toolCallId: call.id,
        content: JSON.stringify(result),
      });
    }
  }
  throw Error('本轮读取次数过多，请缩小范围后重试。');
}

export class DraftTools {
  readonly targets;
  private sources;
  private first;
  constructor(
    private job: LedgerImportState,
    private file: ParsedLedgerFile,
    private snapshot: Snapshot,
    readonly draft: ImportDraft,
    private access: ImportAccess,
    private secrets: Map<string, Buffer>,
  ) {
    this.first = structuredClone(draft);
    this.targets = importTargets(snapshot, job.systemId);
    this.sources = new Map(file.sources.map((s) => [s.id, s]));
    this.validate();
  }
  private validate() {
    const { candidates, newEnvironments } = this.draft;
    if (
      !Array.isArray(candidates) ||
      !Array.isArray(newEnvironments) ||
      JSON.stringify(this.draft).length > 4000000
    )
      throw Error('草稿格式无效或过大。');
    // A first pass may legitimately find no rows. Creation must still pass
    // the full validator before the first candidate enters the review queue.
    if (!candidates.length && !newEnvironments.length) return;
    const envs = new Set(
      this.snapshot.environments.filter((e) => e.systemId === this.job.systemId).map((e) => e.id),
    );
    validateLedgerImport({
      systemId: this.job.systemId,
      id: this.job.id,
      kind: this.job.kind,
      newEnvironments,
      candidates: candidates.map((r) => ({ ...r, selected: true })),
      passwords: {},
      sensitiveValues: Array.from(this.secrets.values(), (v) => v.toString()),
    });
    const names = new Set(
      this.snapshot.environments.filter((e) => envs.has(e.id)).map((e) => e.name.toLowerCase()),
    );
    for (const e of newEnvironments) {
      if (names.has(e.name.trim().toLowerCase())) throw Error('环境名称重复。');
      names.add(e.name.trim().toLowerCase());
      envs.add(e.tempId);
    }
    const byId = new Map(candidates.map((c) => [c.id, c]));
    for (const c of candidates) {
      if (
        !Array.isArray(c.sourceIds) ||
        !c.sourceIds.length ||
        c.sourceIds.some((id) => !this.sources.has(id)) ||
        c.environmentIds?.some((id) => !envs.has(id))
      )
        throw Error('候选来源或环境已失效。');
      if (c.update && !this.targets.some((t) => t.id === c.update?.targetId && t.kind === c.kind))
        throw Error('更新目标不属于当前系统或类型不匹配。');
      for (const a of [c, ...c.accounts])
        if (a.passwordRef && this.sources.get(a.passwordRef)?.hidden !== 'password')
          throw Error('密码引用无效。');
      for (const ref of [c.service, c.owner, c.server, ...c.connections.map((x) => x.server)])
        if (
          ref &&
          ('candidate' in ref
            ? !byId.has(ref.candidate)
            : !this.targets.some((t) => t.id === ref.existing))
        )
          throw Error('关联对象不属于本次导入。');
    }
    ensurePublic(this.publicDraft(), this.secrets.values());
  }
  private publicDraft() {
    return this.draft.candidates.map(({ advice, update, ...c }) => ({
      ...c,
      update: update ? { targetId: update.targetId, fields: update.fields } : undefined,
    }));
  }
  read(args: Record<string, unknown>) {
    const { candidates, newEnvironments } = this.draft;
    const snapshot = {
      ...this.snapshot,
      environments: [
        ...this.snapshot.environments,
        ...newEnvironments.map((e) => ({
          id: e.tempId,
          name: e.name,
          systemId: this.job.systemId,
          createdAt: 0,
          notes: '',
        })),
      ],
    };
    const problems = importCandidateProblems(
      snapshot,
      this.job.systemId,
      this.job.kind,
      candidates,
    );
    return {
      newEnvironments,
      ...read(
        this.publicDraft().map((c) => ({ ...c, problems: problems[c.id] })),
        args,
      ),
    };
  }
  edit(args: Record<string, unknown>) {
    const rows = this.draft.candidates;
    const selected = ((args.ids as string[]) ?? []).map((id) => {
      const row = rows.find((c) => c.id === id);
      if (!row) throw Error('请指定当前候选的有效编号。');
      return row;
    });
    const first = selected[0];
    const operation = args.action;
    if (new Set(selected).size !== selected.length) throw Error('候选编号重复。');
    if (args.newEnvironment) {
      const name = String(args.newEnvironment).trim();
      const tempId = 'new:' + randomUUID();
      this.draft.newEnvironments.push({ tempId, name });
      args = { ...args, environmentIds: [tempId] };
    }
    const touch = (r: ImportCandidate) => {
      r.reviewed = false;
      r.confirmDuplicate = false;
    };
    if (operation === 'create') {
      const result = normalizeImportCandidates(
        JSON.parse(String(args.records)),
        this.file,
        this.job.kind,
        randomUUID() + '-',
        rows,
      );
      if (!result.candidates.length || result.candidates.some((r) => !r.name || r.warnings.length))
        throw Error('新增候选需要可核对的原文与合法密码引用。');
      rows.push(...result.candidates);
    } else if (operation === 'removeEnvironment') {
      const id = String(args.targetId);
      if (rows.some((r) => r.environmentIds?.includes(id)))
        throw Error('请先调整仍使用此环境的候选。');
      this.draft.newEnvironments = this.draft.newEnvironments.filter((e) => e.tempId !== id);
    } else if (operation === 'change') {
      if (!first && !args.newEnvironment) throw Error('请指定待调整的候选。');
      for (const r of selected) {
        for (const key of ['name', 'notes', 'address', 'port', 'environmentIds', 'tags'] as const)
          if (args[key] !== undefined) {
            if (
              key === 'port' &&
              args.port &&
              (!/^\d+$/.test(String(args.port)) ||
                Number(args.port) < 1 ||
                Number(args.port) > 65535)
            )
              throw Error('端口无效。');
            if (key === 'name' && !String(args.name).trim()) throw Error('名称不能为空。');
            Object.assign(r, { [key]: args[key] });
            if (key === 'environmentIds' && r.update) r.update.environmentOverride = true;
          }
        touch(r);
      }
    } else if (!first) throw Error('请指定待调整的候选。');
    else if (operation === 'merge') {
      if (
        selected.length < 2 ||
        selected.some((r) => r.kind !== first.kind || r.update || !r.selected) ||
        first.kind === 'account'
      )
        throw Error('只可合并同类型的普通新增候选。');
      const merged = new Set(selected.slice(1).map((r) => r.id));
      for (const r of selected.slice(1)) {
        first.accounts.push(...r.accounts);
        first.connections.push(...r.connections);
        first.addresses.push(...r.addresses);
        first.sourceIds = [...new Set([...first.sourceIds, ...r.sourceIds])];
        first.tags = [...new Set([...first.tags, ...r.tags])];
        first.environmentNames = [...new Set([...first.environmentNames, ...r.environmentNames])];
        first.notes = [...new Set([first.notes, r.notes].filter(Boolean))].join('\n');
        first.fields = { ...r.fields, ...first.fields };
        first.address ||= r.address;
        first.port ||= r.port;
        first.repository ||= r.repository;
        if (JSON.stringify(first.environmentIds) !== JSON.stringify(r.environmentIds))
          first.environmentIds = null;
      }
      this.draft.candidates = rows.filter((c) => !merged.has(c.id));
      for (const row of this.draft.candidates)
        for (const ref of [
          row.service,
          row.server,
          row.owner,
          ...row.connections.map((c) => c.server),
        ])
          if (ref && 'candidate' in ref && merged.has(ref.candidate)) {
            ref.candidate = first.id;
            touch(row);
          }
      touch(first);
    } else if (operation === 'split') {
      if (first.update || !args.name) throw Error('拆分新增候选需要新名称。');
      const child = { ...structuredClone(first), id: randomUUID(), name: String(args.name) };
      const parts = new Set(args.partIds as string[]);
      if (!parts.size) throw Error('请选择要拆分的附属记录。');
      for (const key of ['accounts', 'connections', 'addresses'] as const) {
        Object.assign(child, { [key]: first[key].filter((p) => parts.has(p.id)) });
        Object.assign(first, { [key]: first[key].filter((p) => !parts.has(p.id)) });
      }
      if (child.accounts.length + child.connections.length + child.addresses.length !== parts.size)
        throw Error('附属记录无效。');
      touch(first);
      touch(child);
      rows.push(child);
    } else if (operation === 'recommend') {
      const t = this.targets.find(
        (t) =>
          t.id === args.targetId &&
          t.kind === first.kind &&
          this.access.targets.some((x) => x.id === t.id),
      );
      if (!t) throw Error('请指定允许读取的同类型更新目标。');
      const fields = importChanges(first, t).map((d) => d.key);
      first.advice = {
        location: first.advice?.location ?? '',
        section: '',
        environmentIds: first.environmentIds ?? [],
        environmentReason: '',
        peerIds: [],
        existingIds: [t.id],
        action: 'update',
        targetId: t.id,
        modelTargetId: t.id,
        fields,
        evidence: 'Agent 建议比对这些字段，请逐项决定。',
      };
      touch(first);
    } else
      for (const r of selected) {
        r.selected = operation === 'restore';
        r.reviewed = !r.selected;
        r.confirmDuplicate = false;
      }
    this.validate();
    return { count: this.draft.candidates.length, summary: this.summary() };
  }
  summary() {
    const rows = this.draft.candidates,
      old = new Map(this.first.candidates.map((c) => [c.id, c]));
    const fields = new Set<string>();
    const changed = rows.filter((c) => {
      const prev = old.get(c.id);
      if (!prev) return false;
      for (const [key, label] of Object.entries({
        name: '名称',
        tags: '标签',
        environmentIds: '环境',
        notes: '说明',
        address: '地址',
        port: '端口',
        accounts: '账号',
        connections: '连接',
        addresses: '入口地址',
        advice: '更新建议',
      })) {
        if (JSON.stringify(Reflect.get(c, key)) !== JSON.stringify(Reflect.get(prev, key)))
          fields.add(label);
      }
      return JSON.stringify(prev) !== JSON.stringify(c);
    });
    const added = rows.filter((c) => !old.has(c.id)).length;
    const skipped = changed.filter((c) => !c.selected).length;
    return (
      '新增 ' +
      added +
      ' 条，修改 ' +
      (changed.length - skipped) +
      ' 条，合并 ' +
      (old.size + added - rows.length) +
      ' 条，跳过 ' +
      skipped +
      ' 条' +
      (fields.size ? ' · ' + [...fields].join('、') : '') +
      ' · 待建环境 ' +
      this.draft.newEnvironments.length +
      ' 个'
    );
  }
}
