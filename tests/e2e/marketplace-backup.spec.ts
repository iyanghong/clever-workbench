import { expect, test, type Page, type ElectronApplication } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { electron } from './launch';
import { toolFixture } from '../tool-package-fixture';

async function launch(directory: string) {
  await fs.mkdir(directory, { recursive: true });
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await expect(page.getByLabel('快速新增任务')).toBeVisible();
  return { app, page };
}
async function settings(page: Page) {
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
}
const choose = (app: ElectronApplication, file: string) =>
  app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, file);

for (const mode of ['system', 'password'])
  test(
    mode + ' 全新资料目录经界面恢复，断网运行、偏好、收藏、无头动作和私有工具源全部可用',
    async () => {
      await using temp = await fs.mkdtempDisposable(
        path.join(os.tmpdir(), 'cwb-ui-tool-migration-'),
      );
      const file = path.join(temp.path, 'offline.cwb');
      const token = 'offline-tool-fixture-credential-938404';
      let requests = 0,
        denied = 0,
        offline = false;
      const server = createServer(async (req, res) => {
        requests++;
        if (offline || req.headers.authorization !== 'Bearer ' + token) {
          denied++;
          res.writeHead(403);
          res.end();
          return;
        }
        if (!['/registry.json', '/packages/jwt-codec-1.0.0.cwbtool'].includes(req.url!)) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.end(await fs.readFile('marketplace' + req.url));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw Error();
      const repoUrl = 'http://127.0.0.1:' + address.port;
      const source = await launch(path.join(temp.path, 'original'));
      let current = source.app;
      try {
        const sourceId = await source.page.evaluate(
          async ({ repoUrl, token, mode }) => {
            const api = window.desktop;
            if (mode === 'password') await api.initializeVault('source-machine-password');
            await api.configureBackup('test-package-backup-password');
            const site = await api.marketplace.saveSource({
              repoUrl,
              token,
              name: '加密源',
              transport: 'https',
              authMode: 'token',
              enabled: true,
              branch: 'main',
              subdir: '',
            });
            const item = site.registry!.tools.find((t) => t.id === 'jwt-codec')!;
            const preview = await api.marketplace.download(site.id, item.id, item.sha256);
            const [result] = await api.marketplace.install(preview.token, [item.id]);
            if (result.error) throw Error(result.error);
            await api.mutate({ type: 'favorite.set', kind: 'tool', id: item.id, pinned: true });
            const frame = await api.toolSdk.open(item.id);
            await api.toolSdk.call(frame.token, 'storage.set', ['mode', 'base64']);
            await api.toolSdk.close(frame.token);
            await api.lockVault();
            return site.id;
          },
          { repoUrl, token, mode },
        );
        await choose(source.app, file);
        await settings(source.page);
        await source.page.getByRole('button', { name: '导出完整备份', exact: true }).click();
        await expect(
          source.page.getByRole('status').filter({ hasText: '备份已保存' }),
        ).toBeVisible();
        expect((await fs.readFile(file)).includes(Buffer.from(token))).toBe(false);
        await current.close();
        offline = true;
        const count = requests;
        const target = await launch(path.join(temp.path, 'fresh'));
        current = target.app;
        const { page, app } = target;
        if (mode === 'password')
          await page.evaluate(() => window.desktop.initializeVault('target-machine-password'));
        await choose(app, file);
        await settings(page);
        await page.getByRole('button', { name: '从备份恢复', exact: true }).click();
        await page.getByLabel('备份密码', { exact: true }).fill('test-package-backup-password');
        await page.getByRole('button', { name: '校验备份', exact: true }).click();
        const prompt = page.getByRole('dialog', { name: '恢复这份备份' });
        await expect(prompt).toContainText('1 个外部工具');
        await prompt.getByRole('button', { name: '恢复备份', exact: true }).click();
        await expect(page.getByRole('status').filter({ hasText: '恢复完成' })).toBeVisible();
        await page.getByRole('button', { name: '打开常用工具 编解码与 JWT 解析' }).click();
        const frame = page.frameLocator('iframe[title="编解码与 JWT 解析"]');
        await expect(frame.getByLabel('处理方式')).toHaveValue('base64');
        await frame.getByLabel('待处理文本').fill('offline');
        await frame.getByRole('button', { name: '编码', exact: true }).click();
        await expect(frame.getByLabel('输出结果')).toHaveValue('b2ZmbGluZQ==');
        await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
        expect(
          await page.evaluate(() =>
            window.desktop.actions.invoke('tool.jwt-codec.base64', { input: 'run' }),
          ),
        ).toBe('cnVu');
        expect(requests).toBe(count);
        const state = await page.evaluate(() => window.desktop.marketplace.state());
        expect(JSON.stringify(state)).not.toContain(token);
        expect(state.sources.find((s) => s.id === sourceId)).toMatchObject({
          hasToken: true,
          registry: { tools: expect.any(Array) },
        });
        offline = false;
        if (mode === 'password') {
          await expect(
            page.evaluate((id) => window.desktop.marketplace.refreshSource(id), sourceId),
          ).rejects.toThrow('解锁');
          await page.evaluate(() => window.desktop.unlockVault('target-machine-password'));
        }
        const site = await page.evaluate(
          (id) => window.desktop.marketplace.refreshSource(id),
          sourceId,
        );
        expect(site.lastError).toBeNull();
        expect(requests).toBeGreaterThan(count);
        expect(denied).toBe(0);
      } finally {
        server.close();
        server.closeAllConnections();
        await current.close().catch(() => {});
      }
    },
  );

test('无头运行和待返回的导入选择会阻止恢复，切换后旧会话与动作不可复用', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-running-restore-'));
  const { app, page } = await launch(path.join(temp.path, 'data'));
  try {
    const file = path.join(temp.path, 'slow.cwbtool');
    const action = {
      name: 'wait',
      title: '短暂等待',
      description: '验收切换',
      mode: 'headless',
      effect: 'read',
      inputSchema: { type: 'object' },
    };
    await fs.writeFile(
      file,
      await toolFixture({ actions: [action] }, '<h1>临时工具</h1>', [
        [
          'dist/actions.js',
          'export default { wait:()=>new Promise(resolve=>setTimeout(()=>resolve(true),1500)) }',
        ],
      ]),
    );
    await choose(app, file);
    const session = await page.evaluate(async () => {
      const api = window.desktop.marketplace;
      const preview = await api.prepareImport();
      await api.install(preview!.token, ['demo-tool']);
      return window.desktop.toolSdk.open('demo-tool');
    });
    await choose(app, path.resolve('tests/fixtures/marketplace/baseline-v13.cwb'));
    const token = await page.evaluate(async () => {
      const api = window.desktop,
        selection = await api.chooseBackup();
      const info = await api.inspectBackup(selection!.token, 'v13-migration-fixture');
      return info.token;
    });
    const active = page.evaluate(() => window.desktop.actions.invoke('tool.demo-tool.wait', {}));
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBeGreaterThan(1);
    await expect(
      page.evaluate((token) => window.desktop.restoreBackup(token), token),
    ).rejects.toThrow('工具任务');
    await active;
    await app.evaluate(({ dialog }) => {
      dialog.showOpenDialog = () =>
        new Promise((resolve) => {
          (globalThis as any).releaseToolImport = () => resolve({ canceled: true, filePaths: [] });
        });
    });
    const importing = page.evaluate(() => window.desktop.marketplace.prepareImport());
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).releaseToolImport))
      .toBe('function');
    await expect(
      page.evaluate((token) => window.desktop.restoreBackup(token), token),
    ).rejects.toThrow('工具任务');
    await app.evaluate(() => {
      (globalThis as any).releaseToolImport();
      delete (globalThis as any).releaseToolImport;
    });
    expect(await importing).toBeNull();
    expect(
      await page.evaluate(
        (token) => window.desktop.toolSdk.call(token, 'storage.keys', []),
        session.token,
      ),
    ).toEqual([]);
    await page.evaluate((token) => window.desktop.restoreBackup(token), token);
    await expect(
      page.evaluate(
        (token) => window.desktop.toolSdk.call(token, 'storage.keys', []),
        session.token,
      ),
    ).rejects.toThrow('会话');
    await expect(
      page.evaluate(() => window.desktop.actions.invoke('tool.demo-tool.wait', {})),
    ).rejects.toThrow('不存在');
    expect(await page.evaluate(() => window.desktop.marketplace.state())).toMatchObject({
      installed: [],
      sources: [{ id: 'official' }],
    });
  } finally {
    await app.close();
  }
});

