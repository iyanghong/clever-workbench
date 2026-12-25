import { randomUUID } from 'node:crypto';
import type { Command } from '../../src/types';
import type { ActionInput } from '../../src/marketplace-types';
import type { ImportCandidate, LedgerImportKind } from '../../src/ledger-import-types';
import type { Store } from '../store';
import { inspectCredentials } from '../knowledge/sensitive';

type Fields = Record<string, string>;
type Plan = {
  baseline?: unknown;
  command: Command;
  restore?: (id: string) => Command;
  before: Record<string, unknown>;
  fields: Fields;
};
const permitted: Record<string, string[]> = {
  service: ['repository'],
  node: ['environmentId', 'serviceId', 'address', 'port', 'mode', 'count'],
  access: ['environmentId', 'address'],
  account: ['environmentId', 'resourceId', 'accessId', 'username'],
  operation: ['environmentId', 'resourceId', 'serviceId', 'frequency', 'status'],
  resource: ['environmentId', 'address', 'port'],
};
function group(kind: string) {
  return ['server', 'database', 'redis', 'other'].includes(kind)
    ? 'resource'
    : ['job', 'backup'].includes(kind)
      ? 'operation'
      : kind;
}
export function rejectSecrets(value: unknown) {
  if (
    inspectCredentials([JSON.stringify(value)]).length ||
    /-----BEGIN [^-]*PRIVATE KEY|(?:^|[\s"'])Bearer\s+[a-z0-9._-]{6,}|\bsk-[\w-]{12,}|"(?:password|passwd|token|privateKey|secret|apiKey|密码|口令|私钥)"\s*:/i.test(
      JSON.stringify(value),
    )
  )
    throw Error('拒绝含有疑似凭据的台账字段。');
}
function check(store: Store, systemId: string, kind: string, f: Fields) {
  rejectSecrets(f);
  const allowed = ['name', 'notes', ...(permitted[group(kind)] ?? [])];
  if (
    !Object.keys(f).length ||
    Object.keys(f).some(
      (k) => !allowed.includes(k) || typeof f[k] !== 'string' || f[k].length > 4000,
    )
  )
    throw Error('该种类仅支持 ' + allowed.join('、'));
  const snap = store.snapshot();
  for (const [key, list] of [
    ['serviceId', snap.services],
    ['accessId', snap.accessEntries],
    ['resourceId', snap.resources],
    ['environmentId', snap.environments],
  ] as const) {
    if (f[key] && !list.some((x) => x.id === f[key] && x.systemId === systemId))
      throw Error('关联对象不属于目标系统。');
  }
}
export function candidatesFor(
  store: Store,
  systemId: string,
  rows: ActionInput[],
): ImportCandidate[] {
  return rows.map((raw) => {
    const { kind, environmentNames, tags, ...fields } = raw;
    const f = fields as Fields;
    check(store, systemId, String(kind), f);
    if (!f.name?.trim()) throw Error('请提供候选名称。');
    const ref = (id?: string) => (id ? { existing: id } : null);
    return {
      id: randomUUID(),
      sourceIds: [randomUUID()],
      name: f.name,
      kind: kind as LedgerImportKind,
      environmentNames: (environmentNames ?? []) as string[],
      environmentIds: f.environmentId ? [f.environmentId] : null,
      tags: (tags ?? []) as string[],
      address: f.address ?? '',
      port: f.port ?? '',
      notes: f.notes ?? '',
      repository: f.repository ?? '',
      fields: {},
      accounts: [],
      addresses:
        kind === 'access' && f.address ? [{ id: randomUUID(), label: '', url: f.address }] : [],
      connections: [],
      service: ref(f.serviceId),
      server: null,
      owner: ref(f.accessId || f.resourceId),
      username: f.username ?? '',
      passwordRef: null,
      frequency: f.frequency ?? '',
      status: (f.status ?? 'unverified') as ImportCandidate['status'],
      mode: f.mode === 'scheduled' ? 'scheduled' : 'fixed',
      count: f.count ?? '',
      selected: true,
      reviewed: false,
      confirmDuplicate: false,
      warnings: [],
    };
  });
}

export function planLedger(store: Store, input: ActionInput): Plan {
  const systemId = String(input.systemId),
    kind = String(input.kind),
    f = input.fields as Fields;
  check(store, systemId, kind, f);
  const snap = store.snapshot(),
    id = input.id ? String(input.id) : undefined;
  const key = group(kind);
  const all = {
    resource: snap.resources,
    service: snap.services,
    node: snap.deploymentNodes,
    account: snap.accounts,
    access: snap.accessEntries,
    operation: snap.operations,
  };
  const old = all[key as keyof typeof all].find((x) => x.id === id);
  if (
    id &&
    (!old ||
      ('systemId' in old
        ? old.systemId
        : snap.services.find((s) => s.id === old.serviceId)?.systemId) !== systemId ||
      ('kind' in old && old.kind !== kind))
  )
    throw Error('目标记录不存在、类型不符或不属于该系统。');
  const before: Record<string, unknown> = {};
  for (const k of Object.keys(f))
    before[k] = old
      ? 'addresses' in old && k === 'address'
        ? (old.addresses[0]?.url ?? '')
        : (Reflect.get(old, k) ?? '')
      : '';
  rejectSecrets(before);
  const envId = f.environmentId ?? (old && 'environmentId' in old ? old.environmentId : null);
  const name = f.name ?? old?.name;
  if (!name?.trim()) throw Error('请填写名称。');
  const common = { id, name, notes: f.notes ?? old?.notes ?? '' };
  const env = { environmentId: envId || null };
  let command: Command;
  let restore: Plan['restore'];
  switch (key) {
    case 'service':
      command = {
        type: 'service.save',
        systemId,
        ...common,
        repository: f.repository ?? snap.services.find((x) => x.id === id)?.repository,
      };
      restore = (id) => ({ type: 'service.delete', id });
      break;
    case 'resource': {
      const prev = snap.resources.find((x) => x.id === id);
      if (prev?.connections?.length && ('port' in f || 'address' in f))
        throw Error('该资源含独立连接，请在台账中调整连接。');
      command = {
        type: 'resource.save',
        systemId,
        ...env,
        ...common,
        kind: kind as 'database' | 'redis' | 'server' | 'other',
        address: f.address ?? prev?.address,
        port: f.port ?? prev?.port,
        fields: prev?.fields,
        connections: prev?.connections,
        preferredConnectionId: prev?.preferredConnectionId,
      };
      restore = (id) => ({ type: 'resource.delete', id });
      break;
    }
    case 'account': {
      const prev = snap.accounts.find((x) => x.id === id);
      command = {
        type: 'account.save',
        ...env,
        ...common,
        resourceId: f.resourceId ?? prev?.resourceId,
        accessId: f.accessId ?? prev?.accessId,
        username: f.username ?? prev?.username,
      };
      restore = (id) => ({ type: 'account.delete', id });
      break;
    }
    case 'access': {
      const prev = snap.accessEntries.find((x) => x.id === id);
      const addresses = prev?.addresses.slice() ?? [];
      if (f.address !== undefined)
        addresses[0] = {
          id: addresses[0]?.id ?? randomUUID(),
          label: addresses[0]?.label ?? '',
          url: f.address,
        };
      command = {
        type: 'access.save',
        systemId,
        ...env,
        ...common,
        addresses: addresses.map((a) => ({
          ...a,
          id: prev?.addresses.some((p) => p.id === a.id) ? a.id : undefined,
        })),
        preferredAddressId: prev?.preferredAddressId,
        preferredAccountId: prev?.preferredAccountId,
      };
      restore = (id) => ({ type: 'access.delete', id });
      break;
    }
    case 'node': {
      const prev = snap.deploymentNodes.find((x) => x.id === id);
      command = {
        type: 'node.save',
        value: {
          ...prev,
          ...common,
          serviceId: f.serviceId ?? prev?.serviceId ?? '',
          environmentId: env.environmentId ?? '',
          serverId: prev?.serverId ?? null,
          address: f.address ?? prev?.address ?? '',
          port: f.port ?? prev?.port ?? '',
          mode: (f.mode as 'fixed' | 'scheduled') ?? prev?.mode ?? 'fixed',
          count: f.count ?? prev?.count ?? '',
        },
      };
      restore = (id) => ({ type: 'node.delete', id });
      break;
    }
    default: {
      const prev = snap.operations.find((x) => x.id === id);
      command = {
        type: 'operation.save',
        value: {
          ...prev,
          ...common,
          ...env,
          systemId,
          kind: kind as 'job' | 'backup',
          frequency: f.frequency ?? prev?.frequency ?? '',
          status:
            (f.status as 'active' | 'inactive' | 'unverified') ?? prev?.status ?? 'unverified',
          serviceId: f.serviceId ?? prev?.serviceId ?? null,
          resourceId: f.resourceId ?? prev?.resourceId ?? null,
          documentId: prev?.documentId ?? null,
        },
      };
      restore = (id) => ({ type: 'operation.delete', id });
    }
  }
  if (old) {
    const original = old;
    restore = () =>
      (key === 'node'
        ? { type: 'node.save', value: original }
        : key === 'operation'
          ? { type: 'operation.save', value: original }
          : { ...original, type: key + '.save' }) as Command;
  }
  return { before, fields: f, command, restore, baseline: old };
}
