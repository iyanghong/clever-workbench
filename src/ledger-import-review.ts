import {
  importTargets,
  importChanges,
  sameEnvironment,
  reviewMatches,
} from './ledger-import-matches';
import { environmentsOverlap } from './ledger-workspace-types';
import type { Snapshot } from './types';
import { importUrlProblem } from './ledger-import-url';
import {
  ledgerImportKinds,
  ledgerImportFieldKinds,
  type ImportCandidate,
  type ImportReference,
  type LedgerImportKind,
} from './ledger-import-types';

export function importReferenceTarget(
  snapshot: Snapshot,
  candidates: ImportCandidate[],
  reference: ImportReference | null,
) {
  if (!reference) return null;
  if ('candidate' in reference) {
    const item = candidates.find(
      (candidate) => candidate.id === reference.candidate && candidate.selected,
    );
    return item ? { id: item.id, kind: item.kind, name: item.name, systemId: null } : null;
  }
  const resource = snapshot.resources.find((item) => item.id === reference.existing);
  if (resource) return { ...resource, kind: resource.kind };
  const access = snapshot.accessEntries.find((item) => item.id === reference.existing);
  if (access) return { ...access, kind: 'access' as const };
  const service = snapshot.services.find((item) => item.id === reference.existing);
  return service ? { ...service, kind: 'service' as const } : null;
}

// Mirrors the owner tables used by WorkspaceLedger.saveScope. Services have
// system-wide names. Nodes and accounts use their parent as an additional key.
function conflictingNames(
  snapshot: Snapshot,
  rows: ImportCandidate[],
  targets: ReturnType<typeof importTargets>,
) {
  const conflicts = new Set<string>();
  const groups = new Map<string, { row?: string; env: string[] | null; target?: string }[]>();
  function add(
    kind: LedgerImportKind,
    name: string,
    env: string[] | null,
    owner: string,
    row?: string,
    target?: string,
  ) {
    if (!name.trim()) return;
    const table = ['server', 'database', 'redis', 'other'].includes(kind)
      ? 'resource'
      : ['job', 'backup'].includes(kind)
        ? 'operation'
        : kind;
    const key = JSON.stringify([
      table,
      owner,
      name.trim().replace(/[A-Z]/g, (c) => c.toLowerCase()),
    ]);
    const old = groups.get(key) ?? [];
    for (const entry of old) {
      if (target && entry.target === target) continue;
      if (kind !== 'service' && !environmentsOverlap(env, entry.env)) continue;
      if (row) conflicts.add(row);
      if (entry.row) conflicts.add(entry.row);
    }
    old.push({ row, env, target });
    groups.set(key, old);
  }
  const owners = new Map<string, string>();
  for (const n of snapshot.deploymentNodes) owners.set(n.id, n.serviceId);
  for (const a of snapshot.accounts) owners.set(a.id, a.resourceId || a.accessId || '');
  const byId = new Map(targets.map((t) => [t.id, t]));
  for (const t of targets)
    add(t.kind, t.name, t.environmentIds, owners.get(t.id) ?? '', undefined, t.id);
  for (const row of rows) {
    if (!row.selected) continue;
    const target = row.update && byId.get(row.update.targetId);
    const ref = row.kind === 'node' ? row.service : row.kind === 'account' ? row.owner : null;
    const owner = target
      ? (owners.get(target.id) ?? '')
      : ref
        ? 'existing' in ref
          ? ref.existing
          : (rows.find((r) => r.id === ref.candidate)?.update?.targetId ?? ref.candidate)
        : '';
    const env =
      target && !row.update?.environmentOverride ? target.environmentIds : row.environmentIds;
    const name = target && !row.update?.fields.includes('name') ? target.name : row.name;
    add(row.kind, name, env, owner, row.id, target?.id);
  }
  return conflicts;
}
export function lowRiskIds(
  snapshot: Snapshot,
  systemId: string,
  kind: LedgerImportKind | 'all',
  rows: ImportCandidate[],
  edits: Record<string, string>,
) {
  const targets = importTargets(snapshot, systemId);
  const problems = importCandidateProblems(
    snapshot,
    systemId,
    kind,
    rows.map((r) => (r.selected ? { ...r, reviewed: true } : r)),
  );
  return new Set(
    rows
      .filter(
        (r) =>
          r.selected &&
          !r.update &&
          !r.warnings.length &&
          !problems[r.id].length &&
          ![r, ...r.accounts].some((a) => a.passwordRef || edits[a.id]) &&
          !reviewMatches(r, rows, targets, snapshot).some((m) => m.strong),
      )
      .map((r) => r.id),
  );
}

