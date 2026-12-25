import { expect, test } from 'vitest';
import { toolFixture, fixtureZip } from './tool-package-fixture';
import {
  inspectToolPackage,
  createBundle,
  inspectBundle,
  sha256,
} from '../electron/marketplace/package';

test('可从 UTF-8 标准 ZIP 读取工具的权限、入口和资源', async () => {
  const pkg = await inspectToolPackage(
    await toolFixture({}, undefined, [['dist/图标.svg', '<svg/>']]),
    '0.1.38',
  );
  expect(pkg.manifest).toMatchObject({
    id: 'demo-tool',
    permissions: ['storage'],
    entry: 'dist/index.html',
  });
  expect(pkg.files.get('dist/图标.svg')?.toString()).toBe('<svg/>');
  expect(pkg.hash).toMatch(/^[a-f0-9]{64}$/);
});

test('拒绝越界、重名、符号链接、特殊设备、损坏数据及超过大小或数量上限的工具包', async () => {
  for (const [path, mode] of [
    ['DIST/index.html'],
    ['dist/INDEX.HTML'],
    ['dist/index.html/sub'],
    ['dist/link', 0o120777],
    ['dist/con.txt'],
    ['dist/.x.'],
    ['__cwb_sdk__.js'],
  ] as [string, number?][]) {
    await expect(
      inspectToolPackage(await toolFixture({}, undefined, [[path, 'data', mode]])),
      path,
    ).rejects.toThrow();
  }
  const unsafe = await toolFixture({}, undefined, [['aa/x', 'y']]);
  for (let start = unsafe.indexOf('aa/x'); start !== -1; start = unsafe.indexOf('aa/x', start + 4))
    unsafe.write('../x', start);
  await expect(inspectToolPackage(unsafe)).rejects.toThrow();
  const corrupt = await toolFixture();
  const cd = corrupt.indexOf(Buffer.from('504b0102', 'hex'));
  corrupt[cd + 16] ^= 1;
  await expect(inspectToolPackage(corrupt)).rejects.toThrow();
  await expect(inspectToolPackage(Buffer.alloc(20 * 1024 ** 2 + 1))).rejects.toThrow(/大小/);
  await expect(
    inspectToolPackage(
      await toolFixture(
        {},
        undefined,
        Array.from({ length: 499 }, (_, i) => ['dist/' + i, '']),
      ),
    ),
  ).rejects.toThrow(/数量/);
  await expect(
    inspectToolPackage(
      await toolFixture({}, undefined, [['dist/big.bin', Buffer.alloc(50 * 1024 ** 2)]]),
    ),
  ).rejects.toThrow(/大小/);
});

test('只接受当前 SDK 和合法清单，动作必须有可验证的契约及入口，危险图标降级', async () => {
  const action = {
    name: 'echo',
    title: '回显',
    description: '回显数据',
    mode: 'headless',
    effect: 'read',
    inputSchema: { type: 'object' },
  };
  for (const invalid of [
    { id: 'bad/..' },
    { id: 'x' },
    { id: 'nul' },
    { version: '01.0.0' },
    { version: '1.0.0-00' },
    { schemaVersion: 2 },
    { author: '' },
    { name: ' ' },
    { sdkVersion: 2 },
    { minAppVersion: '0.1.39' },
    { entry: '../../index.html' },
    { permissions: ['host:vault:read'] },
    { permissions: ['tool:xx:hi', 'tool:xx:hi'] },
    { actions: [action] },
    { actions: [{ ...action, mode: 'ui', inputSchema: { $ref: 'https://invalid' } }] },
    {
      actions: [
        { ...action, mode: 'ui' },
        { ...action, mode: 'ui' },
      ],
    },
  ]) {
    await expect(
      inspectToolPackage(await toolFixture(invalid), '0.1.38').then(() => true),
      JSON.stringify(invalid),
    ).rejects.toThrow();
  }
  const pkg = await inspectToolPackage(
    await toolFixture(
      {
        version: '1.0.0-beta.2',
        minAppVersion: '0.1.38-rc.1',
        actions: [action],
        icon: 'dist/icon.svg',
      },
      undefined,
      [
        ['dist/icon.svg', '<svg onload="alert(0)"/>'],
        ['dist/actions.js', 'export default {}'],
      ],
    ),
    '0.1.38',
  );
  expect(pkg.manifest.actionsEntry).toBe('dist/actions.js');
  expect(pkg.iconData).toBeUndefined();
  const valid = await inspectToolPackage(
    await toolFixture({ icon: 'i.svg' }, undefined, [
      [
        'i.svg',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0" /></svg>',
      ],
    ]),
  );
  expect(valid.iconData).toMatch(/^data:image\/svg\+xml;base64,/);
});

test('合集校验所有子包与清单，一项被篡改时保留其他可导入项，拒绝重复工具或未声明项', async () => {
  const first = await toolFixture(),
    other = await toolFixture({ id: 'data-format' });
  const bytes = await createBundle([first, other]);
  const bundle = await inspectBundle(bytes, '0.1.38');
  expect(bundle.map((x) => x.id)).toEqual(['demo-tool', 'data-format']);
  await expect(createBundle([first, first])).rejects.toThrow(/重复/);
  const tools = [
    {
      id: 'demo-tool',
      name: '离线样例',
      version: '1.0.0',
      file: 'packages/demo-tool-1.0.0.cwbtool',
      sha256: 'a'.repeat(64),
      size: first.length,
    },
    {
      id: 'data-format',
      name: '离线样例',
      version: '1.0.0',
      file: 'packages/data-format-1.0.0.cwbtool',
      sha256: sha256(other),
      size: other.length,
    },
  ];
  const entries: [string, string | Buffer][] = [
    [
      'bundle.json',
      JSON.stringify({ schemaVersion: 1, exportedAt: '2026-01-01T00:00:00Z', tools }),
    ],
    [tools[0].file, first],
    [tools[1].file, other],
  ];
  expect(await inspectBundle(await fixtureZip(entries), '0.1.38')).toMatchObject([
    { error: expect.stringContaining('SHA-256') },
    { id: 'data-format', manifest: { id: 'data-format' } },
  ]);
  await expect(
    inspectBundle(await fixtureZip([...entries, ['extra', 'unexpected']]), '0.1.38'),
  ).rejects.toThrow();
});

test('v2 元数据要求明确工作台版本，v1 仍只接受旧契约', async () => {
  const actions = [
    {
      name: 'open',
      title: '打开',
      description: '打开工具',
      mode: 'ui',
      effect: 'read',
      agentHint: '预填',
      tags: ['日志'],
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string', examples: ['日志'], default: '' } },
      },
    },
  ];
  await expect(inspectToolPackage(await toolFixture({ actions }))).rejects.toThrow();
  const v2 = await toolFixture({ actions, sdkVersion: 2, minAppVersion: '0.1.53' });
  await expect(inspectToolPackage(v2, '0.1.52')).rejects.toThrow();
  expect((await inspectToolPackage(v2, '0.1.53')).manifest.actions).toEqual(actions);
});
