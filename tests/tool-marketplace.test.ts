import { expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fixtureManifest, toolFixture } from './tool-package-fixture';
import { sha256 } from '../electron/marketplace/package';
import { validateRegistry, verifyDownload } from '../electron/marketplace/registry';

test('任意目录生成可重复的索引，检查文件损坏、非法路径、重复 ID 和权限不一致', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-registry-'));
  const root = temp.path,
    tool = path.join(root, 'tools/demo-tool');
  const cli = (mode: string) =>
    execFileSync(process.execPath, ['scripts/marketplace.mjs', mode, root], { stdio: 'pipe' });
  await fs.mkdir(path.join(tool, 'dist'), { recursive: true });
  await fs.writeFile(path.join(tool, 'dist/index.html'), '<h1>工具</h1>');
  await fs.writeFile(path.join(tool, 'manifest.json'), JSON.stringify(fixtureManifest));
  cli('build');
  const index = path.join(root, 'registry.json'),
    data = await fs.readFile(index, 'utf8');
  const registry = validateRegistry(JSON.parse(data)),
    entry = registry.tools[0];
  expect(entry).toMatchObject({
    id: 'demo-tool',
    permissions: ['storage'],
    package: 'packages/demo-tool-1.0.0.cwbtool',
  });
  cli('build');
  cli('check');
  expect(await fs.readFile(index, 'utf8')).toEqual(data);
  const filename = path.join(root, entry.package),
    bytes = await fs.readFile(filename);
  for (const invalid of [
    { package: '../bad.cwbtool' },
    { package: 'http://example.org/a' },
    { package: 'https://u:p@example.org/tool' },
    { size: 50 * 1024 ** 2 },
    { sha256: '123' },
    { bad: true },
  ])
    expect(() => validateRegistry({ ...registry, tools: [{ ...entry, ...invalid }] })).toThrow();
  expect(() => validateRegistry({ ...registry, tools: [entry, entry] })).toThrow(/重复/);
  await expect(verifyDownload({ ...entry, permissions: ['clipboard'] }, bytes)).rejects.toThrow(
    /不一致/,
  );
  await fs.writeFile(
    index,
    JSON.stringify({ ...registry, tools: [{ ...entry, permissions: ['clipboard'] }] }),
  );
  expect(() => cli('check')).toThrow();
  await fs.writeFile(index, data);
  bytes[50] ^= 0xff;
  await fs.writeFile(filename, bytes);
  expect(() => cli('check')).toThrow();
});

test('换压缩器后保留已校验且内容未变的发布包，文件变更或旧包损坏时重建', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-rebuild-'));
  const root = temp.path;
  const build = () =>
    execFileSync(process.execPath, ['scripts/marketplace.mjs', 'build', root], { stdio: 'pipe' });
  const dir = path.join(root, 'tools/demo-tool');
  const index = path.join(root, 'registry.json');
  const page = path.join(dir, 'dist/index.html');
  await fs.mkdir(path.dirname(page), { recursive: true });
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(fixtureManifest));
  await fs.writeFile(page, '<h1>离线样例</h1>');
  build();
  const registry = JSON.parse(await fs.readFile(index, 'utf8'));
  const entry = registry.tools[0];
  const filename = path.join(root, entry.package);
  // Same files, different ZIP metadata, as if a different builder had published them.
  const published = await toolFixture();
  expect(sha256(published)).not.toBe(entry.sha256);
  entry.sha256 = sha256(published);
  entry.size = published.length;
  const previous = JSON.stringify(registry, null, 2) + '\n';
  await fs.writeFile(filename, published);
  await fs.writeFile(index, previous);
  build();
  expect(await fs.readFile(index, 'utf8')).toBe(previous);
  expect(await fs.readFile(filename)).toEqual(published);

  await fs.writeFile(page, '<h1>第二版</h1>');
  build();
  const updated = await fs.readFile(filename);
  expect(sha256(updated)).not.toBe(entry.sha256);
  const changed = validateRegistry(JSON.parse(await fs.readFile(index, 'utf8')));
  expect(
    (await verifyDownload(changed.tools[0], updated)).files.get('dist/index.html')?.toString(),
  ).toBe('<h1>第二版</h1>');
  await fs.writeFile(filename, '损坏');
  build();
  expect(await fs.readFile(filename)).toEqual(updated);
});

test('官方样例可直接运行，解析 UTF-8 JWT 和过期时间，返回捕获组与替换预览', async () => {
  const { pathToFileURL } = await import('node:url');
  const load = async (id: string) =>
    (
      await import(
        /* @vite-ignore */ pathToFileURL(path.resolve('marketplace/tools', id, 'dist/actions.js'))
          .href
      )
    ).default;
  const codec = await load('jwt-codec'),
    regex = await load('regex-tester');
  expect(codec.base64({ input: '工作台' })).toBe('5bel5L2c5Y+w');
  expect(codec.base64({ input: '5bel5L2c5Y-w', decode: true, urlSafe: true })).toBe('工作台');
  expect(codec.url({ input: 'a+b/c' })).toBe('a%2Bb%2Fc');
  const jwt = codec['decode-jwt']({ token: 'e30.eyJleHAiOjF9.sig' });
  expect(jwt).toMatchObject({ header: {}, payload: { exp: 1 }, expired: true });
  expect(() => codec['decode-jwt']({ token: 'oops' })).toThrow();
  expect(regex.match({ pattern: '([a-z]+)=(\\d+)', flags: 'g', text: 'a=1 b=2' })).toMatchObject([
    { index: 0, groups: ['a', '1'] },
    { index: 4, groups: ['b', '2'] },
  ]);
  expect(regex.replace({ pattern: '(a)', text: 'abca', flags: 'g', replacement: '[$1]' })).toBe(
    '[a]bc[a]',
  );
  expect(regex.match({ pattern: '(?=x)', flags: 'g', text: 'xx' })).toHaveLength(2);
});
