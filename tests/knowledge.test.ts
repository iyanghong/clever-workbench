import { afterEach, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../electron/store';
import { ParseWorker } from '../electron/knowledge/pipeline';
import { emptyContent } from '../src/domain';
import { legacyDocument, closeAsLegacy } from './fixtures/legacy-documents';
import { samples, pdfFixture } from './fixtures/knowledge-samples';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-knowledge-'));
  const folder = path.join(root, 'notes');
  const open = () => new Store(path.join(root, 'data'), { defaultSpace: folder });
  const store = open();
  cleanup.push(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { store, root, folder, open };
}

test('新用户在默认知识空间创建带标签的笔记，文件是唯一正文，重启后保留关联', () => {
  const { store, folder, open } = fixture();
  const [space] = store.snapshot().knowledgeSpaces!;
  expect(space).toMatchObject({ accessMode: 'read-write', ready: true, isDefault: true });
  expect(JSON.stringify(space)).not.toContain(folder);
  const systemId = store.mutate({ type: 'system.save', name: '调度中心' }).createdId!;
  const id = store.mutate({
    type: 'document.create',
    context: { systemId },
    tags: ['部署', '值班'],
    initial: { title: '回滚', markdown: '# 步骤\n先停队列', content: emptyContent() },
  }).createdId!;
  const file = path.join(folder, '回滚.md');
  expect(fs.readFileSync(file, 'utf8')).toBe('# 步骤\n先停队列');
  const doc = store.document(id);
  expect(doc).toMatchObject({
    spaceId: space.id,
    relativePath: '回滚.md',
    systemId,
    mediaKind: 'note',
    tags: expect.arrayContaining(['部署', '值班']),
  });
  store.mutate({ ...doc, type: 'document.edit', markdown: '下一步', tags: ['部署'] });
  expect(fs.readFileSync(file, 'utf8')).toBe('下一步');
  expect(
    store.db.prepare('SELECT markdown,content FROM documents WHERE id=?').get(id),
  ).toMatchObject({ markdown: '', content: '' });
  store.close();
  const again = open();
  try {
    expect(again.document(id)).toMatchObject({ markdown: '下一步', tags: ['部署'], systemId });
    expect(again.db.prepare('PRAGMA user_version').get()?.user_version).toBe(18);
  } finally {
    again.close();
  }
});

test('本地路径和图片受知识空间约束，目录写入不覆盖其他文件，也不能穿过符号链接', () => {
  const { store, folder, root } = fixture();
  const library = store.knowledge;
  const { id: spaceId } = library.spaces.get();
  const outside = fs.mkdtempSync(path.join(root, 'outside-'));
  fs.symlinkSync(outside, path.join(folder, 'shortcut'), 'dir');
  for (const directory of [
    outside,
    '../outside',
    'C:\\Users',
    '/var',
    'shortcut',
    '.git',
    'a/../b',
  ]) {
    expect(() => store.mutate({ type: 'document.create', spaceId, directory })).toThrow();
  }
  library.folder(spaceId, '手册');
  const id = store.mutate({ type: 'document.create', spaceId, directory: '手册' }).createdId!;
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
    'base64',
  );
  const image = store.importImage(bytes, '说明.png', id);
  expect(image.src).toMatch(/^\.\/assets\/[a-f0-9]{64}\.png$/);
  const file = path.join(folder, '手册', image.src);
  expect(fs.readFileSync(file)).toEqual(bytes);
  expect(library.image(id, image.src).bytes).toEqual(bytes);
  expect(() => library.image(id, '../outside')).toThrow();
  expect(() => library.image(id, './未命名文档.md')).toThrow();
  const current = store.document(id);
  store.mutate({ ...current, type: 'document.edit', markdown: '![说明](' + image.src + ')' });
  library.move(id, '手册/说明.md');
  expect(store.document(id).relativePath).toBe('手册/说明.md');
  library.configure(spaceId, '外部文档', 'read-only', true);
  expect(() => library.folder(spaceId, '新目录')).toThrow(/只读/);
  expect(() => store.mutate({ type: 'document.create', spaceId })).toThrow(/只读/);
  expect(() =>
    store.mutate({ ...store.document(id), type: 'document.edit', markdown: '覆写' }),
  ).toThrow(/只读/);
  expect(() => library.move(id, '别名.md')).toThrow(/只读/);
  expect(() => store.importImage(bytes, '说明.png', id)).toThrow(/只读/);
  expect(fs.readdirSync(outside)).toEqual([]);
  library.detach(spaceId);
  expect(store.snapshot().knowledgeSpaces?.[0].bound).toBe(false);
  expect(fs.existsSync(file)).toBe(true);
  expect(store.document(id).fileError).toMatch(/绑定/);
});

