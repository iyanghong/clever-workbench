import { expect, type Page } from '@playwright/test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { sharedDesktopTests } from './shared-desktop';
import { bareMarketplace, toolFixture } from '../tool-package-fixture';
import { inspectToolPackage } from '../../electron/marketplace/package';
import { registryEntry } from '../../electron/marketplace/registry';

const test = sharedDesktopTests('marketplace-sources');
async function browse(page: Page) {
  await page.getByRole('menuitem', { name: '工具', exact: true }).click();
  await page.getByRole('tab', { name: '工具广场' }).click();
}

test('从回环源测试连接、缓存、安装与离线浏览，支持本地 Git 子目录', async ({ page }, info) => {
  const server = createServer(async (req, res) => {
    if (
      ![
        '/registry.json',
        '/packages/jwt-codec-1.0.0.cwbtool',
        '/packages/regex-tester-1.0.0.cwbtool',
      ].includes(req.url!)
    ) {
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
  const url = 'http://127.0.0.1:' + address.port;
  try {
    await browse(page);
    await page.getByRole('button', { name: '管理源' }).click();
    const dialog = page.getByRole('dialog', { name: '管理工具源' });
    await dialog.getByRole('button', { name: '新增工具源' }).click();
    await dialog.getByLabel('源名称').fill('本地测试源');
    await dialog.getByLabel('Git 仓库地址').fill(url);
    await dialog.getByRole('button', { name: '测试连接' }).click();
    await expect(dialog).toContainText('读取到 2 个工具');
    await dialog.getByRole('button', { name: '保存工具源' }).click();
    await expect(dialog.getByText('本地测试源', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    const card = page.getByRole('article').filter({ hasText: '编解码与 JWT 解析' });
    await card.getByRole('button', { name: '安装', exact: true }).click();
    const preview = page.getByRole('dialog', { name: '确认导入工具' });
    await expect(preview).toContainText('已核对索引');
    await preview.getByRole('button', { name: '确认安装' }).click();
    await expect(card.getByRole('button', { name: '已安装', exact: true })).toBeDisabled();
    server.close();
    server.closeAllConnections();
    await page.getByLabel('选择工具源').selectOption({ label: '本地测试源' });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await expect(page.getByText(/显示上次/)).toBeVisible();
    await expect(card).toBeVisible();
    await page.reload();
    await browse(page);
    await expect(card).toBeVisible();
    const repoUrl = await bareMarketplace(info.outputPath('git'));
    const source = await page.evaluate(
      (repoUrl) =>
        window.desktop.marketplace.saveSource({
          name: '本机 Git',
          repoUrl,
          subdir: 'catalog',
          branch: 'main',
          enabled: true,
          authMode: 'none',
          transport: 'git-cli',
        }),
      repoUrl,
    );
    expect(source.lastError).toBeNull();
    expect(source.registry?.tools).toHaveLength(2);
    const installed = await page.evaluate(() => window.desktop.marketplace.state());
    expect(installed.installed[0]).toMatchObject({ id: 'jwt-codec', sourceName: '本地测试源' });
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('实际 Electron GET 逐跳检查重定向，私有源授权不会转发给另一端口的下载服务', async ({
  page,
}) => {
  const token = 'loopback-access-for-test-4942';
  const authorized: string[] = [],
    anonymous: string[] = [];
  const download = createServer(async (req, res) => {
    anonymous.push(req.headers.authorization ?? '');
    res.end(await fs.readFile('marketplace/packages/jwt-codec-1.0.0.cwbtool'));
  });
  download.listen(0, '127.0.0.1');
  await once(download, 'listening');
  const cdn = download.address();
  if (!cdn || typeof cdn === 'string') throw Error();
  const origin = createServer(async (req, res) => {
    authorized.push(req.headers.authorization ?? '');
    if (req.url === '/registry.json') res.end(await fs.readFile('marketplace/registry.json'));
    else {
      res.writeHead(302, { location: 'http://127.0.0.1:' + cdn.port + '/signed' });
      res.end();
    }
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  const host = origin.address();
  if (!host || typeof host === 'string') throw Error();
  try {
    const result = await page.evaluate(
      async ({ repoUrl, token }) => {
        const api = window.desktop.marketplace;
        const source = await api.saveSource({
          name: '跳转验证',
          repoUrl,
          token,
          authMode: 'token',
          transport: 'https',
          enabled: true,
          branch: 'main',
          subdir: '',
        });
        const item = source.registry!.tools.find((t) => t.id === 'jwt-codec')!;
        const preview = await api.download(source.id, item.id, item.sha256);
        await api.discard(preview.token);
        await api.removeSource(source.id);
        return preview.verified;
      },
      { repoUrl: 'http://127.0.0.1:' + host.port, token },
    );
    expect(result).toBe(true);
    expect(authorized.length).toBeGreaterThan(1);
    expect(authorized.every((value) => value === 'Bearer ' + token)).toBe(true);
    expect(anonymous.length).toBeGreaterThan(0);
    expect(anonymous.every((value) => value === '')).toBe(true);
  } finally {
    for (const server of [origin, download]) {
      server.close();
      server.closeAllConnections();
    }
  }
});

test('私有源不回显 Token，升级前校验索引，确认升级保留工具偏好，锁定后拒绝访问', async ({
  page,
}) => {
  const token = 'source-test-fixture-only-8142';
  const generate = async (version: string) =>
    inspectToolPackage(
      await toolFixture(
        { id: 'update-example', name: '升级样例', version },
        '<h1>' + version + '</h1>',
      ),
    );
  let pkg = await generate('1.0.0'),
    damaged = false;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401);
      res.end();
      return;
    }
    const now = new Date().toISOString();
    if (req.url === '/registry.json')
      res.end(
        JSON.stringify({
          schemaVersion: 1,
          name: '测试源',
          description: '升级测试',
          updatedAt: now,
          tools: [registryEntry(pkg, now, '新增第二版')],
        }),
      );
    else res.end(damaged ? Buffer.alloc(pkg.bytes.length) : pkg.bytes);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  try {
    await page.evaluate(() => window.desktop.initializeVault('tool-test-password'));
    const source = await page.evaluate((draft) => window.desktop.marketplace.saveSource(draft), {
      name: '私有测试源',
      repoUrl: 'http://127.0.0.1:' + address.port,
      subdir: '',
      branch: 'main',
      authMode: 'token',
      transport: 'https',
      enabled: true,
      token,
    } as const);
    expect(source.lastError).toBeNull();
    expect(source.hasToken).toBe(true);
    expect(JSON.stringify(source)).not.toContain(token);
    const count = requests.length;
    await browse(page);
    const card = page.getByRole('article').filter({ hasText: '升级样例' });
    await expect(card).toBeVisible();
    expect(requests).toHaveLength(count);
    await card.getByRole('button', { name: '安装', exact: true }).click();
    await page.getByRole('button', { name: '确认安装' }).click();
    await expect(card.getByRole('button', { name: '已安装', exact: true })).toBeDisabled();
    await page.evaluate(async () => {
      const sdk = window.desktop.toolSdk,
        s = await sdk.open('update-example');
      await sdk.call(s.token, 'storage.set', ['prefs', { indent: 2 }]);
      await sdk.close(s.token);
    });
    pkg = await generate('2.0.0');
    await page.getByLabel('选择工具源').selectOption({ label: '私有测试源' });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    const update = card.getByRole('button', { name: '更新到 v2.0.0' });
    await expect(update).toBeVisible();
    damaged = true;
    await update.click();
    await expect(page.getByRole('alert')).toContainText('SHA-256');
    damaged = false;
    await update.click();
    const dialog = page.getByRole('dialog', { name: '确认导入工具' });
    await expect(dialog).toContainText('v1.0.0 → v2.0.0');
    await dialog.getByRole('button', { name: '确认升级' }).click();
    await expect(card.getByRole('button', { name: '已安装', exact: true })).toBeDisabled();
    expect(
      await page.evaluate(async () => {
        const sdk = window.desktop.toolSdk,
          s = await sdk.open('update-example');
        const value = await sdk.call(s.token, 'storage.get', ['prefs']);
        await sdk.close(s.token);
        return value;
      }),
    ).toEqual({ indent: 2 });
    await page.evaluate(() => window.desktop.lockVault());
    const before = requests.length;
    await expect(
      page.evaluate((id) => window.desktop.marketplace.refreshSource(id), source.id),
    ).rejects.toThrow('解锁');
    expect(requests).toHaveLength(before);
    expect(
      JSON.stringify(await page.evaluate(() => window.desktop.marketplace.state())),
    ).not.toContain(token);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
