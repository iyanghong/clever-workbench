import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { legacyDocument } from './fixtures/legacy-documents';
import { Store } from '../electron/store';
import { Vault } from '../electron/vault';
import { SystemExports } from '../electron/system-export';
import { ExportFiles } from '../electron/export-files';
import { emptyContent } from '../src/domain';
import { Backups } from '../electron/backup';
import type { SystemExportOptions } from '../src/export-types';

const roots: string[] = [],
  stores: Store[] = [],
  vaults: Vault[] = [];
afterEach(() => {
  for (const vault of vaults.splice(0)) vault.lock();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
async function files(filename: string) {
  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    yauzl.open(filename, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      const result = new Map<string, Buffer>();
      zip.on('error', reject);
      zip.on('end', () => resolve(result));
      zip.on('entry', (entry: yauzl.Entry) =>
        zip.openReadStream(entry, (error, stream) => {
          if (error || !stream) return reject(error);
          const chunks: Buffer[] = [];
          stream.on('data', (chunk) => chunks.push(chunk));
          stream.on('error', reject);
          stream.on('end', () => {
            result.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        }),
      );
      zip.readEntry();
    });
  });
}

test('应用引用的通用文档只导出一份，多连接和部署运维配置进入资料包', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-export-details-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  const systemId = store.mutate({ type: 'system.save', name: '资料验证' }).createdId!;
  const environmentId = store.mutate({
    type: 'environment.save',
    systemId,
    name: '生产',
  }).createdId!;
  const doc = store.mutate({ type: 'document.create' }).createdId!;
  store.mutate({
    ...store.document(doc),
    type: 'document.edit',
    title: '共用手册',
    markdown: '共享的操作正文',
  });
  store.mutate({ type: 'document.create' });
  const serviceId = store.mutate({
    type: 'service.save',
    systemId,
    name: '应用',
    documentIds: [doc],
    firstNode: {
      name: '节点',
      environmentId,
      serverId: null,
      address: '',
      port: '8080',
      mode: 'fixed',
      count: '',
      notes: '',
      fields: { 部署方式: 'Docker', 日志位置: '/srv/app/logs' },
      documentIds: [doc],
    },
  }).createdId!;
  store.mutate({
    type: 'resource.save',
    systemId,
    environmentId: null,
    kind: 'database',
    name: '多连接数据库',
    connections: [
      {
        id: 'business',
        label: '业务连接',
        address: 'db.example.test',
        port: '5432',
        role: '主',
        serverId: null,
      },
      {
        id: 'management',
        label: '管理连接',
        address: 'admin.example.test',
        port: '9000',
        role: '管理',
        serverId: null,
      },
    ],
  });
  store.mutate({
    type: 'operation.save',
    value: {
      systemId,
      environmentId,
      serviceId,
      resourceId: null,
      documentId: null,
      name: '备份',
      kind: 'backup',
      frequency: '每日',
      status: 'active',
      notes: '',
      fields: { 目标位置: '/archive', 保留周期: '30 天' },
    },
  });
  const exporter = new SystemExports(store, vault);
  const options: SystemExportOptions = {
    systemId,
    formats: ['markdown'],
    includeDocuments: true,
    includeTasks: false,
    secretKinds: [],
  };
  expect(exporter.fileExtension(options)).toBe('zip');
  const target = path.join(root, 'details.zip');
  await exporter.write(options, target);
  const entries = await files(target);
  expect([...entries.keys()].filter((key) => key.startsWith('Markdown/文档/'))).toHaveLength(1);
  const overview = entries.get('Markdown/系统总览.md')!.toString();
  for (const value of [
    'admin.example.test',
    '9000',
    '/srv/app/logs',
    'Docker',
    '/archive',
    '30 天',
  ])
    expect(overview).toContain(value);
  expect(overview.match(/操作文档：\[共用手册\]/g)).toHaveLength(2);
  expect(exporter.fileExtension({ ...options, includeDocuments: false })).toBe('md');
});