test('导入和外部改名保留身份，重名文件不覆盖，重复哈希不猜测，卸载和失联保留元数据', async () => {
  const { store, folder, root } = fixture();
  const kb = store.knowledge,
    space = kb.spaces.get();
  kb.folder(space.id, '排障');
  const id = kb.importFile(space.id, '排障', '样例.txt', Buffer.from('重启事项'));
  const copy = kb.importFile(space.id, '排障', '样例.txt', Buffer.from('保留两个版本'));
  expect(store.document(copy).relativePath).toBe('排障/样例 (2).txt');
  store.mutate({ ...store.document(id), type: 'document.edit', tags: ['缓存'] });
  fs.renameSync(path.join(folder, '排障', '样例.txt'), path.join(folder, '2026.txt'));
  fs.mkdirSync(path.join(folder, '.git'));
  fs.writeFileSync(path.join(folder, '.git', 'log.txt'), 'private');
  fs.writeFileSync(path.join(folder, '~$Office.docx'), 'lock');
  fs.writeFileSync(path.join(folder, '成本.xlsx'), 'test');
  fs.symlinkSync(root, path.join(folder, 'outside'), 'dir');
  await kb.refresh();
  expect(store.document(id)).toMatchObject({
    title: '2026',
    tags: ['缓存'],
    relativePath: '2026.txt',
    markdown: '重启事项',
  });
  expect(store.snapshot().documents).toHaveLength(3);
  fs.renameSync(path.join(folder, '2026.txt'), path.join(folder, 'A.txt'));
  fs.copyFileSync(path.join(folder, 'A.txt'), path.join(folder, 'B.txt'));
  await kb.refresh();
  expect(store.document(id).missingAt).toBeTruthy();
  kb.relocate(id, 'A.txt');
  expect(store.document(id)).toMatchObject({
    missingAt: null,
    relativePath: 'A.txt',
    tags: ['缓存'],
  });
  fs.renameSync(folder, folder + '-ejected');
  await kb.refresh();
  expect(kb.spaces.get().ready).toBe(false);
  expect(store.snapshot().documents.filter((d) => d.missingAt)).toHaveLength(0);
});

test.each([14, 15, 16] as const)(
  'v%i 旧正文和引用保持可查，缺少图片迁出失败完全回滚，补齐后重试安全消歧',
  (version) => {
    const { store, root, open } = fixture();
    const systemId = store.mutate({ type: 'system.save', name: '运维' }).createdId!;
    const id = legacyDocument(store, '重名', '先导出的文件', { systemId });
    const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
    const image = store.importImage(bytes, '流程.png');
    const name = image.src.split('/').at(-1)!;
    const oldFile = path.join(store.directory, 'assets', name);
    fs.unlinkSync(oldFile);
    const second = legacyDocument(
      store,
      '重名',
      '---\ntest: true\n---\n![流程](' + image.src + ')',
      { systemId },
    );
    const recycled = legacyDocument(store, '旧笔记', '旧内容', { deleted: true });
    const service = store.mutate({
      type: 'service.save',
      name: '客户端',
      systemId,
      documentIds: [second],
    }).createdId!;
    closeAsLegacy(store, version);
    const db = open();
    try {
      expect(db.snapshot().knowledgeSpaces).toHaveLength(0);
      expect(db.document(id).markdown).toBe('先导出的文件');
      const target = fs.mkdtempSync(path.join(root, 'export-'));
      expect(() => db.knowledge.migrate(target, 'export')).toThrow(/图片/);
      expect(fs.readdirSync(target)).toEqual([]);
      expect(db.document(second).markdown).toContain(image.src);
      fs.writeFileSync(oldFile, bytes);
      fs.mkdirSync(path.join(target, '运维'));
      fs.writeFileSync(path.join(target, '运维', '重名.md'), '不能覆盖');
      db.knowledge.migrate(target, 'export');
      expect(fs.readFileSync(path.join(target, '运维', '重名.md'), 'utf8')).toBe('不能覆盖');
      expect(db.document(second)).toMatchObject({
        systemId,
        relativePath: '运维/重名 (3).md',
        markdown: '---\ntest: true\n---\n![流程](./assets/' + name + ')',
      });
      expect(db.document(recycled)).toMatchObject({
        relativePath: '_migrated_trash/通用/旧笔记.md',
        deletedAt: null,
      });
      expect(db.knowledge.image(second, './assets/' + name).bytes).toEqual(bytes);
      expect(db.snapshot().services.find((s) => s.id === service)?.documentIds).toEqual([second]);
      expect(db.document(id).markdown).toBe('先导出的文件');
    } finally {
      db.close();
    }
  },
);