export function importCandidateProblems(
  snapshot: Snapshot,
  systemId: string,
  kind: LedgerImportKind | 'all',
  candidates: ImportCandidate[],
) {
  const result: Record<string, string[]> = {};
  const allTargets = importTargets(snapshot, systemId);
  const conflicts = conflictingNames(snapshot, candidates, allTargets);
  const targets = new Map(allTargets.map((t) => [t.id, t]));
  for (const candidate of candidates) {
    const errors: string[] = [];
    result[candidate.id] = errors;
    if (!candidate.selected) continue;
    if (!candidate.name.trim()) errors.push('请填写名称');
    if (conflicts.has(candidate.id))
      errors.push('同名记录的适用范围重叠，请转为更新已有、修改名称或调整环境，或跳过本条');
    if (!candidate.reviewed) errors.push('请核对来源并确认本条资料');
    if (kind !== 'all' && candidate.kind !== kind) errors.push('超出本次所选类型');
    const effectiveEnvironments =
      candidate.update && !candidate.update.environmentOverride
        ? (targets.get(candidate.update.targetId)?.environmentIds ?? null)
        : candidate.environmentIds;
    if (effectiveEnvironments === null) errors.push('请明确选择环境或系统通用');
    else {
      if (
        effectiveEnvironments.some(
          (id) =>
            !snapshot.environments.some(
              (environment) => environment.id === id && environment.systemId === systemId,
            ),
        )
      )
        errors.push('环境不属于当前系统');
      if (['node', 'job', 'backup'].includes(candidate.kind) && effectiveEnvironments.length > 1)
        errors.push('此类型只能选择一个环境');
      if (candidate.kind === 'node' && effectiveEnvironments.length !== 1)
        errors.push('部署节点需要明确环境');
    }
    for (const [index, address] of candidate.addresses.entries()) {
      if (
        candidate.update &&
        !candidate.update.fields.includes('url:' + address.id) &&
        !candidate.update.fields.includes('addAddress:' + address.id)
      )
        continue;
      const problem = importUrlProblem(address.url);
      if (problem) errors.push(`地址 ${index + 1}：${problem}`);
    }
    if (candidate.update) {
      const t = targets.get(candidate.update.targetId);
      if (!t || t.kind !== candidate.kind) errors.push('请选择当前系统的同类型更新目标');
      else {
        const changes = new Set(candidate.update.fields);
        const accounts = [...(t.attachedAccounts ?? [])];
        for (const a of candidate.accounts)
          if (changes.has('addAccount:' + a.id)) {
            if (
              !a.name.trim() ||
              accounts.some(
                (x) =>
                  x.name.trim().toLowerCase() === a.name.trim().toLowerCase() ||
                  (a.username.trim() && x.username === a.username.trim()),
              )
            )
              errors.push('追加账号的用途或用户名重复，请修改或取消勾选');
            accounts.push(a);
          }
        for (const a of candidate.connections)
          if (changes.has('addConnection:' + a.id)) {
            if (!a.label.trim()) errors.push('请填写新连接名称');
            if (a.port && (!/^\d+$/.test(a.port) || +a.port < 1 || +a.port > 65535))
              errors.push('端口应为 1 到 65535，或留空');
            if (a.server) {
              const server = importReferenceTarget(snapshot, candidates, a.server);
              if (server?.kind !== 'server' || (server.systemId && server.systemId !== systemId))
                errors.push('新连接的服务器无效');
            }
          }
        if (candidate.addresses.some((a) => changes.has('addAddress:' + a.id) && !a.label.trim()))
          errors.push('请填写新地址名称');
        if (
          !candidate.update.fields.length &&
          sameEnvironment(t.environmentIds, effectiveEnvironments ?? [])
        )
          errors.push('请选择要更新的字段或调整环境，也可以跳过');
        if (
          candidate.update.fields.some((k) => !importChanges(candidate, t).some((d) => d.key === k))
        )
          errors.push('所选字段已变化，请重新核对');
        if (
          candidates.some((o) => o.selected && o.id !== candidate.id && o.update?.targetId === t.id)
        )
          errors.push('多行指向同一更新目标，请保留一项');
        if (
          t.kind === 'account' &&
          (t.ownerBound
            ? !sameEnvironment(t.environmentIds, effectiveEnvironments ?? [])
            : effectiveEnvironments?.length !== 1)
        )
          errors.push('独立账号需选择一个环境，附属账号随所属对象展示');
      }
      continue;
    }
    const reference = (
      value: ImportReference | null,
      kinds: LedgerImportKind[],
      label: string,
      required = false,
    ) => {
      if (!value) {
        if (required) errors.push(`请选择${label}`);
        return;
      }
      const target = importReferenceTarget(snapshot, candidates, value);
      if (
        !target ||
        !kinds.includes(target.kind) ||
        (target.systemId && target.systemId !== systemId)
      )
        errors.push(`${label}无效、未勾选或不在本系统`);
    };
    if (candidate.kind === 'node') {
      reference(candidate.service, ['service'], '所属服务', true);
      reference(candidate.server, ['server'], '关联服务器');
    }
    if (candidate.kind === 'account') {
      reference(
        candidate.owner,
        ['server', 'database', 'redis', 'other', 'access'],
        '账号所属对象',
      );
      if (!candidate.owner && candidate.environmentIds?.length !== 1)
        errors.push('独立账号需要所属对象或一个明确环境');
    }
    if (candidate.kind === 'job' || candidate.kind === 'backup') {
      reference(candidate.service, ['service'], '关联服务');
      reference(candidate.owner, ['server', 'database', 'redis', 'other'], '关联资源');
      if (candidate.service && candidate.owner) errors.push('运维资料只能关联一个服务或资源');
    }
    for (const connection of candidate.connections)
      reference(connection.server, ['server'], '连接服务器');
    for (const port of [
      candidate.port,
      ...candidate.connections.map((connection) => connection.port),
    ]) {
      if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535))
        errors.push('端口应为 1 到 65535，或留空');
    }
    if (
      candidate.accounts.length &&
      !['server', 'database', 'redis', 'other', 'access'].includes(candidate.kind)
    )
      errors.push('此类型不能直接附带账号');
    if (candidate.connections.length && !['database', 'redis', 'other'].includes(candidate.kind))
      errors.push('此类型不使用资源连接');
    if (candidate.addresses.length && candidate.kind !== 'access')
      errors.push('只有访问入口使用具名地址');
    if (Object.keys(candidate.fields).length && !ledgerImportFieldKinds.includes(candidate.kind))
      errors.push('此类型不保存附加字段，请移除或修正类型');
    if (candidate.tags.length && ['node', 'account'].includes(candidate.kind))
      errors.push('账号与部署节点不独立设置标签，请移除');
    if (candidate.accounts.some((account) => !account.name.trim()))
      errors.push('请填写每组账号的用途或角色');
    if (candidate.connections.some((connection) => !connection.label.trim()))
      errors.push('请填写每组连接名称');
    if (candidate.addresses.some((address) => !address.label.trim()))
      errors.push('请填写每个地址名称');
    if (
      new Set(candidate.accounts.map((account) => account.name.trim().toLowerCase())).size !==
      candidate.accounts.length
    )
      errors.push('同一对象的账号用途不能重复');
    if (
      !candidate.confirmDuplicate &&
      reviewMatches(candidate, candidates, allTargets, snapshot).some((m) => m.strong)
    )
      errors.push('疑似重复，请跳过或确认新增独立记录');
    if (!Object.hasOwn(ledgerImportKinds, candidate.kind)) errors.push('台账类型无效');
  }
  return result;
}