test('可排除文档和任务，按本地开始日期含首尾筛选任务，无文档直接导出一个文件', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-export-selection-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  const systemId = store.mutate({ type: 'system.save', name: '筛选平台' }).createdId!;
  const otherSystemId = store.mutate({ type: 'system.save', name: '其他平台' }).createdId!;
  const documentId = store.mutate({ type: 'document.create', context: { systemId } }).createdId!;
  store.mutate({ ...store.document(documentId), type: 'document.edit', markdown: '文档正文' });
  for (const [title, startedAt, owner, deleted] of [
    ['区间之前', new Date(2025, 9, 19, 23, 59).getTime(), systemId, false],
    ['首日零点', new Date(2025, 9, 20).getTime(), systemId, false],
    ['末日最后一分钟', new Date(2025, 9, 21, 23, 59).getTime(), systemId, false],
    ['区间之后', new Date(2025, 9, 22).getTime(), systemId, false],
    ['其他系统任务', new Date(2025, 9, 20).getTime(), otherSystemId, false],
    ['回收站任务', new Date(2025, 9, 20).getTime(), systemId, true],
  ] as const) {
    const id = store.mutate({
      type: 'task.create',
      draft: {
        title,
        startedAt,
        systemId: owner,
        projectId: null,
        content: emptyContent(),
        markdown: `${title}正文`,
      },
    }).createdId!;
    if (deleted) store.mutate({ type: 'task.delete', id });
  }
  const exporter = new SystemExports(store, vault);
  const target = path.join(root, '系统资料.md');
  const options: SystemExportOptions = {
    systemId,
    formats: ['markdown'],
    secretKinds: [],
    includeDocuments: false,
    includeTasks: true,
  };
  expect(await exporter.write(options, target)).toEqual({ path: target, files: 1 });
  const all = fs.readFileSync(target, 'utf8');
  for (const title of ['区间之前', '首日零点', '末日最后一分钟', '区间之后'])
    expect(all).toContain(`${title}正文`);
  for (const excluded of ['文档正文', '其他系统任务', '回收站任务'])
    expect(all).not.toContain(excluded);
  for (const [start, end, included, excluded] of [
    ['2025-10-20', '2025-10-21', ['首日零点', '末日最后一分钟'], ['区间之前', '区间之后']],
    ['2025-10-21', '', ['末日最后一分钟', '区间之后'], ['区间之前', '首日零点']],
    ['', '2025-10-20', ['区间之前', '首日零点'], ['末日最后一分钟', '区间之后']],
    ['2025-10-20', '2025-10-20', ['首日零点'], ['末日最后一分钟']],
    ['2027-01-01', '', [], ['区间之前', '首日零点', '末日最后一分钟', '区间之后']],
  ] as const) {
    await exporter.write({ ...options, taskStartDate: start, taskEndDate: end }, target);
    const markdown = fs.readFileSync(target, 'utf8');
    for (const title of included) expect(markdown).toContain(`${title}正文`);
    for (const title of excluded) expect(markdown).not.toContain(`${title}正文`);
  }
  await exporter.write({ ...options, includeTasks: false }, target);
  expect(fs.readFileSync(target, 'utf8')).not.toContain('正文');
  const before = fs.readFileSync(target);
  for (const invalid of [
    { includeDocuments: 'false' },
    { includeTasks: 0 },
    { taskStartDate: 123 },
    { taskEndDate: null },
    { taskStartDate: '2026-02-30' },
    { taskEndDate: '2025-02-29' },
    { taskStartDate: '2025-10-22', taskEndDate: '2025-10-20' },
    { formats: ['markdown', 'pdf'] },
  ]) {
    await expect(
      exporter.write({ ...options, ...invalid } as SystemExportOptions, target),
    ).rejects.toThrow();
    expect(fs.readFileSync(target)).toEqual(before);
  }
  await store.knowledge.trash(documentId, (filename) => fs.promises.unlink(filename));
  expect(await exporter.write({ ...options, includeDocuments: true }, target)).toEqual({
    path: target,
    files: 1,
  });
});