test('目录监听刷新，用户编辑基线拒绝覆盖外部版本，系统废纸篓仅收无引用文档', async () => {
  const { store, folder } = fixture();
  const kb = store.knowledge;
  const id = store.mutate({
    type: 'document.create',
    initial: { title: '上线', markdown: 'v1', content: emptyContent() },
  }).createdId!;
  const before = store.document(id);
  const file = path.join(folder, '上线.md');
  let changed = 0;
  kb.monitor.start(() => {
    changed++;
  });
  fs.writeFileSync(file, 'v2');
  expect(() => store.mutate({ ...before, type: 'document.edit', markdown: '未保存' })).toThrow(
    /外部修改/,
  );
  await expect.poll(() => changed, { timeout: 5000 }).toBeGreaterThan(0);
  expect(store.document(id).markdown).toBe('v2');
  const systemId = store.mutate({ type: 'system.save', name: '运维' }).createdId!;
  const serviceId = store.mutate({
    type: 'service.save',
    systemId,
    name: '门户',
    documentIds: [id],
  }).createdId!;
  const files: string[] = [];
  const trash = async (name: string) => {
    files.push(name);
    fs.renameSync(name, path.join(folder, 'discarded'));
  };
  await expect(kb.trash(id, trash)).rejects.toThrow(/门户/);
  expect(files).toEqual([]);
  store.mutate({ type: 'service.save', id: serviceId, systemId, name: '门户', documentIds: [] });
  await expect(
    kb.trash(id, async () => {
      throw Error('无法移入系统废纸篓');
    }),
  ).rejects.toThrow(/废纸篓/);
  expect(store.document(id).markdown).toBe('v2');
  await kb.trash(id, trash);
  expect(files).toHaveLength(1);
  expect(store.snapshot().documents).toHaveLength(0);
  expect(fs.existsSync(file)).toBe(false);
});

test('多格式解析保留准确位置、表头数值、备注和扫描件，损坏文件不影响其他文件；缓存按指纹复用', async () => {
  const { store, folder } = fixture();
  await samples(folder);
  const kb = store.knowledge;
  await kb.refresh();
  await kb.parsePending();
  const find = (name: string) =>
    store.snapshot().documents.find((item) => item.relativePath === name)!;
  const cached = (name: string) => kb.parsed(find(name).id)!;
  expect(cached('备份.pdf').sections[1]).toMatchObject({
    locator: { type: 'page', anchor: '2' },
    text: expect.stringContaining('Rollback playbook'),
  });
  expect(cached('手册.docx').markdown).toContain('# 主备切换');
  expect(cached('手册.docx').markdown).toContain('队列积压');
  expect(cached('演示.pptx').sections[1]).toMatchObject({
    locator: { type: 'slide', anchor: '2' },
    notes: 'speaker-note-bravo',
  });
  expect(cached('配置.xlsx').sections[1]).toMatchObject({
    locator: { type: 'sheet', anchor: '资源池' },
    text: expect.stringMatching(/名称[\s\S]*镜像仓库.*3/),
  });
  expect(store.globalSearch('资源池').find((hit) => hit.kind === 'document')).toMatchObject({
    id: find('配置.xlsx').id,
    locator: { type: 'sheet', anchor: '资源池' },
  });
  const page = kb.sheet(find('配置.xlsx').id, '资源池', 0, 50, '镜像');
  expect(page.rows).toEqual([{ number: 2, cells: ['镜像仓库', '3'] }]);
  expect(page.merges).toBe(true);
  expect(cached('坏文档.docx').status).toBe('failed');
  expect(cached('老文档.doc').status).toBe('skipped');
  expect(find('扫描件.pdf').scanSuspected).toBe(true);
  expect(find('图片.png').scanSuspected).toBe(true);
  expect(find('交接.csv').sensitivityStatus).toBe('pending-review');
  expect(find('交接.csv').sensitivityFindings).toEqual(['第 1 行 · 敏感列头']);
  expect(JSON.stringify(store.snapshot())).not.toContain('fictional-test-marker');
  const before = cached('备份.pdf').parsedAt;
  await kb.parsePending();
  expect(cached('备份.pdf').parsedAt).toBe(before);
  expect(
    store.globalSearch('Rollback playbook').find((hit) => hit.kind === 'document'),
  ).toMatchObject({ id: find('备份.pdf').id, locator: { type: 'page', anchor: '2' } });
  expect(store.searchDocuments('请求时延')).toContain(find('笔记.md').id);
});

