import { test, expect, afterEach, vi } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { backup, DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Backups } from '../electron/backup';
import { Vault } from '../electron/vault';
import { Store } from '../electron/store';
import { knowledgeCounts } from '../electron/knowledge/validation';
import { encryptArchive } from '../electron/encrypted-archive';
import { inspectToolPackage, sha256 } from '../electron/marketplace/package';
import { ToolRepository } from '../electron/marketplace/repository';
import { ToolSources } from '../electron/marketplace/sources';
import { fixtureZip, toolFixture } from './tool-package-fixture';

const roots: { store: Store; vault: Vault }[] = [];
const password = 'tool-fixture-independent-password';
const token = 'fixture-source-token-1414141414';
function device() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-tool-restore-')));
  // A separate ephemeral key store for each device. No key material is shared.
  const keys = new Map<string, string>();
  const vault = new Vault(store, () => {}, {
    available: () => true,
    encrypt(plain) {
      const key = randomBytes(48);
      keys.set(key.toString('hex'), plain);
      return key;
    },
    decrypt(key) {
      const value = keys.get(key.toString('hex'));
      if (!value) throw Error('未知设备');
      return value;
    },
  });
  roots.push({ vault, store });
  return {
    store,
    vault,
    backups: new Backups(store, () => vault),
    repo: new ToolRepository(store),
    sources: new ToolSources(store, vault, fetch),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const { store, vault } of roots.splice(0)) {
    vault.lock();
    store.close();
    fs.rmSync(store.root, { recursive: true, force: true });
  }
});
test.each(['system', 'password'])(
  '%s 模式下锁定备份，换设备离线恢复规范包、偏好、首页收藏、私有源及凭据',
  async (mode) => {
    const source = device(),
      target = device();
    if (mode === 'password') {
      await source.vault.initialize('fixture-source-master');
      await target.vault.initialize('fixture-target-master');
    }
    const settings = {
      name: '离线测试',
      authMode: 'token',
      transport: 'https',
      repoUrl: 'https://example.invalid/tools',
      subdir: 'marketplace',
      branch: 'main',
      enabled: false,
      token,
    };
    const site = await source.sources.save(settings);
    const data = fs.readFileSync('marketplace/packages/jwt-codec-1.0.0.cwbtool');
    const pkg = await inspectToolPackage(data),
      id = pkg.manifest.id;
    await source.repo.install(pkg, site);
    source.repo.storage(id, 'set', ['mode', 'base64url']);
    source.store.mutate({ type: 'favorite.set', kind: 'tool', id, pinned: true });
    await source.vault.configureBackup(password);
    source.vault.lock();
    const file = path.join(source.store.root, 'portable.cwb');
    const meta = await source.backups.create(file);
    const archive = 'tool-packages/' + pkg.hash + '.cwbtool';
    expect(meta).toMatchObject({ installedTools: 1 });
    expect(meta.files[archive]).toEqual({ size: data.length, sha256: pkg.hash });
    expect(fs.readFileSync(file).includes(Buffer.from(token))).toBe(false);
    await expect(target.backups.inspect(file, 'fixture-source-master')).rejects.toThrow();
    const info = await target.backups.inspect(file, password);
    expect(info).toMatchObject({ installedTools: 1 });
    const generation = target.store.generation;
    await target.backups.restore(info.token);
    expect(target.store.generation).not.toBe(generation);
    expect(target.store.snapshot().favorites).toContainEqual({ kind: 'tool', id });
    expect(target.repo.storage(id, 'get', ['mode'])).toBe('base64url');
    expect(await target.repo.packageBytes(id)).toEqual(data);
    expect(
      fs.readFileSync(path.join(target.store.directory, 'tool-runtime', id, 'dist/actions.js')),
    ).toEqual(pkg.files.get('dist/actions.js'));
    expect(target.sources.get(site.id)).toMatchObject({
      hasToken: true,
      name: '离线测试',
      enabled: false,
    });
    expect(target.vault.status().mode).toBe(mode);
    if (mode === 'password') {
      expect(() => target.vault.toolSourceToken(site.id)).toThrow(/解锁/);
      await target.vault.unlock('fixture-target-master');
    }
    expect(target.vault.toolSourceToken(site.id)).toBe(token);
    expect(
      JSON.stringify([target.store.snapshot(), target.sources.list(), info, meta]),
    ).not.toContain(token);
    for (const entry of fs
      .readdirSync(target.store.directory)
      .filter((f) => f.startsWith('database.sqlite')))
      expect(
        fs.readFileSync(path.join(target.store.directory, entry)).includes(Buffer.from(token)),
      ).toBe(false);
  },
);
test('真实工作台 v13 独立样本可预检和迁移，初始化官方源并保留内置工具收藏', async () => {
  const target = device();
  const info = await target.backups.inspect(
    'tests/fixtures/marketplace/baseline-v13.cwb',
    'v13-migration-fixture',
  );
  expect(info).toMatchObject({ installedTools: 0 });
  await target.backups.restore(info.token);
  expect(target.store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(17);
  expect(target.sources.list()).toMatchObject([{ id: 'official', builtin: true }]);
  expect(target.store.snapshot().favorites).toContainEqual({ kind: 'tool', id: 'zip-text' });
  expect(target.repo.installed()).toEqual([]);
});
test('已认证但工具缺失、文件损坏、数据库过新、声明不符或偏好超限的备份不能切换资料', async () => {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-invalid-')));
  const vault = new Vault(store);
  roots.push({ store, vault });
  await vault.initialize(password);
  const pkg = await inspectToolPackage(await toolFixture());
  const repo = new ToolRepository(store);
  await repo.install(pkg);
  const target = device(),
    before = target.store.generation;
  const original = await inspectToolPackage(await toolFixture({ id: 'local-tool' }));
  await target.repo.install(original);
  for (const failure of ['missing', 'broken', 'v18', 'metadata', 'kv', 'extra', 'count', 'path']) {
    const file = path.join(store.root, randomUUID() + '.sqlite');
    await backup(store.db, file);
    const db = new DatabaseSync(file);
    if (failure === 'v18') db.exec('PRAGMA user_version=18');
    if (failure === 'metadata') db.exec("UPDATE installed_tools SET permissionsJson='[]'");
    if (failure === 'kv')
      db.prepare('INSERT INTO tool_kv VALUES(?,?,?,1)').run(
        'demo-tool',
        'oversize',
        JSON.stringify('x'.repeat(131073)),
      );
    db.close();
    const entries: [string, Buffer][] = [['database.sqlite', fs.readFileSync(file)]];
    const filename = 'tool-packages/' + pkg.hash + '.cwbtool';
    if (failure !== 'missing')
      entries.push([
        failure === 'path' ? 'tool-packages/unchecked.cwbtool' : filename,
        failure === 'broken' ? Buffer.from('无效文件') : pkg.bytes,
      ]);
    if (failure === 'extra')
      entries.push(['tool-packages/' + original.hash + '.cwbtool', original.bytes]);
    const manifest = {
      format: 'clever-workbench',
      knowledge: knowledgeCounts(store.db),
      version: 1,
      createdAt: new Date().toISOString(),
      tasks: 0,
      documents: 0,
      systems: 0,
      projects: 0,
      resources: 0,
      accounts: 0,
      secrets: 0,
      installedTools: failure === 'count' ? 0 : 1,
      files: Object.fromEntries(
        entries.map(([name, bytes]) => [name, { size: bytes.length, sha256: sha256(bytes) }]),
      ),
    };
    const out = file + '.cwb';
    await encryptArchive(
      Readable.from([await fixtureZip([['manifest.json', JSON.stringify(manifest)], ...entries])]),
      out,
      vault.config(),
    );
    await expect(target.backups.inspect(out, password), failure).rejects.toThrow(
      failure === 'v18' ? /数据库/ : /工具|清单|文件/,
    );
    expect(target.store.generation).toBe(before);
    expect(target.backups.prepared.size).toBe(0);
    expect(await target.repo.packageBytes('local-tool')).toEqual(original.bytes);
  }
});
test('备份与切换前再次核验规范包，拒绝已损坏源文件或预检后更改的包', async () => {
  const source = device(),
    target = device();
  const pkg = await inspectToolPackage(await toolFixture());
  await source.repo.install(pkg);
  await source.vault.configureBackup(password);
  const file = path.join(source.store.root, 'valid.cwb');
  await source.backups.create(file);
  const info = await target.backups.inspect(file, password);
  const staged = target.backups.prepared.get(info.token)!;
  const name = 'tool-packages/' + pkg.hash + '.cwbtool';
  fs.writeFileSync(path.join(staged.directory, name), '损坏');
  const generation = target.store.generation;
  await expect(target.backups.restore(info.token)).rejects.toThrow(/工具/);
  expect(target.store.generation).toBe(generation);
  await target.backups.discard(info.token);
  fs.unlinkSync(path.join(source.store.directory, name));
  await expect(source.backups.create(file)).rejects.toThrow(/工具/);
  await expect(target.backups.inspect(file, password)).resolves.toMatchObject({
    installedTools: 1,
  });
});

test('预检后篡改待恢复数据库中的工具源会被拒绝，不切换当前资料', async () => {
  const source = device(),
    target = device();
  const pkg = await inspectToolPackage(await toolFixture());
  await source.repo.install(pkg);
  await source.vault.configureBackup(password);
  const file = path.join(source.store.root, 'valid.cwb');
  await source.backups.create(file);
  const info = await target.backups.inspect(file, password);
  const staged = target.backups.prepared.get(info.token)!;
  const db = new DatabaseSync(path.join(staged.directory, 'database.sqlite'));
  try {
    db.prepare('UPDATE tool_sources SET repoUrl=?').run('https://wrong.example.invalid/other');
  } finally {
    db.close();
  }
  const before = target.store.generation;
  await expect(target.backups.restore(info.token)).rejects.toThrow(/重新校验|发生变化/);
  expect(target.store.generation).toBe(before);
  expect(target.repo.installed()).toEqual([]);
  await target.backups.discard(info.token);
});

test('只有工具源密文的资料库启用、轮换、停用主密码后仍能使用，失败保持原密文', async () => {
  const { sources, vault, store } = device();
  const site = await sources.save({
    name: '只读源',
    repoUrl: 'https://internal.invalid/tools',
    branch: 'main',
    subdir: '',
    enabled: false,
    authMode: 'token',
    transport: 'https',
    token,
  });
  const sealed = () =>
    String(
      store.db.prepare('SELECT value FROM tool_source_secrets WHERE sourceId=?').get(site.id)
        ?.value,
    );
  const system = sealed();
  expect(system).not.toContain(token);
  expect(vault.toolSourceToken(site.id)).toBe(token);
  await vault.initialize('fixture-master-enabled');
  expect(vault.toolSourceToken(site.id)).toBe(token);
  expect(sealed()).not.toBe(system);
  const before = sealed();
  await expect(vault.disableMaster('not-the-owner-password')).rejects.toThrow('密码');
  expect(sealed()).toBe(before);
  await vault.rotate('fixture-master-enabled', 'fixture-master-rotated');
  await vault.unlock('fixture-master-rotated');
  expect(vault.toolSourceToken(site.id)).toBe(token);
  await vault.disableMaster('fixture-master-rotated');
  expect(vault.status().mode).toBe('system');
  expect(sealed()).not.toBe(before);
  expect(vault.toolSourceToken(site.id)).toBe(token);
  const other = await sources.save({
    name: '另一个源',
    repoUrl: 'https://second.invalid/tools',
    branch: 'main',
    subdir: '',
    enabled: false,
    authMode: 'token',
    transport: 'https',
    token: 'unrelated-test-only-material',
  });
  store.db
    .prepare('UPDATE tool_source_secrets SET value=? WHERE sourceId=?')
    .run(sealed(), other.id);
  expect(() => vault.toolSourceToken(other.id)).toThrow();
  expect(vault.toolSourceToken(site.id)).toBe(token);
});
