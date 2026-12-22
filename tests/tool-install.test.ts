import { expect, test, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Sandbox } from '../electron/marketplace/sandbox';
import { Store, schemaVersion } from '../electron/store';
import { toolFixture } from './tool-package-fixture';
import { inspectToolPackage } from '../electron/marketplace/package';
import { ToolRepository } from '../electron/marketplace/repository';

const opened: Store[] = [];
export function openStore() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-installed-')));
  opened.push(store);
  return store;
}
afterEach(() => {
  for (const store of opened.splice(0)) {
    store.close();
    fs.rmSync(store.root, { recursive: true, force: true });
  }
});

test('安装后按当前资料代次启动，升级检查失败时保留运行文件和原始包，内置身份不可覆盖', async () => {
  const store = openStore(),
    tools = new ToolRepository(store);
  expect(tools.installed()).toEqual([]);
  expect(store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(schemaVersion);
  const original = await inspectToolPackage(await toolFixture());
  await tools.install(original);
  expect(tools.installed()).toMatchObject([
    { id: 'demo-tool', version: '1.0.0', packageHash: original.hash },
  ]);
  expect(await tools.packageBytes('demo-tool')).toEqual(original.bytes);
  const newer = await inspectToolPackage(await toolFixture({ version: '1.1.0' }, '新版'));
  await expect(
    tools.install(newer, undefined, () => {
      throw Error('代次已切换');
    }),
  ).rejects.toThrow('代次');
  expect(
    fs.readFileSync(path.join(store.directory, 'tool-runtime/demo-tool/dist/index.html'), 'utf8'),
  ).toContain('离线样例');
  expect(await tools.packageBytes('demo-tool')).toEqual(original.bytes);
  await tools.install(newer);
  expect(tools.installed()[0].version).toBe('1.1.0');
  expect(fs.readdirSync(path.join(store.directory, 'tool-packages'))).toEqual([
    newer.hash + '.cwbtool',
  ]);
  await expect(
    tools.install(await inspectToolPackage(await toolFixture({ id: 'zip-text' }))),
  ).rejects.toThrow('内置');
});

test('工具存储按身份隔离，升级保留偏好，拒绝缺少权限和超出容量的写入', async () => {
  const store = openStore(),
    tools = new ToolRepository(store);
  for (const [id, permissions] of [
    ['demo-tool', ['storage']],
    ['untrusted', ['clipboard']],
    ['another', ['storage']],
  ] as const)
    await tools.install(await inspectToolPackage(await toolFixture({ id, permissions })));
  const kv = (id: string, action: string, ...args: unknown[]) => tools.storage(id, action, args);
  kv('demo-tool', 'set', 'opts', { flag: true });
  await tools.install(await inspectToolPackage(await toolFixture({ version: '1.0.1' })));
  expect(kv('demo-tool', 'get', 'opts')).toEqual({ flag: true });
  expect(kv('another', 'get', 'opts')).toBeNull();
  expect(() => kv('untrusted', 'get', 'opts')).toThrow(/权限/);
  expect(() => kv('demo-tool', 'set', 'large', '字'.repeat(50000))).toThrow(/128/);
  for (let i = 0; i < 16; i++) kv('demo-tool', 'set', 'large' + i, 'a'.repeat(130000));
  expect(() => kv('demo-tool', 'set', 'overflow', 'x'.repeat(24000))).toThrow(/2 MB/);
  kv('demo-tool', 'clear');
  expect(kv('demo-tool', 'keys')).toEqual([]);
});

test('首页常用与外部工具统一排序，卸载彻底清除偏好、收藏和文件', async () => {
  const store = openStore(),
    repo = new ToolRepository(store);
  const checked = await inspectToolPackage(await toolFixture());
  await repo.install(checked);
  const id = 'demo-tool';
  store.mutate({ type: 'favorite.set', kind: 'tool', id: 'zip-text', pinned: true });
  store.mutate({ type: 'favorite.set', kind: 'tool', id, pinned: true });
  store.mutate({ type: 'favorite.move', kind: 'tool', id, direction: -1 });
  expect(store.snapshot().favorites.map((f) => f.id)).toEqual([id, 'zip-text']);
  repo.storage(id, 'set', ['theme', 'a']);
  await repo.uninstall(id, checked.hash);
  expect(store.snapshot().favorites.map((f) => f.id)).toEqual(['zip-text']);
  expect(repo.installed()).toHaveLength(0);
  expect(fs.existsSync(path.join(store.directory, 'tool-runtime', id))).toBe(false);
  expect(fs.readdirSync(path.join(store.directory, 'tool-packages'))).toHaveLength(0);
  await repo.install(checked);
  expect(repo.storage(id, 'keys', [])).toEqual([]);
});

test('事务写入失败撤销运行目录与包的切换，同版本重装可修复已登记的损坏文件', async () => {
  const store = openStore(),
    repo = new ToolRepository(store);
  const installed = await inspectToolPackage(await toolFixture());
  const upgraded = await inspectToolPackage(await toolFixture({ version: '2.0.0' }, '新版'));
  await repo.install(installed);
  const archive = path.join(store.directory, 'tool-packages', installed.hash + '.cwbtool');
  const entry = path.join(store.directory, 'tool-runtime/demo-tool/dist/index.html');
  store.db.exec(
    "CREATE TRIGGER reject_tool BEFORE UPDATE ON installed_tools BEGIN SELECT RAISE(ABORT,'模拟写入失败'); END",
  );
  await expect(repo.install(upgraded)).rejects.toThrow('模拟写入失败');
  expect(repo.get('demo-tool').version).toBe('1.0.0');
  expect(fs.readFileSync(entry, 'utf8')).toContain('离线样例');
  expect(fs.readdirSync(path.dirname(archive))).toEqual([installed.hash + '.cwbtool']);
  fs.writeFileSync(archive, '已损坏');
  await expect(repo.packageBytes('demo-tool')).rejects.toThrow('损坏');
  await expect(repo.install(installed)).rejects.toThrow('模拟写入失败');
  expect(fs.readFileSync(archive, 'utf8')).toBe('已损坏');
  store.db.exec('DROP TRIGGER reject_tool');
  await repo.install(installed);
  expect(await repo.packageBytes('demo-tool')).toEqual(installed.bytes);
});

test('卸载不删除被外部替换的未知目录，重装不会覆盖未知目录', async () => {
  const store = openStore(),
    repo = new ToolRepository(store);
  const checked = await inspectToolPackage(await toolFixture());
  await repo.install(checked);
  const dir = path.join(store.directory, 'tool-runtime/demo-tool');
  fs.renameSync(dir, dir + '-held');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'keep'), '保留');
  await expect(repo.install(checked)).rejects.toThrow(/占用|归属/);
  await repo.uninstall('demo-tool', checked.hash);
  expect(fs.readFileSync(path.join(dir, 'keep'), 'utf8')).toBe('保留');
  expect(repo.installed()).toHaveLength(0);
});