test('PDF 嵌套书签可单独检索并定位，多个词优先定位到同时命中的那一页', async () => {
  const { store, folder } = fixture();
  fs.writeFileSync(
    path.join(folder, '操作.pdf'),
    pdfFixture(['Version before', 'Version after'], true),
  );
  await store.knowledge.refresh();
  await store.knowledge.parsePending();
  const [doc] = store.snapshot().documents;
  const locator = { type: 'page', anchor: '2', label: '第 2 页 · Recovery checklist' };
  expect(store.knowledge.parsed(doc.id)!.sections[1].locator).toMatchObject(locator);
  expect(store.searchDocuments('checklist')).toContain(doc.id);
  expect(store.knowledge.cache.search('checklist').get(doc.id)?.locator?.highlight).toBeUndefined();
  expect(store.knowledge.cache.search('Version after').get(doc.id)?.locator?.highlight).toBe(
    'Version after',
  );
  for (const term of ['recovery checklist', 'ry', 'version after']) {
    expect(store.globalSearch(term).find((hit) => hit.kind === 'document')).toMatchObject({
      id: doc.id,
      locator,
      summary: '第 2 页 · Recovery checklist · Version after',
    });
  }
});

test('升级旧全文索引或索引缺失时，从本机解析缓存恢复书签，无需再解析 PDF', async () => {
  const { store, folder, open } = fixture();
  fs.writeFileSync(path.join(folder, '操作.pdf'), pdfFixture(undefined, true));
  await store.knowledge.refresh();
  await store.knowledge.parsePending();
  const [doc] = store.snapshot().documents;
  const before = store.knowledge.parsed(doc.id)!.parsedAt;
  const file = path.join(store.knowledge.storage, 'agent-local.sqlite');
  store.close();
  for (const legacy of [true, false]) {
    const db = new DatabaseSync(file);
    try {
      db.exec('DROP TABLE document_text_fts');
      if (legacy) {
        db.exec(
          "CREATE VIRTUAL TABLE document_text_fts USING fts5(documentId UNINDEXED,locator UNINDEXED,body,tokenize='trigram')",
        );
        db.prepare('INSERT INTO document_text_fts VALUES (?,?,?)').run(
          doc.id,
          '{}',
          'rollback playbook',
        );
      }
    } finally {
      db.close();
    }
    const again = open();
    try {
      expect(again.searchDocuments('checklist')).toEqual([doc.id]);
      expect(again.searchDocuments('playbook')).toEqual([doc.id]);
      expect(again.knowledge.parsed(doc.id)!.parsedAt).toBe(before);
      // A fallback scan can also find the title. Verify FTS5 itself was rebuilt.
      const index = new DatabaseSync(file, { readOnly: true });
      try {
        expect(
          index
            .prepare('SELECT documentId FROM document_text_fts WHERE document_text_fts MATCH ?')
            .all('checklist'),
        ).toEqual([{ documentId: doc.id }]);
      } finally {
        index.close();
      }
    } finally {
      again.close();
    }
  }
});

test('敏感放行绑定文件指纹；受控读取、预览与调用原生入口均拒绝过期或未绑定文件', async () => {
  const { store, folder } = fixture(),
    kb = store.knowledge;
  const { id: spaceId } = kb.spaces.get();
  const text =
    '## 交接\npassword = "fictitious-567"\n-----BEGIN PRIVATE KEY-----\nhttps://a:b@example.org';
  const id = kb.importFile(spaceId, '', '手册.md', Buffer.from(text));
  const doc = kb.importFile(spaceId, '', '排障.csv', Buffer.from('名称,地址\n数据库,db'));
  await kb.parsePending();
  const meta = store.document(id);
  expect(meta.sensitivityStatus).toBe('pending-review');
  expect(meta.sensitivityFindings).toHaveLength(3);
  expect(JSON.stringify(store.globalSearch('fictitious-567'))).not.toContain('fictitious-567');
  kb.approve(id, meta.contentHash!);
  expect(store.document(id).sensitivityStatus).toBe('approved');
  fs.writeFileSync(path.join(folder, '手册.md'), text + '\napi_key: fake');
  expect(() => kb.approve(id, meta.contentHash!)).toThrow();
  expect(() => kb.ledgerSource(id)).toThrow(/更改|变化|修改/);
  await kb.refresh();
  await kb.parsePending();
  expect(store.document(id).sensitivityStatus).toBe('pending-review');
  const calls: string[] = [];
  await kb.external(doc, 'open', async (f) => {
    calls.push(path.basename(f));
  });
  expect(calls).toEqual(['排障.csv']);
  expect(path.basename(kb.ledgerSource(doc).filename)).toBe('排障.csv');
  // Markdown can enter local import preflight. Recognition still requires a separate grant.
  expect(kb.ledgerSource(id).doc.sensitivityStatus).toBe('pending-review');
  const preview = kb.preview(doc, store.document(doc).contentHash!);
  const { text: readStream } = await import('node:stream/consumers');
  expect(await readStream(preview.stream)).toContain('数据库');
  const queued = kb.preview(doc, preview.contentHash);
  fs.writeFileSync(path.join(folder, '排障.csv'), '变更后的内容');
  await expect(readStream(queued.stream)).rejects.toThrow(/变化|修改/);
  expect(() => kb.preview(doc, '0'.repeat(64))).toThrow();
  kb.detach(spaceId);
  expect(() => kb.preview(doc, preview.contentHash)).toThrow();
  await expect(kb.external(doc, 'reveal', async () => {})).rejects.toThrow();
});

