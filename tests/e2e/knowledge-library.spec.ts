import { test, expect } from '@playwright/test';
import { electron } from './launch';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';

import { Store } from '../../electron/store';
import { selectChoice } from './antd-controls';
import { samples, pdfFixture } from '../fixtures/knowledge-samples';
import { legacyDocument, closeAsLegacy } from '../fixtures/legacy-documents';

async function launch(seed?: (directory: string) => Promise<void>, fromArchive = false) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cwb-library-')));
  if (seed) await seed(directory);
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  let entry = '.';
  if (fromArchive) {
    // Same isolated Linux launcher and keyring, with real ASAR resolution for workers,
    // dynamic ESM imports, custom protocols, and bundled renderer assets.
    const { createPackage } = await import('@electron/asar');
    const stage = path.join(directory, '打包 样例');
    await fs.mkdir(path.join(stage, 'scripts', 'e2e'), { recursive: true });
    for (const item of ['dist', 'dist-electron', 'package.json', 'scripts/e2e/virtual-main.cjs']) {
      await fs.cp(item, path.join(stage, item), { recursive: true });
    }
    entry = path.join(directory, '应用 资源', 'app.asar');
    await fs.mkdir(path.dirname(entry));
    await createPackage(stage, entry);
    await fs.rm(stage, { recursive: true, force: true });
  }
  const app = await electron.launch({ args: [entry], env });
  const page = await app.firstWindow();
  const folder = path.join(directory, 'data', 'Knowledge');
  return {
    directory,
    app,
    page,
    folder,
    close: async () => {
      await app.close();
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}
test('知识库内原位建笔记、外部保存热重载、冲突对比与另存副本', async ({}, info) => {
  const { page, folder, close } = await launch();
  try {
    await page.getByRole('menuitem', { name: '知识库' }).click();
    await page.getByRole('button', { name: '新建笔记', exact: true }).click();
    await page.getByLabel('文档标题').fill('排障复盘');
    await page.getByRole('button', { name: 'Markdown 源码' }).click();
    const source = page.getByLabel('Markdown 源码内容');
    await source.fill('第一版');
    const file = async () =>
      path.join(
        folder,
        (await fs.readdir(folder)).find((name) => name.endsWith('.md'))!,
      );
    await expect.poll(async () => fs.readFile(await file(), 'utf8')).toBe('第一版');
    expect(path.basename(await file())).toBe('排障复盘.md');
    await fs.writeFile(await file(), '外部编辑');
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('外部编辑');
    await page.getByRole('button', { name: 'Markdown 源码' }).click();
    await source.fill('本地编辑');
    await fs.writeFile(await file(), '另外保存的版本');
    const conflict = page.getByRole('dialog', { name: '文件在外部被修改' });
    await expect(conflict).toBeVisible();
    await expect(conflict).toContainText('本地编辑');
    await expect(conflict).toContainText('另外保存的版本');
    await conflict.getByRole('button', { name: '另存为副本' }).click();
    await expect(conflict).toBeHidden();
    const bodies = await Promise.all(
      (await fs.readdir(folder))
        .filter((n) => n.endsWith('.md'))
        .map((name) => fs.readFile(path.join(folder, name), 'utf8')),
    );
    expect(bodies.sort()).toEqual(['另外保存的版本', '本地编辑'].sort());
    await page.screenshot({ animations: 'disabled', path: info.outputPath('knowledge-notes.png') });
  } finally {
    await close();
  }
});

test('离线定位与只读预览保留 PDF 文本、Word 表格、演示讲稿、工作表与敏感预警', async ({}, info) => {
  const { app, page, folder, close } = await launch();
  const network: string[] = [];
  page.on('request', (req) => {
    if (/^https?:/.test(req.url())) network.push(req.url());
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  try {
    await samples(folder);
    await fs.writeFile(path.join(folder, '备份.pdf'), pdfFixture(undefined, true));
    await page.getByRole('menuitem', { name: '知识库' }).click();
    await page.getByRole('button', { name: '刷新目录' }).click();
    const search = page.getByLabel('搜索文档');
    const result = (title: string) =>
      page.getByRole('button', { name: '文档 ' + title, exact: true });
    await search.fill('checklist');
    await expect(result('备份')).toContainText('第 2 页 · Recovery checklist', { timeout: 10000 });
    await result('备份').click();
    await expect(page.getByLabel('当前页码')).toHaveValue('2');
    await expect(page.locator('.kb-pdf .textLayer')).toContainText('Rollback playbook');
    await expect(page.getByLabel('在本页查找')).toHaveValue('');
    await selectChoice(page.getByLabel('章节目录'), { label: 'Operations' });
    await expect(page.locator('.kb-pdf .textLayer')).toContainText('Gateway introduction');
    await selectChoice(page.getByLabel('章节目录'), { label: 'Recovery checklist' });
    await expect(page.getByLabel('当前页码')).toHaveValue('2');
    await page.getByLabel('上一页').click();
    await search.fill('Rollback playbook');
    await expect(result('备份')).toContainText('第 2 页', { timeout: 10000 });
    await result('备份').click();
    await expect(page.locator('.kb-pdf .textLayer')).toContainText('Rollback playbook');
    await expect(page.getByLabel('当前页码')).toHaveValue('2');
    const highlights = () =>
      page.evaluate(() =>
        Array.from(CSS.highlights.get('pdf-search') ?? [], (range) => String(range)),
      );
    await expect.poll(highlights).toEqual(['Rollback', 'playbook']);
    await page.getByLabel('上一页').click();
    await expect(page.locator('.kb-pdf .textLayer')).toContainText('Gateway introduction');
    await page.getByLabel('在本页查找').fill('introduction');
    await expect.poll(highlights).toEqual(['introduction']);
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByLabel('搜索工作台内容').fill('playbook');
    await page.getByRole('button', { name: '打开文档 备份', exact: true }).click();
    await expect(page.getByLabel('当前页码')).toHaveValue('2');
    await expect.poll(highlights).toEqual(['playbook']);
    await page.screenshot({ animations: 'disabled', path: info.outputPath('pdf-search.png') });
    await search.clear();
    await fs.writeFile(path.join(folder, '备份.pdf'), pdfFixture(['New version']));
    await expect(page.locator('.kb-pdf .textLayer')).toContainText('New version');
    await result('手册').click();
    const office = page.frameLocator('iframe[title="Office 只读预览"]');
    await expect(office.locator('table')).toContainText('队列积压');
    await expect
      .poll(() => office.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(1);
    await expect(office.getByText('主备切换', { exact: true })).toBeInViewport();
    const recovery = office.getByText('核对消息是否正常消费。');
    await expect(recovery).toBeAttached();
    await expect(recovery).not.toBeInViewport();
    await page.screenshot({ animations: 'disabled', path: info.outputPath('word.png') });
    await selectChoice(page.getByLabel('章节目录'), { label: '恢复检查' });
    await expect(recovery).toBeInViewport();
    expect(await office.locator('body').evaluate(() => typeof window.desktop)).toBe('undefined');
    await expect(page.getByRole('button', { name: '提取台账', exact: true })).toBeVisible();
    await search.fill('speaker-note-bravo');
    await result('演示').click();
    await expect(page.getByLabel('幻灯片讲稿')).toContainText('speaker-note-bravo');
    await expect(office.locator('#document')).toContainText(/Verify backup and rollback/i);
    await page.screenshot({ animations: 'disabled', path: info.outputPath('slides.png') });
    await office.getByRole('button', { name: '第 1 张' }).click();
    await expect(page.getByLabel('当前页码')).toHaveValue('1');
    await expect(page.getByLabel('幻灯片讲稿')).toContainText('speaker-note-alpha');
    await page.getByLabel('下一页').click();
    await expect(office.getByRole('button', { name: '第 2 张' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    await expect(page.getByLabel('幻灯片讲稿')).toContainText('speaker-note-bravo');
    await search.fill('镜像仓库');
    await result('配置').click();
    await expect(page.getByRole('button', { name: '复制 B2' })).toHaveText('3');
    await expect(page.getByText(/存在合并单元格/)).toBeVisible();
    if (process.env.CWB_E2E_MODE === 'isolated') {
      await page.getByRole('button', { name: '复制 A2', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('镜像仓库');
    }
    await page.getByLabel('表内搜索').fill('备用节点');
    await expect(page.getByRole('button', { name: '复制 A3' })).toHaveText('备用节点');
    await expect(page.getByRole('button', { name: '复制 B2' })).toHaveCount(0);
    await page.screenshot({ animations: 'disabled', path: info.outputPath('sheet.png') });
    await search.clear();
    await result('交接').click();
    const warning = page.getByRole('alert').filter({ hasText: '疑似凭据' });
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('第 1 行 · 敏感列头');
    await warning.getByRole('button', { name: '禁止 Agent 读取与索引', exact: true }).click();
    await expect(warning.getByRole('button', { name: /已禁止 Agent/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('sensitive-review.png'),
    });
    await warning.getByRole('button', { name: '确认无敏并放行' }).click();
    await expect(warning).toHaveCount(0);
    // Pre-scan approval never overrides the independent document exclusion.
    await expect(page.getByRole('button', { name: /已禁止 Agent 读取与索引/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await result('扫描件').click();
    await expect(page.getByLabel('文档详情')).toContainText('疑似扫描件');
    await result('老文档').click();
    await expect(page.getByLabel('文档详情')).toContainText('另存为');
    await result('坏文档').click();
    await expect(page.getByLabel('文档详情')).toContainText('无法预览');
    await result('图片').click();
    await expect(page.getByLabel('文档详情')).toContainText('1 × 1');
    await page.getByRole('button', { name: '放大', exact: true }).click();
    await expect(page.locator('.kb-image img')).toHaveCSS('width', '1.25px');
    await page.getByRole('button', { name: '125%' }).click();
    await expect(page.locator('.kb-preview-bar')).toContainText('适应窗口');
    await page.getByRole('button', { name: '专注查看', exact: true }).click();
    await expect(page.locator('.kb-tree')).toBeHidden();
    await page.getByRole('button', { name: '退出专注', exact: true }).click();
    await expect(page.locator('.kb-tree')).toBeVisible();
    expect(network).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await close();
  }
});

test('增强解析设置、回环文件上传、视觉模型逐页解析和同目录另存', async ({}, info) => {
  test.setTimeout(70000);
  const { page, folder, close } = await launch(),
    requests: Array<[string, Buffer]> = [];
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (chunk) => parts.push(chunk));
    req.on('end', () => {
      requests.push([req.url!, Buffer.concat(parts)]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          req.url === '/v1/chat/completions'
            ? { choices: [{ message: { content: '本机视觉转换' } }] }
            : { document: { md_content: '增强后的可检索文字' } },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  try {
    await samples(folder);
    const settings = async () => {
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await page.getByRole('tab', { name: '工作台 Agent' }).click();
    };
    await settings();
    const grant = page.getByRole('checkbox', { name: '允许工作台 Agent 访问整个空间' });
    await expect(grant).not.toBeChecked();
    await grant.click();
    await expect(grant).toBeChecked();
    await page.getByLabel('启用增强解析').click();
    await page.getByLabel('增强解析服务地址').fill('https://example.invalid');
    const save = page.getByRole('button', { name: '保存增强解析设置' });
    await expect(save).toBeDisabled();
    await page.getByLabel('增强解析服务地址').fill(endpoint);
    await page.getByRole('button', { name: '测试增强解析连接' }).click();
    await expect(page.getByText(/健康检查通过/)).toBeVisible();
    await save.click();
    await expect(page.getByText('增强解析设置已保存。')).toBeVisible();
    const kb = page.getByRole('menuitem', { name: '知识库' });
    await kb.click();
    await page.getByRole('button', { name: '刷新目录' }).click();
    await page.getByRole('button', { name: '文档 图片', exact: true }).click();
    const enhance = page.getByRole('button', { name: '增强解析', exact: true });
    await enhance.click();
    await expect(page.getByText(/已完成增强解析/)).toBeVisible({ timeout: 8000 });
    expect(
      requests.find((r) => r[0] === '/v1/convert/file')?.[1].includes(Buffer.from('document.png')),
    ).toBe(true);
    await page.getByRole('button', { name: '另存为同目录 Markdown 笔记' }).click();
    await expect(page.getByLabel('文档标题')).toHaveValue('图片.解析稿');
    expect(await fs.readFile(path.join(folder, '图片.解析稿.md'), 'utf8')).toBe(
      '增强后的可检索文字',
    );
    await settings();
    await page.getByRole('button', { name: '添加模型服务' }).click();
    await page.getByLabel('模型服务名称').fill('本机视觉');
    await page.getByLabel('模型服务接口地址').fill(endpoint + '/v1');
    await page.getByLabel('可用模型列表').fill('mock-vision');
    await page.getByLabel('默认模型名').fill('mock-vision');
    await page.getByRole('button', { name: '保存服务' }).click();
    await selectChoice(page.getByRole('combobox', { name: '解析服务', exact: true }), {
      label: '视觉大模型（VLM）',
    });
    await selectChoice(page.getByRole('combobox', { name: '增强解析的模型服务' }), {
      label: '本机视觉',
    });
    await save.click();
    await expect(page.getByText('增强解析设置已保存。')).toBeVisible();
    await page.screenshot({ animations: 'disabled', path: info.outputPath('parser-settings.png') });
    await kb.click();
    await page.getByRole('button', { name: '文档 扫描件', exact: true }).click();
    await expect(page.locator('.kb-pdf canvas')).toBeVisible();
    const rasterRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().startsWith('workbench-asset://preview/')) rasterRequests.push(req.url());
    });
    await enhance.click();
    await expect(page.getByText(/已完成增强解析/)).toBeVisible({ timeout: 15000 });
    const pages = requests.filter(([url]) => url.endsWith('/chat/completions'));
    expect(pages).toHaveLength(2);
    expect(rasterRequests).toHaveLength(1);
    expect(pages.every(([, body]) => body.includes('data:image/png;base64,iVBOR'))).toBe(true);
  } finally {
    server.closeAllConnections();
    server.close();
    await close();
  }
});

test('历史 SQLite 文档和图片经向导迁出，原台账引用和稳定标识保留', async ({}, info) => {
  let id = '',
    name = '';
  const { app, page, directory, close } = await launch(async (dir) => {
    const store = new Store(path.join(dir, 'data'));
    const systemId = store.mutate({ type: 'system.save', name: '运维平台' }).createdId!;
    const image = store.importImage(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
        'base64',
      ),
      '现场.png',
    );
    name = image.src.split('/').at(-1)!;
    id = legacyDocument(store, '变更记录', '## 旧方案\n\n![现场](' + image.src + ')', { systemId });
    legacyDocument(store, '旧草稿', '已删除的笔记', { deleted: true });
    store.mutate({ type: 'service.save', name: '内部服务', systemId, documentIds: [id] });
    closeAsLegacy(store);
  });
  try {
    const destination = path.join(directory, '我的工作区');
    await fs.mkdir(destination);
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [folder],
      })) as typeof dialog.showOpenDialog;
    }, destination);
    await page.getByRole('menuitem', { name: '知识库' }).click();
    const migration = page.getByRole('dialog', { name: '迁出历史文档' });
    await expect(migration).toContainText('旧回收站');
    await migration.getByRole('checkbox', { name: '放弃旧回收站文档' }).click();
    await expect(migration.getByRole('button', { name: '选择目录并迁出' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(migration).toBeHidden();
    await page
      .locator('.knowledge-page')
      .getByRole('button', { name: /迁出历史文档/ })
      .click();
    await expect(migration.getByRole('button', { name: '选择目录并迁出' })).toBeEnabled();
    // Ant's zoom can start between a layout read and the screenshot. Check
    // the captured PNG itself against the dialog's untransformed size.
    await expect(migration).toBeVisible();
    await expect
      .poll(async () => {
        const bounds = await migration.evaluate((el) => [el.clientWidth, el.clientHeight]);
        const png = await migration.screenshot({ path: info.outputPath('migration.png') });
        return (
          bounds[0] > 0 &&
          bounds[1] > 0 &&
          png.readUInt32BE(16) >= bounds[0] &&
          png.readUInt32BE(20) >= bounds[1]
        );
      })
      .toBe(true);
    await migration.getByRole('button', { name: '选择目录并迁出' }).click();
    await expect(migration).toBeHidden();
    const snap = await page.evaluate(() => window.desktop.snapshot());
    expect(snap.services[0].documentIds).toEqual([id]);
    expect(snap.documents.find((d) => d.id === id)?.relativePath).toBe('运维平台/变更记录.md');
    expect(await fs.readFile(path.join(destination, '运维平台', '变更记录.md'), 'utf8')).toBe(
      '## 旧方案\n\n![现场](./assets/' + name + ')',
    );
    expect(
      await fs.readFile(path.join(destination, '_migrated_trash', '通用', '旧草稿.md'), 'utf8'),
    ).toBe('已删除的笔记');
    await page.getByRole('button', { name: '文档 变更记录', exact: true }).click();
    await expect
      .poll(() =>
        page
          .locator('.knowledge-page img[alt="现场"]')
          .evaluateAll((images) => images.map((img) => (img as HTMLImageElement).naturalWidth)),
      )
      .toEqual([1]);
  } finally {
    await close();
  }
});

test('目录监听跟踪改名移动、手动定位、台账删除保护与系统废纸篓', async ({}, info) => {
  const { page, folder, close } = await launch();
  try {
    await page.getByRole('menuitem', { name: '知识库' }).click();
    await fs.writeFile(path.join(folder, '巡检.md'), '现场原稿');
    const button = (title: string) =>
      page.getByRole('button', { name: '文档 ' + title, exact: true });
    await expect(button('巡检')).toBeVisible();
    const ref = await page.evaluate(async () => {
      const api = window.desktop;
      const doc = (await api.snapshot()).documents.find((d) => d.relativePath === '巡检.md')!;
      const systemId = (await api.mutate({ type: 'system.save', name: '云平台' })).createdId!;
      const serviceId = (
        await api.mutate({
          type: 'service.save',
          systemId,
          name: '受保护的引用',
          documentIds: [doc.id],
        })
      ).createdId!;
      return { id: doc.id, systemId, serviceId };
    });
    const dir = path.join(folder, '汇总');
    await fs.mkdir(dir);
    await fs.rename(path.join(folder, '巡检.md'), path.join(dir, '巡检报告.md'));
    await button('巡检报告').click();
    const record = () => page.evaluate((id) => window.desktop.document(id), ref.id);
    expect((await record()).relativePath).toBe('汇总/巡检报告.md');
    await fs.unlink(path.join(dir, '巡检报告.md'));
    await expect(page.getByRole('heading', { name: '文件已失联' })).toBeVisible();
    await fs.writeFile(path.join(dir, '补录.md'), '补录后正文');
    await button('补录').waitFor();
    await page.getByRole('button', { name: '重新定位文件' }).click();
    const relocate = page.getByRole('dialog', { name: '重新定位文件' });
    await relocate.getByLabel(/空间内相对路径/).fill('汇总/补录.md');
    await relocate.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('补录后正文');
    expect((await record()).relativePath).toBe('汇总/补录.md');
    const trash = page.getByRole('dialog', { name: '移入系统废纸篓' });
    await page.getByRole('button', { name: '删除文档' }).click();
    await trash.getByRole('button', { name: '移入废纸篓' }).click();
    await expect(trash).toContainText('受保护的引用');
    await trash.screenshot({
      animations: 'disabled',
      path: info.outputPath('reference-guard.png'),
    });
    await page.keyboard.press('Escape');
    await page.evaluate(
      ({ serviceId, systemId }) =>
        window.desktop.mutate({
          type: 'service.save',
          id: serviceId,
          systemId,
          name: '受保护的引用',
          documentIds: [],
        }),
      ref,
    );
    await page.getByRole('button', { name: '删除文档' }).click();
    await trash.getByRole('button', { name: '移入废纸篓' }).click();
    await expect(trash).toBeHidden();
    await expect(fs.stat(path.join(dir, '补录.md'))).rejects.toThrow();
    expect(
      (await page.evaluate(() => window.desktop.snapshot())).documents.some((d) => d.id === ref.id),
    ).toBe(false);
    await expect(page.getByRole('button', { name: '文档回收站' })).toHaveCount(0);
  } finally {
    await close();
  }
});

test('本机应用打开已登记文件后刷新，提取台账沿用逐文件授权和人工校对', async ({}, info) => {
  const { page, app, folder, close } = await launch();
  const submitted: string[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const prompt = JSON.parse(raw).messages.at(-1).content;
    const extract = prompt.includes('"blocks"');
    if (extract) submitted.push(prompt);
    const row = extract ? JSON.parse(prompt).blocks[0].rows[1] : [];
    const result = extract
      ? {
          candidates: [
            {
              key: 'entry',
              kind: 'access',
              name: row[1],
              addresses: [{ label: row[1], url: row[2] }],
            },
          ],
        }
      : { name: '样例门户', address: 'https://demo.example.invalid' };
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(
      'data: ' +
        JSON.stringify({
          choices: [{ delta: { content: JSON.stringify(result) }, finish_reason: 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
  try {
    const filename = path.join(folder, '上线清单.csv');
    await fs.writeFile(
      filename,
      '类型,名称,地址\n访问入口,旧门户,https://previous.example.invalid\n',
    );
    await page.evaluate(async (endpoint) => {
      await window.desktop.mutate({ type: 'system.save', name: '部署系统' });
      await window.desktop.agent.saveProvider({
        baseUrl: endpoint,
        protocol: 'openai-compatible',
        name: '回环服务',
        models: ['fixture-chat'],
        defaultModel: 'fixture-chat',
      });
      await window.desktop.agent.updateSettings({
        authorizedSpaces: { [(await window.desktop.snapshot()).knowledgeSpaces![0].id]: 'all' },
      });
    }, endpoint);
    await app.evaluate(({ shell }, expected) => {
      shell.openPath = async (filename) => {
        if (filename !== expected) return '只允许测试文件';
        const io = process.getBuiltinModule('node:fs') as typeof import('node:fs');
        io.writeFileSync(
          filename,
          '类型,名称,地址\n访问入口,新门户,https://demo.example.invalid\n',
        );
        return '';
      };
    }, filename);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.getByRole('menuitem', { name: '知识库' }).click();
    await button('刷新目录').click();
    await button('文档 上线清单').click();
    await expect(button('复制 B2')).toHaveText('旧门户');
    await button('用本机应用打开').click();
    await expect(button('复制 B2')).toHaveText('新门户');
    await button('提取台账').click();
    await selectChoice(page.getByLabel('导入到系统', { exact: true }), { label: '部署系统' });
    await button('继续导入').click();
    const flow = page.getByLabel('智能导入 · 校对后保存');
    await expect(flow).toContainText('上线清单.csv');
    await expect(flow).toContainText('预检完成');
    expect(submitted).toEqual([]);
    await button('开始提取').click();
    await page
      .getByRole('complementary', { name: '工作台 Agent 导入纠偏' })
      .getByRole('button', { name: '返回校对' })
      .click();
    await expect
      .poll(() =>
        page.evaluate(async () => {
          const job = (await window.desktop.localLedgerImport.state()).job;
          return job?.error || job?.phase;
        }),
      )
      .toBe('review');
    await expect(button('编辑候选 新门户')).toBeVisible();
    expect(submitted.join()).toContain('新门户');
    expect(submitted.join()).not.toContain(folder);
    expect((await page.evaluate(() => window.desktop.snapshot())).accessEntries).toHaveLength(0);
    await page.screenshot({ animations: 'disabled', path: info.outputPath('ledger-review.png') });
    const flush = (reason?: 'automatic-backup') =>
      app.evaluate(
        ({ BrowserWindow, ipcMain }, reason) =>
          new Promise<string | null>((resolve) => {
            const token = 'knowledge-import-flush';
            const onFlushed = (_event: unknown, id: string, error: string | null) => {
              if (id !== token) return;
              ipcMain.removeListener('flushed', onFlushed);
              resolve(error);
            };
            ipcMain.on('flushed', onFlushed);
            BrowserWindow.getAllWindows()[0].webContents.send('flush', token, reason);
          }),
        reason,
      );
    const leave = page.getByRole('dialog', { name: '放弃本次导入？' });
    expect(await flush('automatic-backup')).toBeNull();
    await expect(leave).toBeHidden();
    await expect(button('编辑候选 新门户')).toBeVisible();
    expect(await flush()).toContain('文件导入尚未提交');
    await expect(leave).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(leave).toBeHidden();
    await button('确认并查看汇总').click();
    await button('确认保存所选台账').click();
    // A native quit can arrive before React has rendered the commit result.
    expect(await flush()).toBeNull();
    await expect(flow).toContainText('已新增 1 条台账，所选内容全部保存。');
    await expect
      .poll(() =>
        page.evaluate(async () =>
          (await window.desktop.snapshot()).accessEntries.map((item) => item.name),
        ),
      )
      .toEqual(['新门户']);
    expect(await fs.readFile(filename, 'utf8')).toContain('新门户');
    await flow.getByRole('button', { name: '完成', exact: true }).click();
    await expect(flow).toBeHidden();
  } finally {
    await page
      .evaluate(async () => {
        const api = window.desktop.localLedgerImport;
        const { job } = await api.state();
        if (job && job.phase !== 'complete') await api.discard(job.id);
      })
      .catch(() => {});
    server.close();
    await close();
  }
});

test('窄窗口与高对比度可返回目录，设置弹窗支持键盘，HTML 和 SVG 不执行脚本或加载外链', async ({}, info) => {
  const { page, app, folder, close } = await launch();
  const requests: string[] = [];
  page.on('request', (req) => {
    if (/^https?:/.test(req.url())) requests.push(req.url());
  });
  try {
    const name = '演练记录'.repeat(15);
    const directory = path.join(folder, '值班资料'.repeat(13), '年度归档'.repeat(12));
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      path.join(directory, name + '.html'),
      '<script>window.xssFlag=1</script><img src="https://example.invalid/blocked">',
    );
    await fs.writeFile(
      path.join(directory, '结构图.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="100"><script>top.xssFlag=2</script><image href="https://example.invalid/blocked"/><rect width="40" height="50" fill="blue"/></svg>',
    );
    const header = Array.from({ length: 70 }, (_, i) => '设备' + i).join(',');
    await fs.writeFile(
      path.join(directory, '宽表.csv'),
      [header, ...Array.from({ length: 700 }, (_, i) => '节点' + i + ',10')].join('\n'),
    );
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(820, 640),
    );
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', contrast: 'more' });
    await page.getByRole('menuitem', { name: '知识库' }).click();
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('刷新目录').click();
    const html = page.locator('html');
    for (const [key, value] of [
      ['theme', 'dark'],
      ['high-contrast', 'true'],
      ['reduce-transparency', 'true'],
      ['reduce-motion', 'true'],
    ]) {
      await expect(html).toHaveAttribute('data-' + key, value);
    }
    const manage = button('管理知识空间');
    await manage.focus();
    await page.keyboard.press('Enter');
    const modal = page.getByRole('dialog', { name: '管理知识空间' });
    await expect(modal).toBeVisible();
    await expect(modal.getByRole('button', { name: /关闭/ })).toBeVisible();
    expect(
      await modal.evaluate((node) => getComputedStyle(node).getPropertyValue('-webkit-app-region')),
    ).toBe('no-drag');
    await page.keyboard.press('Escape');
    await expect(manage).toBeFocused();
    await button('文档 ' + name).click();
    await expect(page.getByLabel('纯文本内容')).toHaveValue(/xssFlag/);
    await expect(page.getByRole('navigation', { name: '文档列表' })).toBeHidden();
    await button('返回目录').click();
    await button('文档 结构图').click();
    await expect(page.getByLabel('文档详情')).toContainText('320 × 100');
    await button('放大').click();
    await button('返回目录').click();
    await button('文档 宽表').click();
    await expect(button('复制 A2')).toHaveText('节点0');
    const sheet = page.locator('.kb-sheet');
    expect(await sheet.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
    await sheet.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(button('复制 A701')).toHaveText('节点699');
    expect(await page.locator('.kb-sheet tbody tr').count()).toBeLessThan(124);
    const detail = page.getByLabel('文档详情');
    expect(await detail.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('knowledge-narrow.png'),
    });
    expect(await page.evaluate(() => Reflect.get(window, 'xssFlag'))).toBeUndefined();
    expect(requests).toEqual([]);
    await button('返回目录').click();
    await expect(button('文档 ' + name)).toBeVisible();
  } finally {
    await close();
  }
});

test('Agent 锁定目录、核验四类引用并直达原文，审批时检查磁盘版本和沉淀目录', async ({}, info) => {
  test.setTimeout(90000);
  const { page, folder, app, close } = await launch();
  const ids: string[] = [];
  const payloads: string[][] = [];
  let turn = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const tools = body.messages
      .filter((item: { role: string }) => item.role === 'tool')
      .map((item: { content: string }) => item.content);
    const call = (index: number, name: string, args: Record<string, unknown>) => ({
      index,
      id: 'tool_' + turn + '_' + index,
      function: { name, arguments: JSON.stringify(args) },
    });
    const patch = (index: number, id: string) =>
      call(index, 'host__documents__patch', { id, mode: 'append', newContent: '来自审批的补充' });
    const step = turn++;
    const calls =
      step === 0
        ? ids.map((id, index) =>
            call(index, 'host__documents__read-section', { id, sectionIndex: index < 3 ? 1 : 0 }),
          )
        : step === 2
          ? [patch(0, ids[0]), patch(1, ids[3])]
          : step === 4
            ? [
                call(0, 'host__documents__create', {
                  title: '交付总结',
                  markdown: 'PDF、工作表和演示文稿的综合检查记录。',
                }),
              ]
            : step === 6
              ? [patch(0, ids[3])]
              : null;
    const answers = [
      '对照 [[ref:1#第 2 页]]、[[ref:2#资源池]]、[[ref:3#幻灯片 2]]、[[ref:4#诊断]]，未核验 [[ref:1#第 77 页]]。',
      '校验修改结束',
      '已生成交付总结',
      '只读验证结束',
    ];
    const delta = calls
      ? { tool_calls: calls }
      : { content: answers[Math.floor(step / 2)] ?? '完成' };
    if (!calls) payloads.push(tools);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      'data: ' +
        JSON.stringify({ choices: [{ delta, finish_reason: calls ? 'tool_calls' : 'stop' }] }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1620, 920),
    );
    const dir = path.join(folder, '交付');
    await samples(dir);
    await fs.mkdir(path.join(dir, '归档'));
    await fs.writeFile(path.join(folder, '隔离区域.md'), '不可外发的目录外正文');
    const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
    const state = await page.evaluate(async (baseUrl) => {
      const { knowledge, agent } = window.desktop;
      await knowledge.execute({ type: 'refresh' });
      const snap = await window.desktop.snapshot();
      const space = snap.knowledgeSpaces![0];
      await agent.saveProvider({
        name: '离线验收',
        protocol: 'openai-compatible',
        baseUrl,
        models: ['fixture'],
        defaultModel: 'fixture',
        contextWindow: 32000,
      });
      await agent.updateSettings({ authorizedSpaces: { [space.id]: 'all' } });
      return {
        space,
        ids: [
          '交付/备份.pdf',
          '交付/配置.xlsx',
          '交付/演示.pptx',
          '交付/笔记.md',
          '隔离区域.md',
        ].map((name) => snap.documents.find((d) => d.relativePath === name)!.id),
      };
    }, endpoint);
    ids.push(...state.ids);
    await expect
      .poll(() =>
        page.evaluate(
          (ids) =>
            Promise.all(ids.map(async (id) => (await window.desktop.knowledge.details(id)).status)),
          ids,
        ),
      )
      .toEqual(ids.map(() => 'ready'));
    await page.getByRole('button', { name: '切换工作台 Agent' }).click();
    const panel = page.getByLabel('工作台 Agent 对话面板');
    const composer = panel.getByLabel('输入给工作台 Agent 的消息');
    const send = async (text: string) => {
      await composer.fill(text);
      await panel.getByRole('button', { name: '发送', exact: true }).click();
    };
    await panel.getByRole('button', { name: '挂载上下文对象' }).click();
    await expect(panel.getByRole('option', { name: /知识空间.*我的知识库/ })).toBeVisible();
    await panel.getByRole('option', { name: /目录.*我的知识库.*交付$/ }).click();
    await panel.getByRole('button', { name: '关闭挂载选择器' }).click();
    await panel.getByRole('button', { name: /切换为仅限所选锁定/ }).click();
    await send('核对交付的多份资料并附上准确位置');
    const pills = panel.locator('.agent-md .agent-citation-pill');
    await expect(pills).toHaveCount(4);
    await expect(panel.locator('.agent-md').last()).toContainText('[[ref:1#第 77 页]]');
    expect(payloads[0].join()).toMatch(/仅限所选/);
    expect(payloads[0].join()).not.toContain('不可外发的目录外正文');
    await pills.nth(0).click();
    await expect(page.locator('.kb-pdf .textLayer')).toContainText('Rollback playbook');
    await expect(page.getByLabel('当前页码')).toHaveValue('2');
    await pills.nth(1).click();
    await expect(page.getByRole('button', { name: '复制 A2', exact: true })).toHaveText('镜像仓库');
    await pills.nth(2).click();
    await expect(page.getByLabel('幻灯片讲稿')).toContainText('speaker-note-bravo');
    await expect(page.getByLabel('当前页码')).toHaveValue('2');
    await expect(
      page.frameLocator('iframe[title="Office 只读预览"]').locator('#document'),
    ).toContainText(/Verify backup and rollback/i);
    await page.screenshot({ animations: 'disabled', path: info.outputPath('agent-sources.png') });
    await pills.nth(3).click();
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('先检查请求时延');
    await send('修订演练步骤');
    const card = panel.locator('.agent-approval-card:not(.resolved)');
    await expect(card).toContainText('交付/笔记.md');
    await expect(card.locator('.agent-diff-line.add').last()).toContainText('来自审批的补充');
    await fs.writeFile(path.join(dir, '笔记.md'), '外部刚保存的版本');
    await card.getByRole('button', { name: '确认执行' }).click();
    await expect(panel).toContainText('校验修改结束');
    expect(payloads[1].join()).toMatch(/文件资料|原生笔记|只读/);
    expect(payloads[1].join()).toMatch(/修改|变化/);
    expect(await fs.readFile(path.join(dir, '笔记.md'), 'utf8')).toBe('外部刚保存的版本');
    await send('综合各份文件新建知识笔记');
    await selectChoice(card.getByLabel('选择新笔记的知识空间和目录'), { label: '交付/归档' });
    await card.getByRole('button', { name: '确认执行' }).click();
    await expect(panel).toContainText('已生成交付总结');
    expect(await fs.readFile(path.join(dir, '归档', '交付总结.md'), 'utf8')).toContain(
      '综合检查记录',
    );
    await page.evaluate(
      (space) =>
        window.desktop.knowledge.execute({
          type: 'configure',
          spaceId: space.id,
          accessMode: 'read-only',
          name: space.name,
          isDefault: true,
        }),
      state.space,
    );
    await send('再次补充演练步骤');
    await expect(panel).toContainText('只读验证结束');
    expect(payloads[3].at(-1)).toMatch(/只读/);
    await expect(card).toHaveCount(0);
    expect(await fs.readFile(path.join(dir, '笔记.md'), 'utf8')).toBe('外部刚保存的版本');
  } finally {
    server.close();
    await close();
  }
});

test('多空间只读挂载、精确目录授权、导入、代码编辑、标签与系统筛选可一起使用', async ({}, info) => {
  test.setTimeout(55000);
  const { directory, app, page, close } = await launch();
  const folder = path.join(directory, '交付规范');
  try {
    const systemId = await page.evaluate(
      async () =>
        (await window.desktop.mutate({ type: 'system.save', name: '核算系统' })).createdId!,
    );
    await fs.mkdir(path.join(folder, '规范'), { recursive: true });
    await fs.mkdir(path.join(folder, '规范草稿'));
    await fs.writeFile(path.join(folder, '规范', '查看.txt'), '归档说明');
    await fs.writeFile(path.join(folder, '规范草稿', '待定.txt'), '独立资料');
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [folder],
      })) as typeof dialog.showOpenDialog;
    }, folder);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const modal = page.getByRole('dialog');
    await page.getByRole('menuitem', { name: '知识库' }).click();
    await button('添加知识空间').click();
    await modal.getByLabel('空间名称').fill('归档空间');
    await selectChoice(modal.getByLabel('访问模式', { exact: true }), { label: '只读' });
    await button('选择文件夹').click();
    await expect(modal).toBeHidden();
    await button('文档 查看').click();
    await expect(button('新建笔记')).toBeDisabled();
    await expect(button('导入文件')).toBeDisabled();
    await expect(button('重命名或移动')).toBeDisabled();
    await expect(button('删除文档')).toBeDisabled();
    await expect(page.getByLabel('纯文本内容')).not.toBeEditable();
    await button('管理知识空间').click();
    await expect(
      modal.getByRole('checkbox', { name: '允许工作台 Agent 访问整个空间' }),
    ).not.toBeChecked();
    const scope = modal.getByRole('combobox', { name: '归档空间的Agent 读取和索引目录' });
    await scope.fill('规范');
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option-content')
      .filter({ hasText: /^规范$/ })
      .click();
    await scope.press('Escape');
    await selectChoice(modal.getByLabel('访问模式', { exact: true }), { label: '可读写' });
    await modal.getByLabel('空间名称').fill('共享手册');
    const save = modal.getByRole('button', { name: '保存' });
    const formFits = () =>
      save.evaluate((button) => {
        const bounds = button.closest('.shared-dialog')!.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        const grant = button.closest('form')!.querySelector('.agent-space-grant')!;
        return (
          rect.bottom <= bounds.bottom && rect.right <= bounds.right && grant.clientHeight < 160
        );
      });
    expect(await formFits()).toBe(true);
    await page.screenshot({ animations: 'disabled', path: info.outputPath('space-grant.png') });
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(820, 640),
    );
    await expect.poll(formFits).toBe(true);
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('space-grant-narrow.png'),
    });
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1380, 850),
    );
    await modal.getByRole('button', { name: '保存' }).click();
    await expect(modal).toBeHidden();
    expect(
      await page.evaluate(async () =>
        Object.values((await window.desktop.agent.state()).settings.authorizedSpaces),
      ),
    ).toEqual([['规范']]);
    await button('新建子目录').click();
    await modal.getByLabel('子目录名称').fill('收集');
    await modal.getByRole('button', { name: '保存' }).click();
    await expect(modal).toBeHidden();
    await expect(button('收集')).toHaveAttribute('aria-current', 'true');
    await page
      .locator('.knowledge-page input[type=file]')
      .first()
      .setInputFiles({
        name: '网关.json',
        mimeType: 'application/json',
        buffer: Buffer.from('{"node":1}'),
      });
    const source = page.getByLabel('纯文本内容');
    await expect(source).toHaveValue('{"node":1}');
    await source.fill('{"node":2}');
    await button('文档属性').click();
    await selectChoice(page.getByLabel('关联系统', { exact: true }), systemId);
    const tags = page.getByRole('combobox', { name: '文档标签' });
    await tags.fill('常用');
    await tags.press('Enter');
    await tags.press('Escape');
    await button('文档属性').click();
    await expect
      .poll(async () => fs.readFile(path.join(folder, '规范', '收集', '网关.json'), 'utf8'))
      .toBe('{"node":2}');
    await button('重命名或移动').click();
    await modal.getByLabel('空间内相对路径').fill('规范/交付网关.json');
    await modal.getByRole('button', { name: '保存' }).click();
    await expect(modal).toBeHidden();
    expect(await fs.readFile(path.join(folder, '规范', '交付网关.json'), 'utf8')).toBe(
      '{"node":2}',
    );
    await selectChoice(page.getByLabel('筛选标签', { exact: true }), { label: '常用' });
    await selectChoice(page.getByLabel('文件类型', { exact: true }), { label: '文本与代码' });
    await selectChoice(page.getByLabel('文档范围', { exact: true }), systemId);
    const tree = page.getByRole('navigation', { name: '文档列表' });
    await expect(tree.locator('.kb-file')).toHaveCount(1);
    await expect(tree).toContainText('核算系统');
    await expect(tree).toContainText('常用');
    await selectChoice(page.getByLabel('文档范围', { exact: true }), 'common');
    await expect(tree).toContainText('没有找到匹配的文档');
    await selectChoice(page.getByLabel('文档范围', { exact: true }), 'all');
    await selectChoice(page.getByLabel('知识空间', { exact: true }), { label: '我的知识库' });
    await expect(tree.locator('.kb-file')).toHaveCount(0);
    await selectChoice(page.getByLabel('知识空间', { exact: true }), { label: '共享手册' });
    const data = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['值班提醒'], '留档.txt', { type: 'text/plain' }));
      return transfer;
    });
    await button('规范草稿').dispatchEvent('drop', { dataTransfer: data });
    await data.dispose();
    await expect(source).toHaveValue('值班提醒');
    expect(await fs.readFile(path.join(folder, '规范草稿', '留档.txt'), 'utf8')).toBe('值班提醒');
    await button('管理知识空间').click();
    await button('卸载空间').click();
    await expect(page.getByText(/目录未绑定或暂时不可用/)).toBeVisible();
    expect(await fs.readFile(path.join(folder, '规范', '交付网关.json'), 'utf8')).toBe(
      '{"node":2}',
    );
  } finally {
    await close();
  }
});