test('协议只在有效会话下返回已核对的资源，拒绝改写、链接、非入口文档与越权会话', async () => {
  const store = openStore(),
    repo = new ToolRepository(store);
  const checked = await inspectToolPackage(
    await toolFixture({}, '<script src="a.js"></script>', [
      ['dist/a.js', '1'],
      ['dist/b.html', '<p>other</p>'],
    ]),
  );
  await repo.install(checked);
  const sandbox = new Sandbox(repo, store.directory);
  const { token, url } = await sandbox.open('demo-tool');
  const request = (file: string) => sandbox.respond(new Request(new URL(file, url)));
  const response = await sandbox.respond(new Request(url));
  expect(response.status).toBe(200);
  expect(response.headers.get('content-security-policy')).toContain("connect-src 'none'");
  expect((await request('index.html')).status).toBe(404);
  expect((await request('b.html')).status).toBe(404);
  expect((await request('a.js')).status).toBe(200);
  expect((await request('workbench-tool://another/dist/a.js?session=' + token)).status).toBe(404);
  const asset = path.join(store.directory, 'tool-runtime/demo-tool/dist/a.js');
  fs.chmodSync(asset, 0o600);
  fs.writeFileSync(asset, '2');
  expect((await request('a.js')).status).toBe(404);
  fs.rmSync(asset);
  const other = path.join(store.root, 'outside');
  fs.writeFileSync(other, '1');
  fs.symlinkSync(other, asset);
  expect((await request('a.js')).status).toBe(404);
  sandbox.close(token);
  expect((await sandbox.respond(new Request(url))).status).toBe(404);
});