test('单包导出保留原始字节，另一资料库只靠离线包即可使用，偏好和收藏不随包传递', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-portable-tool-'));
  const original = path.join(temp.path, 'original.cwbtool'),
    exported = path.join(temp.path, 'export.cwbtool');
  const bytes = await toolFixture(
    { id: 'portable-example', name: '离线移交' },
    '<h1>离线移交</h1><output></output><script>window.cwbTool.storage.get("private").then(value=>document.querySelector("output").textContent=value??"未设置");</script>',
  );
  await fs.writeFile(original, bytes);
  const source = await launch(path.join(temp.path, 'workbench-a'));
  let current = source.app;
  try {
    const install = async (
      { app, page }: { app: ElectronApplication; page: Page },
      file: string,
    ) => {
      await choose(app, file);
      await page.getByRole('menuitem', { name: '工具', exact: true }).click();
      await page.getByRole('button', { name: '导入工具', exact: true }).click();
      await page.getByRole('button', { name: '确认安装' }).click();
      await expect(page.getByRole('button', { name: '离线移交', exact: true })).toBeVisible();
    };
    await install(source, original);
    await source.page.evaluate(async () => {
      const sdk = window.desktop.toolSdk;
      const { token } = await sdk.open('portable-example');
      await sdk.call(token, 'storage.set', ['private', '仅来源保留']);
      await sdk.close(token);
      await window.desktop.mutate({
        type: 'favorite.set',
        kind: 'tool',
        id: 'portable-example',
        pinned: true,
      });
    });
    await choose(source.app, exported);
    await source.page.getByRole('button', { name: '离线移交更多操作' }).click();
    await source.page.getByRole('menuitem', { name: '导出工具包' }).click();
    await expect
      .poll(() =>
        fs
          .readFile(exported)
          .then((data) => data.equals(bytes))
          .catch(() => false),
      )
      .toBe(true);
    await current.close();
    await fs.rm(original);
    const target = await launch(path.join(temp.path, 'workbench-b'));
    current = target.app;
    await install(target, exported);
    await fs.rm(exported);
    await target.page.getByRole('button', { name: '离线移交', exact: true }).click();
    const frame = target.page.frameLocator('iframe[title="离线移交"]');
    await expect(frame.locator('output')).toHaveText('未设置');
    expect(
      (await target.page.evaluate(() => window.desktop.snapshot())).favorites.some(
        (f) => f.id === 'portable-example',
      ),
    ).toBe(false);
  } finally {
    await current.close().catch(() => {});
  }
});

