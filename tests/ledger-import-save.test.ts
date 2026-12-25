import {
  importChanges,
  importTargets,
  matchScore,
  reviewMatches,
} from '../src/ledger-import-matches';
import { adviseImport, targetRevision } from '../electron/ledger-import-advice';
import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../electron/store';
import { Vault } from '../electron/vault';
import { Backups } from '../electron/backup';
import type { PreparedLedgerImport } from '../electron/ledger-import-save';
import type { ImportCandidate, LedgerImportKind } from '../src/ledger-import-types';

const roots: string[] = [],
  stores: Store[] = [],
  vaults: Vault[] = [];
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-import-save-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  const systemId = store.mutate({ type: 'system.save', name: '合成导入系统' }).createdId!;
  const environmentId = store.mutate({
    type: 'environment.save',
    systemId,
    name: '生产',
  }).createdId!;
  return { store, vault, systemId, environmentId };
}
afterEach(() => {
  for (const vault of vaults.splice(0)) vault.lock();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function candidate(
  id: string,
  kind: LedgerImportKind,
  environmentIds: string[] = [],
): ImportCandidate {
  return {
    id,
    kind,
    name: id,
    sourceIds: ['source'],
    environmentNames: [],
    environmentIds,
    tags: [],
    address: '',
    port: '',
    notes: '',
    repository: '',
    fields: {},
    accounts: [],
    addresses: [],
    connections: [],
    service: null,
    server: null,
    owner: null,
    username: '',
    passwordRef: null,
    frequency: '',
    status: 'unverified',
    mode: 'fixed',
    count: '',
    selected: true,
    reviewed: true,
    confirmDuplicate: false,
    warnings: [],
  };
}
function batch(
  systemId: string,
  candidates: ImportCandidate[],
  passwords: Record<string, string> = {},
): PreparedLedgerImport {
  return {
    id: randomUUID(),
    systemId,
    kind: 'all',
    candidates,
    passwords,
    sensitiveValues: Object.values(passwords),
  };
}

test('mixed import creates new relationships, multiple accounts and connections atomically and retries without duplicates', async () => {
  const { store, vault, systemId, environmentId } = setup();
  await vault.initialize('fictional-import-master');
  const server = { ...candidate('app-server', 'server', [environmentId]), address: '192.0.2.10' };
  const service = candidate('order-service', 'service', [environmentId]);
  const database = {
    ...candidate('order-database', 'database', [environmentId]),
    connections: [
      {
        id: 'db-conn-1',
        label: '业务连接',
        address: '192.0.2.20',
        port: '5432',
        role: '',
        server: { candidate: server.id },
      },
      {
        id: 'db-conn-2',
        label: '管理连接',
        address: '192.0.2.21',
        port: '5432',
        role: '',
        server: null,
      },
    ],
    accounts: [
      {
        id: 'app-account',
        name: '应用账号',
        username: '000123',
        notes: '',
        passwordRef: 'source-password-1',
      },
      {
        id: 'read-account',
        name: '只读账号',
        username: 'reader',
        notes: '',
        passwordRef: 'source-password-2',
      },
    ],
  } as ImportCandidate;
  const node = {
    ...candidate('api-node', 'node', [environmentId]),
    service: { candidate: service.id },
    server: { candidate: server.id },
    port: '8080',
  };
  const operation = {
    ...candidate('daily-backup', 'backup', [environmentId]),
    owner: { candidate: database.id },
    frequency: '每天 03:00',
  };
  const input = batch(systemId, [node, operation, database, service, server], {
    'app-account': ' fixture-app! ',
    'read-account': 'fixture-reader!',
  });
  const saved = vault.captureImport(input);
  expect(saved.snapshot.resources).toHaveLength(2);
  expect(saved.snapshot.accounts).toHaveLength(2);
  const db = saved.snapshot.resources.find((item) => item.kind === 'database')!;
  expect(db.connections).toHaveLength(2);
  expect(db.connections![0].serverId).toBe(
    saved.snapshot.resources.find((item) => item.kind === 'server')!.id,
  );
  expect(saved.snapshot.deploymentNodes[0].serviceId).toBe(saved.snapshot.services[0].id);
  expect(saved.snapshot.operations[0].resourceId).toBe(db.id);
  expect(
    vault.read(saved.snapshot.accounts.find((item) => item.username === '000123')!.id, 'password'),
  ).toBe(' fixture-app! ');
  expect(JSON.stringify(saved.snapshot)).not.toContain('fixture-app!');
  expect(String(store.db.prepare('SELECT value FROM secrets LIMIT 1').get()!.value)).not.toContain(
    'fixture-app!',
  );
  expect(vault.captureImport(input).snapshot.resources).toHaveLength(2);
  const backups = new Backups(store, () => vault);
  const archive = path.join(store.root, 'mixed-import.cwb');
  await backups.create(archive);
  const prepared = await backups.inspect(archive, 'fictional-import-master');
  await backups.restore(prepared.token);
  await vault.unlock('fictional-import-master');
  expect(store.snapshot().resources).toHaveLength(2);
  expect(
    store.snapshot().resources.find((item) => item.kind === 'database')!.connections,
  ).toHaveLength(2);
  expect(
    vault.read(
      store.snapshot().accounts.find((item) => item.username === '000123')!.id,
      'password',
    ),
  ).toBe(' fixture-app! ');
});

test('a later invalid address rolls back objects and encrypted passwords and leaves the batch retryable', async () => {
  const { store, vault, systemId } = setup();
  await vault.initialize('fictional-import-master');
  const server = {
    ...candidate('server', 'server'),
    accounts: [{ id: 'server-user', name: '运维', username: 'ops', notes: '', passwordRef: 'pw' }],
  };
  const entry = {
    ...candidate('entry', 'access'),
    addresses: [{ id: 'bad-address', label: '登录', url: 'javascript:alert(1)' }],
  };
  const input = batch(systemId, [server, entry], { 'server-user': 'fixture-rollback!' });
  expect(() => vault.captureImport(input)).toThrow('HTTP');
  expect(store.snapshot().resources).toHaveLength(0);
  expect(store.snapshot().accounts).toHaveLength(0);
  expect(store.db.prepare('SELECT * FROM secrets').all()).toHaveLength(0);
  expect(store.db.prepare('SELECT * FROM ledger_batches').all()).toHaveLength(0);
  entry.addresses[0].url = '192.0.2.15:8080/app/login.html';
  const saved = vault.captureImport(input).snapshot;
  expect(saved.resources).toHaveLength(1);
  expect(saved.accessEntries[0].addresses[0].url).toBe('http://192.0.2.15:8080/app/login.html');
});

test('existing parents are referenced without overwriting them, common parent scope is inherited, and cross-system references fail', () => {
  const { store, vault, systemId, environmentId } = setup();
  const existing = store.mutate({
    type: 'resource.save',
    systemId,
    environmentId: null,
    kind: 'server',
    name: '已有通用服务器',
    address: '192.0.2.10',
  }).createdId!;
  const account = {
    ...candidate('new-user', 'account', [environmentId]),
    owner: { existing },
    username: 'ops',
  };
  const result = vault.captureImport({ ...batch(systemId, [account]), kind: 'account' });
  expect(result.snapshot.resources).toHaveLength(1);
  expect(result.snapshot.resources[0].name).toBe('已有通用服务器');
  expect(result.snapshot.accounts[0].environmentId).toBeNull();
  const anotherSystem = store.mutate({ type: 'system.save', name: '其他系统' }).createdId!;
  expect(() =>
    vault.captureImport(batch(anotherSystem, [{ ...account, name: '跨系统账号' }])),
  ).toThrow('本系统');
});

test('unconfirmed environments, excluded parent candidates, out-of-filter objects and secret contamination cannot be committed', () => {
  const { vault, systemId } = setup();
  const source = candidate('db', 'database');
  expect(() => vault.captureImport(batch(systemId, [{ ...source, environmentIds: null }]))).toThrow(
    '环境',
  );
  const parent = { ...candidate('service', 'service'), selected: false };
  const node = { ...candidate('node', 'node'), service: { candidate: parent.id } };
  expect(() => vault.captureImport(batch(systemId, [parent, node]))).toThrow();
  expect(() =>
    vault.captureImport({ ...batch(systemId, [candidate('server', 'server')]), kind: 'database' }),
  ).toThrow('类型');
  expect(() =>
    vault.captureImport({
      ...batch(systemId, [{ ...source, notes: 'fixture-secret-should-not-be-notes' }]),
      sensitiveValues: ['fixture-secret-should-not-be-notes'],
    }),
  ).toThrow('秘密');
  expect(() =>
    vault.captureImport(
      batch(systemId, [
        { ...source, address: 'https://example.invalid?password=fixture-query-secret' },
      ]),
    ),
  ).toThrow('内嵌');
});

test('a username equal to its password remains ordinary identity data while the password uses encrypted storage', async () => {
  const { store, vault, systemId, environmentId } = setup();
  await vault.initialize('fictional-import-master');
  const account = {
    ...candidate('shared-user', 'account', [environmentId]),
    username: 'shared-login',
    passwordRef: 'source-password',
  };
  const saved = vault.captureImport(batch(systemId, [account], { 'shared-user': 'shared-login' }));
  expect(saved.snapshot.accounts[0].username).toBe('shared-login');
  expect(vault.read(saved.snapshot.accounts[0].id, 'password')).toBe('shared-login');
  expect(String(store.db.prepare('SELECT value FROM secrets LIMIT 1').get()!.value)).not.toContain(
    'shared-login',
  );
});

test('reviewed fields update the existing identity and only its selected URL, preserving scopes, address IDs and encrypted credentials', async () => {
  const { store, vault, systemId, environmentId } = setup();
  await vault.initialize('fictional-import-master');
  const env2 = store.mutate({ type: 'environment.save', systemId, name: '验证' }).createdId!;
  const initial = {
    ...candidate('portal', 'access', [environmentId, env2]),
    name: '合成入口',
    notes: '保留说明',
    addresses: [
      { id: 'u', label: '前台', url: 'https://old.example.invalid' },
      { id: 'm', label: '后台', url: 'https://admin.example.invalid' },
    ],
    accounts: [{ id: 'ops', name: '原有角色', username: 'example', notes: '', passwordRef: 'pw' }],
  };
  const old = vault.captureImport(
    batch(systemId, [initial], { ops: 'synthetic-original-password' }),
  ).snapshot;
  const targets = importTargets(old, systemId),
    t = targets.find((t) => t.kind === 'access')!;
  const targetRevisions = new Map([[t.id, targetRevision(t)]]);
  const edit = {
    ...candidate('review', 'access', []),
    name: '合成入口',
    addresses: [{ id: 'new-url', label: '前台', url: 'https://new.example.invalid' }],
    notes: '未选择的新说明',
    update: { targetId: t.id, fields: ['url:new-url'] },
  };
  const accepted = { ...batch(systemId, [edit]), targetRevisions };
  const saved = vault.captureImport(accepted).snapshot;
  expect(saved.accessEntries).toHaveLength(1);
  expect(saved.accessEntries[0]).toMatchObject({
    id: t.id,
    notes: '保留说明',
    preferredAddressId: old.accessEntries[0].preferredAddressId,
    addresses: [
      { ...old.accessEntries[0].addresses[0], url: 'https://new.example.invalid' },
      old.accessEntries[0].addresses[1],
    ],
  });
  expect(saved.scopes.find((s) => s.ownerId === t.id)?.environmentIds).toEqual([
    environmentId,
    env2,
  ]);
  expect(vault.read(saved.accounts[0].id, 'password')).toBe('synthetic-original-password');
  expect(vault.captureImport(accepted).snapshot.accessEntries).toHaveLength(1);
  expect(() =>
    vault.captureImport({
      ...batch(systemId, [
        { ...edit, notes: '变更', update: { targetId: t.id, fields: ['notes'] } },
      ]),
      targetRevisions,
    }),
  ).toThrow(/已修改/);
  const fresh = new Map(
    importTargets(store.snapshot(), systemId).map((t) => [t.id, targetRevision(t)]),
  );
  const second = {
    ...edit,
    environmentIds: [env2],
    update: { targetId: t.id, fields: ['notes'], environmentOverride: true },
  };
  expect(() =>
    vault.captureImport({
      ...batch(systemId, [
        second,
        {
          ...candidate('bad', 'access'),
          addresses: [{ id: 'bad-url', label: '错', url: 'invalid' }],
        },
      ]),
      targetRevisions: fresh,
    }),
  ).toThrow();
  const restored = store.snapshot();
  expect(restored.accessEntries[0].notes).toBe('保留说明');
  expect(restored.scopes.find((s) => s.ownerId === t.id)?.environmentIds).toEqual([
    environmentId,
    env2,
  ]);
  expect(
    vault
      .captureImport({ ...batch(systemId, [second]), targetRevisions: fresh })
      .snapshot.scopes.find((s) => s.ownerId === t.id)?.environmentIds,
  ).toEqual([env2]);
});

test('同名同地址仅在共同适用环境内查重，手动改环境后重新计算，保存与预览一致', async () => {
  const { store, vault, systemId, environmentId } = setup();
  const simulation = store.mutate({ type: 'environment.save', systemId, name: '仿真' }).createdId!;
  const portal = (id: string, env: string) => ({
    ...candidate(id, 'access', [env]),
    name: '平台入口',
    addresses: [{ id: id + '-url', label: '访问', url: 'https://portal.example.invalid' }],
  });
  const prod = portal('prod', environmentId);
  const sim = portal('sim', simulation);
  const snapshot = vault.captureImport(batch(systemId, [prod])).snapshot;
  const targets = importTargets(snapshot, systemId);
  const matches = () => reviewMatches(sim, [prod, sim], targets, snapshot);
  expect(matchScore(sim, prod, [sim, prod], targets)).toBe(0);
  expect(matches()).toEqual([]);
  sim.environmentIds = [simulation, environmentId];
  expect(matches().map((m) => [m.origin, m.strong])).toEqual([
    ['file', true],
    ['ledger', true],
  ]);
  expect(() => vault.captureImport(batch(systemId, [sim]))).toThrow('疑似重复');
  sim.environmentIds = [];
  expect(matches()).toHaveLength(2);
  sim.environmentIds = [simulation];
  expect(reviewMatches(sim, [], [{ ...targets[0], environmentIds: [] }], snapshot)).toHaveLength(1);
  expect(
    reviewMatches(sim, [{ ...prod, name: '平台入口说明', addresses: [] }], [], snapshot),
  ).toEqual([]);
  sim.environmentIds = null;
  expect(matches()).toEqual([]);
  sim.environmentIds = [simulation];
  const file = { filename: 'sample.csv', sources: [], blocks: [], warnings: [] };
  sim.environmentNames = ['仿真'];
  prod.environmentNames = ['生产'];
  let calls = 0;
  await adviseImport(
    {
      chat: async () => {
        calls++;
        throw Error('意外的跨环境比对');
      },
    },
    'qwen3:8b',
    file,
    [sim, prod],
    [],
    snapshot.environments,
    new AbortController().signal,
    () => {},
  );
  expect(calls).toBe(0);
  expect(sim.advice).toMatchObject({ peerIds: [], existingIds: [], action: 'new' });
  sim.advice!.modelTargetId = targets[0].id;
  prod.advice!.modelPeerId = sim.id;
  expect(matches()).toEqual([]);
  expect(
    vault
      .captureImport(batch(systemId, [sim]))
      .snapshot.accessEntries.map((e) => e.environmentId)
      .sort(),
  ).toEqual([environmentId, simulation].sort());
});

test('仅手动跳过的候选退出查重，恢复时按当前环境重新匹配', () => {
  const { store, vault, systemId, environmentId } = setup();
  const first = { ...candidate('first', 'access', [environmentId]), name: '样例入口' };
  const second = { ...first, id: 'second', selected: false, reviewed: false };
  const rows = [first, second];
  const snapshot = store.snapshot();
  expect(reviewMatches(first, rows, [], snapshot).map((m) => m.id)).toEqual(['second']);
  expect(reviewMatches(second, rows, [], snapshot).map((m) => m.id)).toEqual(['first']);
  expect(() => vault.captureImport(batch(systemId, rows))).toThrow('疑似重复');

  second.reviewed = true;
  expect(reviewMatches(first, rows, [], snapshot)).toEqual([]);
  expect(reviewMatches(second, rows, [], snapshot)).toEqual([]);
  const saved = vault.captureImport(batch(systemId, rows)).snapshot;
  expect(saved.accessEntries.map((r) => r.name)).toEqual(['样例入口']);
  const targets = importTargets(saved, systemId);
  expect(reviewMatches(first, rows, targets, saved).map((m) => m.origin)).toEqual(['ledger']);

  second.selected = true;
  second.reviewed = false;
  expect(reviewMatches(first, rows, targets, saved).map((m) => m.origin)).toEqual([
    'file',
    'ledger',
  ]);
  second.environmentIds = [
    store.mutate({ type: 'environment.save', systemId, name: '仿真' }).createdId!,
  ];
  expect(reviewMatches(first, rows, targets, saved).map((m) => m.origin)).toEqual(['ledger']);
});

test('附属账号按所属对象的全部适用环境查重，另一个环境的独立账号不参与', () => {
  const { store, vault, systemId, environmentId } = setup();
  const sim = store.mutate({ type: 'environment.save', systemId, name: '仿真' }).createdId!;
  const testEnv = store.mutate({ type: 'environment.save', systemId, name: '测试' }).createdId!;
  const parent = candidate('共享机器', 'server', [environmentId, sim]);
  parent.accounts = [
    { id: 'child', name: '维护', username: 'fixture', notes: '', passwordRef: null },
  ];
  const s = vault.captureImport(batch(systemId, [parent])).snapshot;
  const targets = importTargets(s, systemId);
  const standalone = { ...candidate('incoming', 'account', [sim]), name: '维护' };
  expect(reviewMatches(standalone, [], targets, s).map((m) => m.id)).toEqual([s.accounts[0].id]);
  standalone.environmentIds = [testEnv];
  expect(reviewMatches(standalone, [], targets, s)).toEqual([]);
  standalone.owner = { existing: s.resources[0].id };
  expect(reviewMatches(standalone, [], targets, s).map((m) => m.id)).toEqual([s.accounts[0].id]);
});

test('模型最终选定的环境不同，先前提供的同名候选和替换目标都应撤销', async () => {
  const { store, systemId, environmentId } = setup();
  const simId = store.mutate({ type: 'environment.save', systemId, name: '仿真' }).createdId!;
  store.mutate({
    type: 'resource.save',
    systemId,
    kind: 'server',
    environmentId,
    name: '样例平台',
    address: '192.0.2.30',
  });
  const rows = ['one', 'two'].map((id) => ({
    ...candidate(id, 'server'),
    name: '样例平台',
    address: '192.0.2.10',
    environmentNames: ['生产或仿真'],
    notes: '替换地址',
  }));
  const s = store.snapshot();
  await adviseImport(
    {
      chat: async (...args) => {
        const ctx = JSON.parse(args[1][1].content);
        const env = (r: typeof ctx.r0, name: string) =>
          r.environments.find((e: { name: string }) => e.name === name).id;
        return {
          content: JSON.stringify({
            r0: { env: env(ctx.r0, '生产'), peer: 2, action: 'new', target: 0, fields: [] },
            r1: { env: env(ctx.r1, '仿真'), peer: 1, action: 'update', target: 1, fields: [1] },
          }),
          seconds: 0,
          inputTokens: 0,
          outputTokens: 0,
        };
      },
    },
    'qwen3:8b',
    { filename: 'example.csv', sources: [], blocks: [], warnings: [] },
    rows,
    importTargets(s, systemId),
    s.environments,
    new AbortController().signal,
    () => {},
  );
  expect(rows[1].environmentIds).toEqual([simId]);
  expect(rows[1].advice).toMatchObject({ action: 'new', peerIds: [], existingIds: [], fields: [] });
  expect(rows[1].update).toBeUndefined();
  expect(rows[1].advice?.targetId).toBeUndefined();
  expect(rows.every((r) => r.selected && !r.advice?.modelPeerId)).toBe(true);
});

test('local advice uses source rows, sibling rows, nearby existing objects and field differences without account values', async () => {
  const { store, systemId, environmentId } = setup();
  const target = store.mutate({
    type: 'resource.save',
    kind: 'server',
    systemId,
    environmentId,
    name: '样例机器',
    address: '192.0.2.1',
  }).createdId!;
  const item = {
    ...candidate('r1', 'server'),
    name: '样例机器',
    address: '192.0.2.2',
    notes: '旧地址停用',
    accounts: [
      { id: 'a', name: '附属', username: 'do-not-send-account', passwordRef: 'p', notes: '' },
    ],
    sourceIds: ['n', 'h'],
  };
  const row2 = { ...item, id: 'r2' };
  const file = {
    filename: '验证.docx',
    warnings: [],
    sources: [
      { id: 'n', text: '样例机器', location: '表格 1，第 2 行第 1 列' },
      { id: 'h', text: '未知分区：', location: '第 1 段' },
    ],
    blocks: [{ location: '表格 1', headingId: 'h', rows: [['n']] }],
  };
  const runtime = {
    chat: async (
      ...args: Parameters<import('../electron/ledger-import-model').ImportModel['chat']>
    ) => {
      expect(JSON.stringify(args[1])).not.toContain('do-not-send-account');
      const ctx = JSON.parse(args[1][1].content);
      expect(ctx.r0.peers[0].row).toBe(2);
      expect(ctx.r0.existing[0].address).toContain('192.0.2.1');
      const f = ctx.r0.existing[0].differences.find((x: any) => x.label === '地址').field;
      return {
        content: JSON.stringify({
          r0: { env: 0, peer: 2, action: 'update', target: 1, fields: [f] },
          r1: { env: 0, peer: 1, action: 'skip', target: 0, fields: [] },
        }),
        inputTokens: 0,
        outputTokens: 0,
        seconds: 0,
      };
    },
  };
  await adviseImport(
    runtime,
    'qwen3:8b',
    file,
    [item, row2],
    importTargets(store.snapshot(), systemId),
    store.snapshot().environments,
    new AbortController().signal,
    () => {},
  );
  expect(item).toMatchObject({
    environmentIds: [environmentId],
    update: { targetId: target, fields: ['address'] },
    advice: { peerIds: ['r2'], modelPeerId: 'r2' },
  });
  expect(row2).toMatchObject({ selected: false, environmentIds: [], advice: { action: 'skip' } });
  const comparison: ImportCandidate = { ...item, id: 'r3', update: undefined };
  await adviseImport(
    {
      chat: async () => ({
        content: JSON.stringify({
          r0: { peer: 0, env: 0, action: 'new', target: 0, fields: [ctxAddressField()] },
        }),
        seconds: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    },
    'qwen3:8b',
    file,
    [comparison],
    importTargets(store.snapshot(), systemId),
    store.snapshot().environments,
    new AbortController().signal,
    () => {},
  );
  function ctxAddressField() {
    return (
      importChanges(comparison, importTargets(store.snapshot(), systemId)[0]).findIndex(
        (f) => f.key === 'address',
      ) + 1
    );
  }
  expect(comparison.advice).toMatchObject({ action: 'new', targetId: target, fields: ['address'] });
  expect(comparison.update).toBeUndefined();
});

test('重叠同名不能通过保留为新增放行，低风险预览排除密码和重复端点', async () => {
  const { store, vault, systemId, environmentId } = setup();
  const base = candidate('资源', 'server', [environmentId]);
  base.address = '192.0.2.8';
  vault.captureImport(batch(systemId, [base]));
  const duplicate = { ...base, id: 'dup', confirmDuplicate: true, environmentIds: [] };
  const other = { ...candidate('可导入', 'server'), reviewed: false };
  const sensitive = {
    ...candidate('含密码', 'access'),
    accounts: [{ id: 'a', name: '读', username: 'u', notes: '', passwordRef: 's5' }],
  };
  const { importCandidateProblems, lowRiskIds } = await import('../src/ledger-import-review');
  const rows = [duplicate, other, sensitive];
  expect(importCandidateProblems(store.snapshot(), systemId, 'all', rows).dup.join()).toContain(
    '同名',
  );
  expect([...lowRiskIds(store.snapshot(), systemId, 'all', rows, {})]).toEqual(['可导入']);
});

test('一次确认新建环境、追加账号密码与连接标签、关联文档，失败不留半批数据', async () => {
  const { store, vault, systemId, environmentId } = setup();
  await vault.initialize('test-import-master');
  const old = {
    ...candidate('订单库', 'database', [environmentId]),
    tags: ['保留'],
    accounts: [{ id: 'a1', name: '管理', username: 'admin', passwordRef: 's1', notes: '' }],
    connections: [
      { id: 'c1', label: '主库', address: 'db-a', port: '3306', role: '', server: null },
    ],
  };
  vault.captureImport(batch(systemId, [old], { a1: 'kept-secret' }));
  const kb = store.knowledge;
  fs.writeFileSync(path.join(kb.spaces.root(kb.spaces.get().id), '运维.md'), '操作说明');
  await kb.refresh();
  const snap = store.snapshot(),
    doc = snap.documents.find((d) => d.relativePath === '运维.md')!;
  const t = importTargets(snap, systemId).find((t) => t.kind === 'database')!;
  const row = {
    ...candidate('更新', 'database', [environmentId]),
    name: t.name,
    tags: ['保留', '新标签'],
    accounts: [{ id: 'a2', name: '只读', username: 'reader', passwordRef: 's2', notes: '' }],
    connections: [
      { id: 'c2', label: '备库', address: 'db-b', port: '3307', role: '', server: null },
    ],
    update: { targetId: t.id, fields: ['addAccount:a2', 'addConnection:c2', 'addTag:新标签'] },
  };
  const service = candidate('结算', 'service', ['new:1']);
  const node = { ...candidate('北区节点', 'node', ['new:1']), service: { candidate: service.id } };
  const op = candidate('对账', 'job', ['new:1']);
  const payload = {
    ...batch(systemId, [service, node, op, row], { a2: 'received-secret' }),
    newEnvironments: [{ tempId: 'new:1', name: '联调' }],
    linkDocumentIds: [doc.id],
    targetRevisions: new Map([[t.id, targetRevision(t)]]),
  };
  expect(() => vault.captureImport({ ...payload, targetRevisions: new Map() })).toThrow(/修改/);
  expect(store.snapshot().environments).toHaveLength(1);
  expect(store.snapshot().accounts).toHaveLength(1);
  const saved = vault.captureImport(payload).snapshot;
  expect(saved.services[0].documentIds).toEqual([doc.id]);
  expect(saved.deploymentNodes[0].documentIds).toEqual([doc.id]);
  expect(saved.operations[0].documentId).toBe(doc.id);
  expect(saved.deploymentNodes[0].environmentId).toBe(
    saved.environments.find((e) => e.name === '联调')!.id,
  );
  expect(saved.resources[0].connections!.map((c) => c.address)).toEqual(['db-a', 'db-b']);
  expect(saved.scopes.find((s) => s.ownerId === t.id)?.tags).toEqual(['保留', '新标签']);
  expect(vault.read(saved.accounts.find((a) => a.username === 'admin')!.id, 'password')).toBe(
    'kept-secret',
  );
  expect(vault.read(saved.accounts.find((a) => a.username === 'reader')!.id, 'password')).toBe(
    'received-secret',
  );
  expect(vault.captureImport(payload).snapshot.accounts).toHaveLength(2);
});

test('增量追加地址时保留首选地址，拒绝把手填令牌写入普通说明，拒绝跨系统文档', async () => {
  const { store, vault, systemId, environmentId } = setup();
  const row = {
    ...candidate('original', 'access', [environmentId]),
    addresses: [{ id: 'web', label: '主站', url: 'https://main.example.invalid' }],
  };
  const initial = vault.captureImport(batch(systemId, [row])).snapshot;
  const t = importTargets(initial, systemId).find((t) => t.kind === 'access')!;
  const targetRevisions = new Map([[t.id, targetRevision(t)]]);
  const update = {
    ...candidate('new', 'access', [environmentId]),
    addresses: [{ id: 'admin', label: '管理', url: 'https://admin.example.invalid' }],
    update: { targetId: t.id, fields: ['addAddress:admin'] },
  };
  const next = { ...batch(systemId, [update]), targetRevisions };
  const other = store.mutate({ type: 'system.save', name: '其他系统' }).createdId!;
  const kb = store.knowledge;
  const root = kb.spaces.root(kb.spaces.get().id);
  fs.writeFileSync(path.join(root, '跨系统.md'), '其他系统');
  await kb.refresh();
  const doc = store.snapshot().documents.find((d) => d.relativePath === '跨系统.md')!;
  store.mutate({
    type: 'document.properties',
    id: doc.id,
    title: doc.title,
    systemId: other,
    projectId: null,
    environmentId: null,
    resourceId: null,
  });
  expect(() => vault.captureImport({ ...next, linkDocumentIds: [doc.id] })).toThrow(/本系统/);
  expect(() =>
    vault.captureImport({
      ...next,
      candidates: [
        {
          ...update,
          notes: 'Authorization: Bearer fixture-1234567',
          update: { targetId: t.id, fields: ['notes'] },
        },
      ],
    }),
  ).toThrow(/凭据|秘密/);
  const saved = vault.captureImport(next).snapshot.accessEntries[0];
  expect(saved.preferredAddressId).toBe(initial.accessEntries[0].preferredAddressId);
  expect(saved.addresses.map((a) => a.label)).toEqual(['主站', '管理']);
});