test('任务合并保留各自引用链接和内嵌图片，无文档时拒绝以多格式生成 ZIP', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-export-inline-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  const systemId = store.mutate({ type: 'system.save', name: '单文件平台' }).createdId!;
  const image = store.importImage(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
      'base64',
    ),
    '任务图片.png',
  );
  for (const title of ['第一项', '第二项'])
    store.mutate({
      type: 'task.create',
      draft: {
        title,
        systemId,
        projectId: null,
        content: emptyContent(),
        markdown: `[${title}链接][ref]\n\n[ref]: https://example.test/${title === '第一项' ? 'first' : 'second'}\n\n![图片](${image.src})\n\n\`\`\`text\n${image.src}\n\`\`\``,
      },
    });
  const options: SystemExportOptions = {
    systemId,
    formats: ['markdown'],
    secretKinds: [],
    includeDocuments: true,
    includeTasks: true,
  };
  const exports = new ExportFiles(store, async (format, markdown, assets) => {
    expect(markdown).toContain('第一项链接');
    expect(markdown).toContain('第二项链接');
    expect(assets.size).toBe(1);
    return Buffer.from(format);
  });
  const exporter = new SystemExports(store, vault, exports);
  expect(exporter.fileExtension(options)).toBe('md');
  const target = path.join(root, '资料.md');
  await exporter.write(options, target);
  const markdown = fs.readFileSync(target, 'utf8');
  expect(markdown).toContain('[第一项链接](<https://example.test/first>)');
  expect(markdown).toContain('[第二项链接](<https://example.test/second>)');
  expect(markdown.match(/!\[图片\]\(data:image\/png;base64,/g)).toHaveLength(2);
  expect(markdown).toContain(`\`\`\`text\n${image.src}\n\`\`\``);
  const multiple: SystemExportOptions = { ...options, formats: ['markdown', 'docx', 'pdf'] };
  expect(() => exporter.fileExtension(multiple)).toThrow('单文件导出请选择一种文件格式');
  const bundle = path.join(root, '资料.zip');
  await expect(exporter.write(multiple, bundle)).rejects.toThrow('单文件导出请选择一种文件格式');
  expect(fs.existsSync(bundle)).toBe(false);
  for (const format of ['docx', 'pdf'] as const) {
    expect(exporter.fileExtension({ ...options, formats: [format] })).toBe(format);
    expect(
      (await exporter.write({ ...options, formats: [format] }, path.join(root, `资料.${format}`)))
        .files,
    ).toBe(1);
  }
  fs.rmSync(path.join(store.directory, 'assets'), { recursive: true });
  await expect(exporter.write(options, target)).rejects.toThrow('图片无法读取');
  expect(fs.readFileSync(target, 'utf8')).toBe(markdown);
  await exporter.write({ ...options, includeTasks: false }, target);
  expect(fs.readFileSync(target, 'utf8')).not.toContain('第一项');
});

test.each([false, true])(
  '导出过程中锁定会取消秘密输出，失败保留原文件并清理本次临时文件（ZIP：%s）',
  async (bundle) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-export-cancel-'));
    roots.push(root);
    const store = new Store(root);
    stores.push(store);
    const vault = new Vault(store);
    vaults.push(vault);
    await vault.initialize('fictional-export-cancel-password');
    const systemId = store.mutate({ type: 'system.save', name: '订单平台' }).createdId!;
    if (bundle) store.mutate({ type: 'document.create', context: { systemId } });
    vault.capture({
      kind: 'access',
      systemId,
      environmentId: null,
      name: 'GitLab',
      username: 'reader',
      password: 'fictional-export-secret',
    });
    const target = path.join(root, 'existing.zip');
    fs.writeFileSync(target, 'original-export');
    const exporter = new SystemExports(store, vault);
    const pending = exporter.write(
      {
        systemId,
        includeDocuments: true,
        includeTasks: true,
        formats: ['markdown'],
        secretKinds: ['password'],
      },
      target,
    );
    vault.lock();
    await expect(pending).rejects.toThrow('重新解锁');
    expect(fs.readFileSync(target, 'utf8')).toBe('original-export');
    expect(fs.readdirSync(root).filter((name) => name.startsWith('.workbench-export-'))).toEqual(
      [],
    );
    await expect(
      exporter.write(
        {
          systemId,
          includeDocuments: true,
          includeTasks: true,
          formats: ['invalid'] as any,
          secretKinds: [],
        },
        target,
      ),
    ).rejects.toThrow('格式');
    expect(fs.readFileSync(target, 'utf8')).toBe('original-export');
  },
);