test('文件选择过程中阻止关闭，重新加载会撤销旧会话，退出应用不用等无头动作超时', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-close-tool-'));
  const { app, page } = await launch(path.join(temp.path, 'device'));
  let quit = false;
  try {
    await app.evaluate(({ dialog }) => {
      dialog.showOpenDialog = () =>
        new Promise((resolve) => {
          (globalThis as any).cancelChooser = () => resolve({ canceled: true, filePaths: [] });
        });
      dialog.showMessageBox = (async (_win: unknown, options: { message: string }) => {
        (globalThis as any).closingMessage = options.message;
        return { response: 0, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    });
    const pending = page.evaluate(() => window.desktop.marketplace.prepareImport());
    await expect.poll(() => app.evaluate(() => !!(globalThis as any).cancelChooser)).toBe(true);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expect
      .poll(() => app.evaluate(() => (globalThis as any).closingMessage))
      .toContain('工具任务');
    await app.evaluate(() => (globalThis as any).cancelChooser());
    expect(await pending).toBeNull();
    const file = path.join(temp.path, 'waiting.cwbtool');
    const action = {
      name: 'pending',
      title: '等待取消',
      description: '退出验收',
      mode: 'headless',
      effect: 'read',
      inputSchema: { type: 'object' },
    };
    await fs.writeFile(
      file,
      await toolFixture({ actions: [action] }, '<p>临时工具</p>', [
        ['dist/actions.js', 'export default { pending:()=>new Promise(()=>{}) }'],
      ]),
    );
    await choose(app, file);
    const session = await page.evaluate(async () => {
      const api = window.desktop.marketplace;
      const preview = await api.prepareImport();
      await api.install(preview!.token, ['demo-tool']);
      return window.desktop.toolSdk.open('demo-tool');
    });
    await page.reload();
    await expect(page.getByLabel('快速新增任务')).toBeVisible();
    await expect(
      page.evaluate(
        (token) => window.desktop.toolSdk.call(token, 'storage.keys', []),
        session.token,
      ),
    ).rejects.toThrow('会话');
    const actionResult = page
      .evaluate(() => window.desktop.actions.invoke('tool.demo-tool.pending', {}))
      .catch(() => null);
    await expect
      .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
      .toBe(2);
    const child = app.process();
    await app.evaluate(({ app }) => app.quit());
    await expect.poll(() => child.exitCode, { timeout: 6000 }).toBe(0);
    quit = true;
    expect(await actionResult).toBeNull();
  } finally {
    if (!quit) await app.close().catch(() => {});
  }
});