test('Office 安全预检拒绝伪路径和实体，未通过预检时不得交给预览器，后续任务继续解析', async () => {
  const { store, folder } = fixture();
  const { fixtureZip } = await import('./tool-package-fixture');
  const xml = '<w:document><w:body><w:p><w:r><w:t>安全检查</w:t></w:r></w:p></w:body></w:document>';
  const bad = await fixtureZip([
    ['word/document.xml', '<!DOCTYPE harmless [<!ENTITY sample "mock">]>' + xml],
  ]);
  const unsafe = await fixtureZip([
    ['word/document.xml', xml],
    ['xx/hidden.xml', '<root/>'],
  ]);
  const pathFixture = Buffer.from(
    unsafe.toString('latin1').replaceAll('xx/hidden.xml', '../hidden.xml'),
    'latin1',
  );
  fs.writeFileSync(path.join(folder, '实体.docx'), bad);
  fs.writeFileSync(path.join(folder, '越界.docx'), pathFixture);
  fs.writeFileSync(path.join(folder, '继续.txt'), '解析后续文件');
  await store.knowledge.refresh();
  await store.knowledge.parsePending();
  for (const item of store.snapshot().documents.filter((d) => d.extension === 'docx')) {
    expect(store.knowledge.parsed(item.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('Office'),
    });
    expect(() => store.knowledge.preview(item.id, item.contentHash!)).toThrow('校验');
  }
  expect(store.searchDocuments('解析后续文件')).toHaveLength(1);
});

test('同内容改扩展名重跑敏感预检，工作表按 A1 坐标分段并保留首行，敏感元数据进入备份修订号', async () => {
  const { store, folder } = fixture(),
    kb = store.knowledge;
  const file = path.join(folder, '列表.txt');
  fs.writeFileSync(
    file,
    ['工单,说明,密码', ...Array.from({ length: 77 }, (_, i) => [i, '补丁', 'demo'].join(','))].join(
      '\n',
    ),
  );
  await kb.refresh();
  const revision = store.get('revision', 0);
  await kb.parsePending();
  const doc = store.snapshot().documents[0];
  expect(doc.sensitivityStatus).toBe('pending-review');
  expect(store.get('revision', 0)).toBeGreaterThan(revision);
  kb.approve(doc.id, doc.contentHash!);
  fs.renameSync(file, path.join(folder, '列表.csv'));
  await kb.refresh();
  expect(kb.parsed(doc.id)).toBeNull();
  await kb.parsePending();
  expect(store.document(doc.id).sensitivityStatus).toBe('pending-review');
  expect(store.document(doc.id).sensitivityFindings).toEqual(['第 1 行 · 敏感列头']);
  expect(kb.parsed(doc.id)?.sections[1]).toMatchObject({
    locator: { label: 'CSV!A51:C78', anchor: 'CSV' },
    text: expect.stringContaining('工单 | 说明 | 密码'),
  });
});