test('长文档输出不会在重新解锁或资料恢复后迟到发布旧会话内容', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-export-session-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  const password = 'fictional-export-session-password';
  await vault.initialize(password);
  const systemId = store.mutate({ type: 'system.save', name: '订单平台' }).createdId!;
  vault.capture({
    kind: 'access',
    systemId,
    environmentId: null,
    name: 'GitLab',
    password: 'fictional-sensitive-export',
  });
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const render = async () => {
    started();
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return Buffer.from('%PDF-1.7\nfictional-renderer-output');
  };
  const exports = new ExportFiles(store, render);
  const exporter = new SystemExports(store, vault, exports);
  const target = path.join(root, 'late.zip');
  const first = exporter.write(
    {
      systemId,
      includeDocuments: true,
      includeTasks: true,
      formats: ['pdf'],
      secretKinds: ['password'],
    },
    target,
  );
  await entered;
  vault.lock();
  await vault.unlock(password);
  release();
  await expect(first).rejects.toThrow('重新解锁');
  await exports.whenIdle();
  expect(fs.existsSync(target)).toBe(false);
  const backups = new Backups(store);
  const backupFile = path.join(root, 'source.cwb');
  await backups.create(backupFile);
  const prepared = await backups.inspect(backupFile, password);
  const second = exporter.write(
    { systemId, includeDocuments: true, includeTasks: true, formats: ['pdf'], secretKinds: [] },
    target,
  );
  await backups.restore(prepared.token);
  release();
  await expect(second).rejects.toThrow('资料库已切换');
  await exports.whenIdle();
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readdirSync(root).filter((name) => name.startsWith('.workbench-export-'))).toEqual([]);
});