test('原生笔记冲突可采用磁盘或确认覆盖，改名后核对新路径与最新磁盘内容', async ({}, info) => {
  const { page, folder, close } = await launch();
  try {
    const filename = path.join(folder, '交接.txt'),
      moved = path.join(folder, '移交至资料库.txt');
    await fs.writeFile(filename, '原文');
    await page.getByRole('menuitem', { name: '知识库' }).click();
    await page.getByRole('button', { name: '刷新目录' }).click();
    await page.getByRole('button', { name: '文档 交接', exact: true }).click();
    const source = page.getByLabel('纯文本内容');
    const dialog = page.getByRole('dialog', { name: '文件在外部被修改' });
    await source.fill('未保存编辑');
    await fs.writeFile(filename, '正式归档内容');
    await expect(dialog).toContainText('正式归档内容');
    await dialog.getByRole('button', { name: '采用磁盘版本' }).click();
    await expect(source).toHaveValue('正式归档内容');
    await source.fill('新草稿');
    await fs.rename(filename, moved);
    await expect(dialog).toContainText('移交至资料库.txt');
    await expect(dialog).toContainText('新草稿');
    await fs.writeFile(moved, '又一次外部修改');
    await expect(dialog).toContainText('又一次外部修改');
    await page.screenshot({ animations: 'disabled', path: info.outputPath('disk-conflict.png') });
    await dialog.getByRole('button', { name: '覆盖磁盘' }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => fs.readFile(moved, 'utf8')).toBe('新草稿');
    expect(await fs.readdir(folder)).toEqual(['移交至资料库.txt']);
    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally {
    const keepDisk = page.getByRole('button', { name: '采用磁盘版本' });
    if (await keepDisk.isVisible()) await keepDisk.click();
    await close();
  }
});

test('ASAR 中文路径下可离线运行解析 Worker、预览协议和本地 PDF 字体资源', async () => {
  test.skip(process.env.CWB_E2E_MODE !== 'isolated', '仅在隔离 Linux 桌面使用测试归档入口');
  const { app, page, folder, close } = await launch(undefined, true);
  try {
    expect(await app.evaluate(({ app }) => app.getAppPath())).toContain('应用 资源/app.asar');
    await samples(folder);
    await page.getByRole('menuitem', { name: '知识库' }).click();
    await page.getByRole('button', { name: '刷新目录' }).click();
    await page.getByLabel('搜索文档').fill('playbook');
    const pdf = page.getByRole('button', { name: '文档 备份', exact: true });
    await expect(pdf).toContainText('第 2 页', { timeout: 12000 });
    await pdf.click();
    await expect(page.locator('.kb-pdf .textLayer')).toContainText('Rollback playbook');
    const assets = await page.evaluate(async () =>
      Promise.all(
        ['standard_fonts/LiberationSans-Regular.ttf', 'cmaps/Adobe-GB1-UCS2.bcmap'].map(
          async (file) => {
            const result = await fetch('workbench-asset://pdfdata/' + file);
            return [result.status, (await result.arrayBuffer()).byteLength > 1024];
          },
        ),
      ),
    );
    expect(assets).toEqual([
      [200, true],
      [200, true],
    ]);
    await page.getByLabel('搜索文档').clear();
    await page.getByRole('button', { name: '文档 手册', exact: true }).click();
    await expect(
      page.frameLocator('iframe[title="Office 只读预览"]').locator('table'),
    ).toContainText('队列积压');
    await page.getByRole('button', { name: '文档 配置', exact: true }).click();
    await expect(page.getByRole('button', { name: '复制 A1', exact: true })).toHaveText('组件');
    await selectChoice(page.getByLabel('工作表', { exact: true }), { label: '资源池' });
    await expect(page.getByRole('button', { name: '复制 A2', exact: true })).toHaveText('镜像仓库');
  } finally {
    await close();
  }
});

test('应用启动核验保留时间戳的同大小文件，旧放行和搜索结果同时失效', async () => {
  let id = '';
  const { page, close } = await launch(async (directory) => {
    const store = new Store(path.join(directory, 'data'));
    const kb = store.knowledge;
    const name = path.join(kb.spaces.root(kb.spaces.get().id), '离线交接.txt');
    const write = async (value: string) => {
      await fs.writeFile(name, 'token = ' + value);
      await fs.utimes(name, 1700000000, 1700000000);
    };
    try {
      await write('fixture-OLD');
      await kb.refresh();
      await kb.parsePending();
      const [doc] = store.snapshot().documents;
      id = doc.id;
      kb.approve(id, doc.contentHash!);
    } finally {
      store.close();
    }
    await write('fixture-NEW');
  });
  try {
    await page.getByRole('menuitem', { name: '知识库' }).click();
    const result = page.getByRole('button', { name: '文档 离线交接', exact: true });
    const search = page.getByLabel('搜索文档');
    await search.fill('fixture-NEW');
    await expect(result).toContainText('敏感待审');
    await result.click();
    await expect(page.getByRole('alert')).toContainText('第 1 行');
    await expect(page.getByRole('button', { name: '问 Agent', exact: true })).toBeDisabled();
    expect(await page.evaluate(async () => (await window.desktop.snapshot()).documents[0].id)).toBe(
      id,
    );
    await search.fill('fixture-OLD');
    await expect(result).toHaveCount(0);
    await expect(page.locator('.kb-tree')).toContainText(/没有|未找到/);
  } finally {
    await close();
  }
});