test('未命名笔记首次填标题自动消歧，跨目录移动保留相对图片，冲突不覆盖、失败不遗留文件', async () => {
  const { store, folder } = fixture(),
    kb = store.knowledge;
  fs.writeFileSync(path.join(folder, '部署.md'), '已有同名文件');
  const id = store.mutate({ type: 'document.create' }).createdId!;
  const bytes = Buffer.from('original');
  const link = kb.importImage(id, 'panels.png', bytes);
  kb.importImage(id, 'diagram.png', Buffer.from('second'));
  const body =
    '![截图](' + link + ')\n![图](./assets/diagram.png)\n`![代码示例](./assets/none.png)`';
  store.mutate({ ...store.document(id), type: 'document.edit', title: '部署', markdown: body });
  expect(store.document(id).relativePath).toBe('部署 (2).md');
  expect(fs.readFileSync(path.join(folder, '部署.md'), 'utf8')).toBe('已有同名文件');
  fs.mkdirSync(path.join(folder, '归档', 'assets'), { recursive: true });
  const existing = path.join(folder, '归档', 'assets', 'diagram.png');
  fs.writeFileSync(existing, '用户文件');
  expect(() => kb.move(id, '归档/步骤.md')).toThrow(/图片/);
  expect(fs.readFileSync(existing, 'utf8')).toBe('用户文件');
  expect(fs.existsSync(path.join(folder, '归档', link))).toBe(false);
  expect(store.document(id).relativePath).toBe('部署 (2).md');
  fs.unlinkSync(existing);
  kb.move(id, '归档/步骤.md');
  expect(kb.image(id, link).bytes).toEqual(bytes);
  expect(fs.readFileSync(path.join(folder, link))).toEqual(bytes);
  expect(store.document(id)).toMatchObject({
    title: '步骤',
    markdown: body,
    relativePath: '归档/步骤.md',
  });
  const before = store.document(id);
  fs.writeFileSync(path.join(folder, '归档', '步骤.md'), '外部版本');
  await kb.refresh();
  const calls: string[] = [];
  await expect(
    kb.trash(
      id,
      async (f) => {
        calls.push(f);
      },
      {
        relativePath: before.relativePath!,
        contentHash: before.contentHash!,
        fileMtime: before.fileMtime!,
      },
    ),
  ).rejects.toThrow(/变化|外部修改/);
  expect(calls).toEqual([]);
  expect(store.document(id).markdown).toBe('外部版本');
});
test('根目录不可用和恢复时通知页面，临时断开不产生失联记录', async () => {
  const { store, folder } = fixture(),
    kb = store.knowledge;
  const id = kb.importFile(kb.spaces.get().id, '', '说明.txt', Buffer.from('内容'));
  kb.monitor.start(() => {});
  await kb.refresh();
  fs.renameSync(folder, folder + '-offline');
  expect(await kb.refresh()).toBe(true);
  expect(kb.spaces.get().ready).toBe(false);
  fs.renameSync(folder + '-offline', folder);
  expect(await kb.refresh()).toBe(true);
  expect(store.document(id)).toMatchObject({ missingAt: null, markdown: '内容' });
});

test('外部改名即使内容和时间未变，旧编辑基线也不能直接写入新路径', async () => {
  const { store, folder } = fixture(),
    kb = store.knowledge;
  const id = kb.importFile(kb.spaces.get().id, '', '交付.txt', Buffer.from('清单'));
  const original = store.document(id);
  fs.renameSync(path.join(folder, '交付.txt'), path.join(folder, '已归档.txt'));
  await kb.refresh();
  const moved = store.document(id);
  expect(moved).toMatchObject({
    relativePath: '已归档.txt',
    fileMtime: original.fileMtime,
    contentHash: original.contentHash,
  });
  expect(() => store.mutate({ ...original, type: 'document.edit', markdown: '旧窗口' })).toThrow(
    /外部修改/,
  );
  expect(fs.readFileSync(path.join(folder, '已归档.txt'), 'utf8')).toBe('清单');
  store.mutate({ ...moved, type: 'document.edit', markdown: '已确认' });
  expect(store.document(id).markdown).toBe('已确认');
});

test('工作表超限拒绝预览与分页，后续普通表格仍可解析', async () => {
  const { store, folder } = fixture(),
    kb = store.knowledge;
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  book.addWorksheet('横表').getCell(1, 513).value = '超出范围';
  await book.xlsx.writeFile(path.join(folder, '超宽.xlsx'));
  fs.writeFileSync(path.join(folder, '正常.csv'), '主机,端口\n示例,443');
  await kb.refresh();
  await kb.parsePending();
  const id = (file: string) => store.snapshot().documents.find((d) => d.relativePath === file)!.id;
  const wide = id('超宽.xlsx');
  expect(kb.parsed(wide)).toMatchObject({
    status: 'failed',
    error: expect.stringContaining('512 列'),
  });
  expect(() => kb.sheet(wide, '横表', 0, 10, '')).toThrow();
  expect(kb.sheet(id('正常.csv'), '', 0, 10, '示例').rows[0].cells).toEqual(['示例', '443']);
});