test('Markdown 系统资料包包含独立文档、任务、图片和所选密码，排除其他系统、通用与回收站', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-system-export-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  await vault.initialize('fictional-export-master-password');
  const a = store.mutate({ type: 'system.save', name: '订单/平台' }).createdId!;
  const b = store.mutate({ type: 'system.save', name: '设备平台' }).createdId!;
  const server = vault.capture({
    kind: 'server',
    systemId: a,
    environmentId: null,
    name: '应用节点',
    address: '192.0.2.10',
    fields: { 操作系统: 'Kylin Linux V10', CPU: '16 核', 内存: '32G', 硬盘: '500G' },
    username: 'deploy',
    password: 'fictional|password<&>',
  }).createdId;
  const account = store.snapshot().accounts.find((item) => item.resourceId === server)!;
  vault.save(account.id, 'token', 'fictional-token-excluded');
  const image = store.importImage(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
      'base64',
    ),
    '现场.png',
  );
  for (const [systemId, title, markdown, deleted] of [
    [a, '排障/说明 (生产)#1', `正文与图片\n\n![现场](${image.src})`, false],
    [a, '排障/说明 (生产)#1', '同名独立文档', false],
    [a, '已删除', 'excluded-trash-marker', true],
    [b, '其他系统', 'excluded-system-marker', false],
    [null, '通用模板', 'excluded-common-marker', false],
  ] as const) {
    if (markdown.includes('workbench-asset:')) {
      legacyDocument(store, title, markdown, { systemId });
      continue;
    }
    const id = store.mutate({ type: 'document.create', context: { systemId } }).createdId!;
    store.mutate({ ...store.document(id), type: 'document.edit', title, markdown });
    if (deleted) await store.knowledge.trash(id, (filename) => fs.promises.unlink(filename));
  }
  store.mutate({
    type: 'task.create',
    draft: {
      title: '无项目系统任务',
      dueAt: { kind: 'date', value: '2026-10-23' },
      urgentAt: { kind: 'date', value: '2026-10-20' },
      projectId: null,
      systemId: a,
      content: emptyContent(),
      markdown: '任务正文完整保留',
    },
  });
  const before = store.snapshot();
  const target = path.join(root, 'export.zip');
  const exporter = new SystemExports(store, vault);
  await exporter.write(
    {
      systemId: a,
      includeDocuments: true,
      includeTasks: true,
      formats: ['markdown'],
      secretKinds: ['password'],
    },
    target,
  );
  const output = await files(target);
  const overview = output.get('Markdown/系统总览.md')!.toString();
  expect(overview).toContain('32G');
  expect(overview).toContain('192.0.2.10');
  expect(overview).toContain('fictional|password<&>');
  const documents = [...output].filter(([name]) => name.startsWith('Markdown/文档/'));
  expect(documents).toHaveLength(2);
  expect(new Set(documents.map(([name]) => name)).size).toBe(2);
  for (const link of overview.matchAll(/\]\(([^)]+)\)/g))
    expect(output.has(`Markdown/${decodeURIComponent(link[1].replace(/^<|>$/g, ''))}`)).toBe(true);
  const markdown = [...output]
    .filter(([name]) => name.endsWith('.md'))
    .map(([, bytes]) => bytes.toString())
    .join('\n');
  expect(markdown).toContain('任务正文完整保留');
  expect(markdown).toContain('预计完成时间');
  expect(markdown).toContain('2026-10-23');
  expect(markdown).toContain('临期开始时间');
  expect(markdown).toContain('../图片/');
  expect(markdown).not.toContain('workbench-asset:');
  for (const excluded of [
    'excluded-trash-marker',
    'excluded-system-marker',
    'excluded-common-marker',
    'fictional-token-excluded',
  ])
    expect(markdown).not.toContain(excluded);
  expect(
    [...output.keys()].some((name) => name.startsWith('Markdown/图片/') && name.endsWith('.png')),
  ).toBe(true);
  expect(store.snapshot()).toEqual(before);
  vault.save(account.id, 'privateKey', 'fictional-private-key');
  await exporter.write(
    {
      systemId: a,
      includeDocuments: true,
      includeTasks: true,
      formats: ['markdown'],
      secretKinds: ['token', 'privateKey'],
    },
    path.join(root, 'keys.zip'),
  );
  const keys = (await files(path.join(root, 'keys.zip'))).get('Markdown/系统总览.md')!.toString();
  expect(keys).toContain('fictional-token-excluded');
  expect(keys).toContain('fictional-private-key');
  expect(keys).not.toContain('fictional|password<&>');
  vault.lock();
  await expect(
    exporter.write(
      {
        systemId: a,
        includeDocuments: true,
        includeTasks: true,
        formats: ['markdown'],
        secretKinds: ['password'],
      },
      path.join(root, 'locked.zip'),
    ),
  ).rejects.toThrow('解锁');
  expect(fs.existsSync(path.join(root, 'locked.zip'))).toBe(false);
  await exporter.write(
    {
      systemId: a,
      includeDocuments: true,
      includeTasks: true,
      formats: ['markdown'],
      secretKinds: [],
    },
    path.join(root, 'metadata.zip'),
  );
  expect(
    (await files(path.join(root, 'metadata.zip'))).get('Markdown/系统总览.md')!.toString(),
  ).not.toContain('fictional|password<&>');
  await expect(
    exporter.write(
      {
        systemId: a,
        includeDocuments: true,
        includeTasks: true,
        formats: ['markdown'],
        secretKinds: [],
      },
      path.join(root, 'missing-directory', 'out.zip'),
    ),
  ).rejects.toThrow();
  fs.rmSync(path.join(store.directory, 'assets'), { recursive: true });
  await expect(
    exporter.write(
      {
        systemId: a,
        includeDocuments: true,
        includeTasks: true,
        formats: ['markdown'],
        secretKinds: [],
      },
      target,
    ),
  ).rejects.toThrow('图片无法读取');
  expect((await files(target)).get('Markdown/系统总览.md')).toEqual(
    output.get('Markdown/系统总览.md'),
  );
});

test('形似图片 URI 的密码和代码原样保留，只打包真正图片节点，外部图片改为说明', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-image-nodes-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  await vault.initialize('fictional-image-node-password');
  const systemId = store.mutate({ type: 'system.save', name: '节点语义' }).createdId!;
  const missing = `workbench-asset://image/${'a'.repeat(64)}.png`;
  vault.capture({ kind: 'access', systemId, environmentId: null, name: '入口', password: missing });
  const image = store.importImage(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
      'base64',
    ),
    '截图.png',
  );
  const id = store.mutate({ type: 'document.create', context: { systemId } }).createdId!;
  store.mutate({
    ...store.document(id),
    type: 'document.edit',
    title: '原始代码',
    markdown: `# 说明\n\n\`${image.src}\` 和 \`&copy;\`\n\n\`\`\`text\n![不是图片](${image.src})\n\`\`\`\n\n![真正图片][现场]\n\n[现场]: ${image.src}\n\n![外部](https://example.test/remote.png)\n\n> 引用 **强调**\n\n- [x] 完成\n  - 嵌套\n\n| A | B |\n| --- | ---: |\n| 内容 | 32G |`,
  });
  const target = path.join(root, 'nodes.zip');
  await new SystemExports(store, vault).write(
    {
      systemId,
      includeDocuments: true,
      includeTasks: true,
      formats: ['markdown'],
      secretKinds: ['password'],
    },
    target,
  );
  const output = await files(target);
  expect(output.get('Markdown/系统总览.md')!.toString()).toContain(missing);
  const document = [...output].find(([name]) => name.startsWith('Markdown/文档/'))![1].toString();
  expect(document).toContain(`\`${image.src}\``);
  expect(document).toContain(`![不是图片](${image.src})`);
  expect(document).toContain('`&copy;`');
  expect(document).toContain('外部图片：');
  expect(document).not.toContain('![外部]');
  expect(document).toContain('![真正图片](../图片/');
  expect(document).toContain('- [x] 完成');
  expect([...output.keys()].filter((name) => name.startsWith('Markdown/图片/'))).toHaveLength(1);
});