test('GB18030 文本可查可写，保留既有编码、CRLF 和 UTF-8 BOM', async () => {
  const { store } = fixture(),
    kb = store.knowledge,
    spaceId = kb.spaces.get().id;
  const data = Buffer.from('d6d0cec40d0ab2e2cad4', 'hex');
  const id = kb.importFile(spaceId, '', '中文.txt', data);
  const doc = store.document(id);
  expect(doc.markdown).toBe('中文\r\n测试');
  await kb.parsePending();
  expect(store.globalSearch('测试').some((hit) => hit.id === id)).toBe(true);
  store.mutate({ ...doc, type: 'document.edit', markdown: '测试\n中文' });
  expect(fs.readFileSync(kb.file(id).filename)).toEqual(Buffer.from('b2e2cad40d0ad6d0cec4', 'hex'));
  const other = kb.importFile(spaceId, '', '编码.txt', Buffer.from('\ufeff内容\r\n下一行'));
  store.mutate({ ...store.document(other), type: 'document.edit', markdown: '结果\n新内容' });
  expect(fs.readFileSync(kb.file(other).filename, 'utf8')).toBe('\ufeff结果\r\n新内容');
});

test('迁出只改真实图片目标，保留代码示例、Frontmatter、行尾和同一附件的引用式写法', () => {
  const { store, folder, root, open } = fixture();
  const original = store.importImage(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
      'base64',
    ),
    '记录.png',
  );
  const link = '![记录](' + original.src + ' "原图")';
  const example = 'workbench-asset://image/' + '0'.repeat(64) + '.png';
  const lines = [
    '---',
    'title: 含链接示例',
    '---',
    '',
    '```md',
    link,
    '![示例](' + example + ')',
    '```',
    '',
    link,
    '',
    '`' + original.src + '`',
    '',
    '![引用][原图]',
    '',
    '[原图]: <' + original.src + '>',
    '',
  ];
  const id = legacyDocument(store, '文档格式', lines.join('\r\n'));
  closeAsLegacy(store, 16);
  const db = open();
  try {
    const dir = path.join(root, '历史目录');
    fs.mkdirSync(dir);
    db.knowledge.migrate(dir, 'export');
    const relative = './assets/' + path.basename(original.src);
    lines[9] = link.replace(original.src, relative);
    lines[15] = '[原图]: <' + relative + '>';
    expect(db.document(id).markdown).toBe(lines.join('\r\n'));
    expect(fs.readdirSync(path.join(dir, '通用', 'assets'))).toEqual([path.basename(original.src)]);
    expect(fs.readdirSync(folder)).toEqual([]);
  } finally {
    db.close();
  }
});

test('工作表按来源行号预警，隐藏表和未显示的公式也做本地预检，提示不含原文', async () => {
  const { store, folder } = fixture();
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  book.addWorksheet('限本地查看').getCell('C10').value = {
    formula: '"token=mock-kb-value"',
    result: '***',
  };
  book.addWorksheet('附录', { state: 'hidden' }).getCell('A3').value = '密码';
  book.addWorksheet('清单').getCell('A60').value = '密码';
  await book.xlsx.writeFile(path.join(folder, '清单.xlsx'));
  await store.knowledge.refresh();
  await store.knowledge.parsePending();
  const [doc] = store.snapshot().documents;
  expect(doc.sensitivityStatus).toBe('pending-review');
  expect(doc.sensitivityFindings).toEqual([
    '工作表 1 · 第 10 行 · 疑似凭据',
    '工作表 2（隐藏） · 第 3 行 · 敏感列头',
    '工作表 3 · 第 60 行 · 敏感列头',
  ]);
  expect(JSON.stringify(doc)).not.toMatch(/mock-kb-value|限本地查看/);
  expect(store.knowledge.parsed(doc.id)?.markdown).not.toMatch(/mock-kb-value|附录/);
});

test('启动时核对同步盘保留大小和修改时间的改稿，撤销旧审核并更新正文索引', async () => {
  const { store, folder, open } = fixture();
  const file = path.join(folder, '交接.txt');
  const sync = (body: string) => {
    fs.writeFileSync(file, body);
    fs.utimesSync(file, 1700000000, 1700000000);
  };
  sync('password: mock-OLD');
  await store.knowledge.refresh();
  await store.knowledge.parsePending();
  const [before] = store.snapshot().documents;
  store.knowledge.approve(before.id, before.contentHash!);
  store.close();
  sync('password: mock-NEW');
  const again = open();
  try {
    // No native event was observed while the app was closed.
    await again.knowledge.monitor.refresh(undefined, new Set());
    await again.knowledge.parsePending();
    const [after] = again.snapshot().documents;
    expect(after).toMatchObject({
      id: before.id,
      fileMtime: before.fileMtime,
      fileSize: before.fileSize,
      sensitivityStatus: 'pending-review',
    });
    expect(after.contentHash).not.toBe(before.contentHash);
    expect(again.searchDocuments('mock-OLD')).toHaveLength(0);
    expect(again.searchDocuments('mock-NEW')).toEqual([before.id]);

    // A cloud client can also replace the inode while native notifications are unavailable.
    const swap = file + '.sync';
    fs.writeFileSync(swap, 'password: mock-TWO');
    fs.utimesSync(swap, 1700000000, 1700000000);
    fs.renameSync(swap, file);
    await again.knowledge.monitor.refresh(undefined, new Set());
    await again.knowledge.parsePending();
    expect(again.searchDocuments('mock-NEW')).toHaveLength(0);
    expect(again.searchDocuments('mock-TWO')).toEqual([before.id]);
  } finally {
    again.close();
  }
});