test('新台账范围、节点、运维和任务历史进入导出与完整备份，恢复保留身份', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-expanded-export-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  const password = 'fictional-expanded-backup-password';
  await vault.initialize(password);
  const systemId = store.mutate({ type: 'system.save', name: '扩展平台' }).createdId!,
    prod = store.mutate({ type: 'environment.save', systemId, name: '生产' }).createdId!,
    testing = store.mutate({ type: 'environment.save', systemId, name: '测试' }).createdId!;
  const server = store.mutate({
    type: 'resource.save',
    systemId,
    environmentId: null,
    kind: 'server',
    name: '应用节点',
    address: '192.0.2.19',
  }).createdId!;
  store.mutate({
    type: 'scope.save',
    kind: 'resource',
    ownerId: server,
    scope: { environmentIds: [prod, testing], tags: ['内网'] },
  });
  const service = store.mutate({ type: 'service.save', systemId, name: '订单服务' }).createdId!;
  const node = store.mutate({
    type: 'node.save',
    value: {
      serviceId: service,
      environmentId: prod,
      name: '独立节点',
      serverId: server,
      address: '',
      port: '8080',
      notes: '调度说明',
      mode: 'fixed',
      count: '',
    },
  }).createdId!;
  const operation = store.mutate({
    type: 'operation.save',
    value: {
      systemId,
      environmentId: prod,
      serviceId: service,
      resourceId: null,
      documentId: null,
      name: '每日巡检',
      kind: 'job',
      frequency: '每日 02:00',
      status: 'unverified',
      notes: '先校对',
    },
  }).createdId!;
  const task = store.mutate({
    type: 'task.create',
    draft: {
      title: '迁移任务',
      projectId: null,
      systemId,
      content: emptyContent(),
      markdown: '任务正文',
      history: '原项目：建设一期',
    },
  }).createdId!;
  const exportPath = path.join(root, 'expanded.md');
  await new SystemExports(store, vault).write(
    {
      systemId,
      includeDocuments: true,
      includeTasks: true,
      formats: ['markdown'],
      secretKinds: [],
    },
    exportPath,
  );
  const overview = fs.readFileSync(exportPath, 'utf8');
  for (const value of ['生产、测试', '内网', '独立节点', '192.0.2.19', '每日巡检', '每日 02:00'])
    expect(overview).toContain(value);
  expect(overview.match(/### 应用节点/g) || []).toHaveLength(1);
  expect(overview).toContain('原项目：建设一期');
  expect(overview).not.toContain('| 项目 |');
  expect(store.globalSearch('独立节点')[0].kind).toBe('deployment');
  expect(store.globalSearch('每日巡检')[0].kind).toBe('operation');
  expect(store.globalSearch('内网 应用节点').some((hit) => hit.id === server)).toBe(true);
  const backup = new Backups(store),
    backupPath = path.join(root, 'complete.cwb');
  await backup.create(backupPath);
  store.mutate({ type: 'node.delete', id: node });
  store.mutate({ type: 'operation.delete', id: operation });
  const info = await backup.inspect(backupPath, password);
  await backup.restore(info.token);
  expect(store.snapshot().deploymentNodes[0]).toMatchObject({ id: node, serverId: server });
  expect(store.snapshot().operations[0].id).toBe(operation);
  expect(store.task(task).history).toBe('原项目：建设一期');
  expect(store.snapshot().scopes.find((s) => s.ownerId === server)?.environmentIds).toEqual([
    prod,
    testing,
  ]);
});

test('交接包按原格式导出系统和运维引用的资料，安全保留相对图片、来源和跳过清单', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-raw-export-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  const kb = store.knowledge,
    space = kb.spaces.get(),
    folder = kb.spaces.root(space.id);
  const { samples } = await import('./fixtures/knowledge-samples');
  await samples(folder);
  const systemId = store.mutate({ type: 'system.save', name: '门户' }).createdId!;
  fs.mkdirSync(path.join(folder, 'assets'));
  fs.copyFileSync(path.join(folder, '图片.png'), path.join(folder, 'assets', '现 场.png'));
  const body = '# 图文说明\r\n\r\n![图](./assets/现%20场.png)\r\n';
  const id = store.mutate({
    type: 'document.create',
    context: { systemId },
    initial: { title: '图文', markdown: body, content: emptyContent() },
  }).createdId!;
  await kb.refresh();
  const find = (name: string) => store.snapshot().documents.find((d) => d.relativePath === name)!;
  const names = ['备份.pdf', '演示.pptx', '配置.xlsx', '老文档.doc', '图片.png'];
  store.mutate({
    type: 'service.save',
    systemId,
    name: '服务甲',
    documentIds: [id, ...names.map((n) => find(n).id)],
  });
  const wordId = find('手册.docx').id;
  store.mutate({
    type: 'operation.save',
    value: {
      systemId,
      environmentId: null,
      serviceId: null,
      resourceId: null,
      documentId: wordId,
      name: '每周归档',
      kind: 'backup',
      frequency: '每周',
      status: 'active',
      notes: '',
    },
  });
  const options: SystemExportOptions = {
    systemId,
    formats: ['markdown'],
    secretKinds: [],
    includeDocuments: true,
    includeTasks: false,
  };
  const exporter = new SystemExports(store, vault);
  const target = path.join(root, '原件.zip');
  expect(exporter.preflight(options)).toEqual([]);
  await exporter.write(options, target);
  const entries = await files(target);
  const manifest = entries.get('Markdown/系统总览.md')!.toString();
  for (const token of [
    '服务甲',
    '运维记录',
    '每周归档',
    '我的知识库',
    'PPTX',
    '手册.docx',
    '图文.md',
  ])
    expect(manifest).toContain(token);
  expect(manifest).not.toContain(folder);
  for (const name of [...names, '手册.docx', '图文.md', 'assets/现 场.png']) {
    const originals = [...entries].filter(
      ([key]) => key.startsWith('原文件/') && key.endsWith('/' + name),
    );
    expect(originals, name).toHaveLength(1);
    expect(originals[0][1]).toEqual(fs.readFileSync(path.join(folder, name)));
  }
  const note = [...entries.keys()].find((k) => k.endsWith('/图文.md'))!;
  expect(entries.has(path.posix.join(path.posix.dirname(note), 'assets', '现 场.png'))).toBe(true);
  expect([...entries.keys()].some((k) => /(\.\.|坏文档|交接\.csv)/.test(k))).toBe(false);
  const limited = new SystemExports(store, vault, undefined, { single: 1024, total: 64 });
  const alerts = limited.preflight(options);
  expect(alerts.some((a) => a.reason.includes('单文件'))).toBe(true);
  expect(alerts.some((a) => a.reason.includes('总量'))).toBe(true);
  fs.unlinkSync(path.join(folder, '手册.docx'));
  await kb.refresh();
  const issues = exporter.preflight(options);
  expect(issues).toMatchObject([{ id: wordId, reason: expect.stringContaining('失联') }]);
  const before = fs.readFileSync(target);
  await expect(exporter.write(options, target)).rejects.toThrow(/跳过|失联/);
  expect(fs.readFileSync(target)).toEqual(before);
  await exporter.write({ ...options, skipUnavailable: issues.map((i) => i.key) }, target);
  const revised = await files(target);
  expect([...revised.keys()].some((k) => k.endsWith('.docx'))).toBe(false);
  expect(revised.get('Markdown/系统总览.md')!.toString()).toContain('已跳过');
  kb.detach(space.id);
  expect(exporter.preflight(options).every((item) => item.reason.includes('绑定'))).toBe(true);
});