test('迁出中途磁盘写满会回滚新目录，保持原图、旧正文及目标既有内容，清理空间后可以重试', () => {
  const { store, root, open } = fixture();
  const image = store.importImage(Buffer.from('89504e470d0a1a0a', 'hex'), '示例.png');
  const source = '![现场](' + image.src + ')';
  const id = legacyDocument(store, '说明', source);
  const original = path.join(store.directory, 'assets', path.basename(image.src));
  closeAsLegacy(store);
  const db = open();
  const dir = fs.mkdtempSync(path.join(root, '既有目录-'));
  const keep = path.join(dir, '我自己的文件.md');
  fs.writeFileSync(keep, '保留原内容');
  let attempts = 0;
  const flush = fs.fsyncSync;
  const noSpace = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
    if (++attempts === 2) throw Object.assign(Error('ENOSPC: ' + dir), { code: 'ENOSPC' });
    flush(fd);
  });
  try {
    expect(() => db.knowledge.migrate(dir, 'export')).toThrow(/磁盘空间不足/);
    expect(attempts).toBe(2);
    expect(db.document(id)).toMatchObject({ markdown: source, spaceId: null });
    expect(db.snapshot().knowledgeSpaces).toHaveLength(0);
    expect(fs.readdirSync(dir)).toEqual(['我自己的文件.md']);
    expect(fs.readFileSync(keep, 'utf8')).toBe('保留原内容');
    expect(fs.readFileSync(original).toString('hex')).toBe('89504e470d0a1a0a');
    noSpace.mockRestore();
    db.knowledge.migrate(dir, 'export');
    expect(db.document(id).markdown).toContain('./assets/');
  } finally {
    noSpace.mockRestore();
    db.close();
  }
});

test('SQLite 已自动回滚时保留拒绝原因并撤回本次迁出写入', () => {
  const { store, root, open } = fixture();
  const id = legacyDocument(store, '自动回滚', '原内容');
  closeAsLegacy(store);
  const db = open();
  const dir = fs.mkdtempSync(path.join(root, '数据库异常-'));
  try {
    db.db.exec(
      "CREATE TEMP TRIGGER cancel BEFORE UPDATE OF spaceId ON documents BEGIN SELECT RAISE(ROLLBACK, '资料写入已取消'); END",
    );
    expect(() => db.knowledge.migrate(dir, 'export')).toThrow(/资料写入已取消/);
    expect(db.document(id)).toMatchObject({ markdown: '原内容', spaceId: null });
    expect(fs.readdirSync(dir)).toEqual([]);
    db.db.exec('DROP TRIGGER cancel');
    db.knowledge.migrate(dir, 'export');
    expect(db.document(id).markdown).toBe('原内容');
  } finally {
    db.close();
  }
});

test('ParseWorker.close 与 KnowledgeLibrary.stopBackground 在解析运行中可中止并等待工作线程退出', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-worker-stop-'));
  const slowWorker = path.join(root, 'slow-worker.cjs');
  fs.writeFileSync(
    slowWorker,
    `const { parentPort } = require('node:worker_threads');
parentPort.on('message', () => { setTimeout(() => {}, 60000); });`,
  );
  const store = new Store(path.join(root, 'data'), {
    defaultSpace: path.join(root, 'notes'),
    workerFile: slowWorker,
  });
  try {
    const worker = new ParseWorker(slowWorker);
    const pending = worker.run({ filename: slowWorker, extension: 'md', contentHash: 'abc' });
    await worker.close();
    expect((await pending).status).toBe('failed');

    store.mutate({
      type: 'document.create',
      initial: { title: '关闭测试', markdown: '测试内容', content: emptyContent() },
    });
    const run = store.knowledge.parsePending();
    await store.knowledge.stopBackground();
    await run;
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