test('超出笔记读取上限的 Markdown 先提示图片无法核对，确认后才跳过，纯文本原件仍可交接', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-oversize-note-'));
  roots.push(root);
  const store = new Store(root);
  stores.push(store);
  const vault = new Vault(store);
  vaults.push(vault);
  const kb = store.knowledge;
  const folder = kb.spaces.root(kb.spaces.get().id);
  const systemId = store.mutate({ type: 'system.save', name: '运行记录' }).createdId!;
  const large = Buffer.alloc(10_000_001, 0x61);
  large.write('![现场](./assets/现场.png)\n');
  fs.writeFileSync(path.join(folder, '手记.markdown'), large);
  fs.writeFileSync(path.join(folder, '数据.txt'), large);
  await kb.refresh();
  const docs = store.snapshot().documents;
  const note = docs.find((item) => item.relativePath === '手记.markdown')!;
  store.mutate({
    type: 'service.save',
    systemId,
    name: '服务',
    documentIds: docs.map((item) => item.id),
  });
  const options: SystemExportOptions = {
    systemId,
    formats: ['markdown'],
    secretKinds: [],
    includeDocuments: true,
    includeTasks: false,
  };
  const exporter = new SystemExports(store, vault);
  const issues = exporter.preflight(options);
  expect(issues).toMatchObject([{ id: note.id, reason: expect.stringMatching(/10 MB.*图片/) }]);
  const target = path.join(root, '交接.zip');
  await expect(exporter.write(options, target)).rejects.toThrow(/跳过/);
  expect(fs.existsSync(target)).toBe(false);
  await exporter.write({ ...options, skipUnavailable: [issues[0].key] }, target);
  const entries = await files(target);
  expect([...entries.keys()].some((name) => name.endsWith('/手记.markdown'))).toBe(false);
  expect([...entries].find(([name]) => name.endsWith('/数据.txt'))?.[1].equals(large)).toBe(true);
  expect(entries.get('Markdown/系统总览.md')!.toString()).toContain('已跳过');
});
