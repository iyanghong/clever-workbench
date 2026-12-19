import { expect, type Locator, type ElectronApplication } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { sharedDesktopTests } from './shared-desktop';
import { bareMarketplace } from '../tool-package-fixture';

const test = sharedDesktopTests('tool-appearance');

async function nativeClick(app: ElectronApplication, button: Locator, addon: string) {
  const pos = await button.boundingBox();
  if (!pos) throw Error('找不到原生点击目标');
  await app.evaluate(
    ({ BrowserWindow }, fileAndPoint) => {
      const win = BrowserWindow.getFocusedWindow();
      if (!win || !win.isVisible() || win.webContents.getZoomFactor() !== 1)
        throw Error('测试窗口未聚焦或缩放比例不正确');
      const mod = process.getBuiltinModule('node:module') as typeof import('node:module');
      const click = mod.createRequire(fileAndPoint.addon)(fileAndPoint.addon);
      click(fileAndPoint.x, fileAndPoint.y);
    },
    { addon, x: pos.x + pos.width / 2, y: pos.y + pos.height / 2 },
  );
}

test('工具目录和管理源适配窄窗口，键盘切换、弹窗 Esc 与焦点返回', async ({ page, app }, info) => {
  await page.evaluate(() =>
    window.desktop.mutate({
      type: 'settings',
      theme: 'light',
      reduceMotion: true,
      reduceTransparency: true,
    }),
  );
  const tools = page.getByRole('menuitem', { name: '工具', exact: true });
  await expect(tools).toHaveText('工具');
  await tools.click();
  const button = page.getByRole('button', { name: '导入工具', exact: true });
  await expect(button).toBeVisible();
  await page.screenshot({
    path: info.outputPath('wide.png'),
    scale: 'css',
    animations: 'disabled',
  });
  const more = page.getByRole('button', { name: '配置对比更多操作' });
  await more.click();
  await page.getByRole('menuitem', { name: '详情' }).click();
  await expect(page.getByRole('dialog', { name: '工具详情' })).toContainText('配置对比');
  await expect(page.getByRole('dialog', { name: '工具详情' })).toContainText('compare');
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await page.setViewportSize({ width: 820, height: 600 });
  await page.evaluate(() =>
    window.desktop.mutate({ type: 'settings', theme: 'dark', highContrast: true }),
  );
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.screenshot({
    path: info.outputPath('narrow.png'),
    scale: 'css',
    animations: 'disabled',
  });
  const tab = page.getByRole('tab', { name: '我的工具' });
  await tab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: '工具广场' })).toBeFocused();
  const manage = page.getByRole('button', { name: '管理源' });
  await manage.click();
  const dialog = page.getByRole('dialog', { name: '管理工具源' });
  await dialog.getByRole('button', { name: '新增工具源' }).click();
  await dialog.getByLabel('源名称').fill('大区工具集'.repeat(14));
  await dialog.getByLabel('Git 仓库地址').fill('https://example.invalid/' + 'a'.repeat(300));
  await dialog.getByLabel('访问凭据').selectOption('token');
  await expect(dialog.getByLabel('访问 Token')).toBeVisible();
  await page.screenshot({
    path: info.outputPath('source-editor.png'),
    scale: 'css',
    animations: 'disabled',
  });
  await expect(dialog.getByRole('button', { name: '保存工具源' })).toBeInViewport({ ratio: 1 });
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('button', { name: '新增工具源' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(manage).toBeFocused();
  const repo = await bareMarketplace(info.outputPath('git'));
  await page.evaluate(
    (repoUrl) =>
      window.desktop.marketplace.saveSource({
        name: '私有项目工具广场',
        branch: 'main',
        subdir: 'catalog',
        transport: 'git-cli',
        authMode: 'none',
        repoUrl,
        enabled: true,
      }),
    repo,
  );
  await page.reload();
  await tools.click();
  await page.getByRole('tab', { name: '工具广场' }).click();
  const card = page.getByRole('article').filter({ hasText: '编解码与 JWT 解析' });
  await expect(card).toBeVisible();
  await page.screenshot({
    path: info.outputPath('market-narrow.png'),
    scale: 'css',
    animations: 'disabled',
  });
  expect(
    await page.locator('.tools-content').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  ).toBe(true);
  await page.getByLabel('筛选标签').selectOption('JWT');
  await expect(page.getByRole('article')).toHaveCount(1);
  const install = card.getByRole('button', { name: '安装', exact: true });
  await install.click();
  const preview = page.getByRole('dialog', { name: '确认导入工具' });
  await expect(preview).toContainText('创建技术文档');
  await expect(preview.getByRole('button', { name: '确认安装', exact: true })).toBeInViewport({
    ratio: 1,
  });
  await page.screenshot({
    path: info.outputPath('install.png'),
    scale: 'css',
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
  await expect(install).toBeFocused();
  await install.click();
  await page.getByRole('button', { name: '确认安装', exact: true }).click();
  await expect(card.getByRole('button', { name: '已安装' })).toBeDisabled();
  await page.getByRole('tab', { name: '我的工具' }).click();
  await page.getByRole('button', { name: '编解码与 JWT 解析', exact: true }).click();
  const frame = page.frameLocator('iframe[title="编解码与 JWT 解析"]');
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-theme', 'dark');
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-transparency', 'reduce');
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-motion', 'reduce');
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-contrast', 'true');
  const primaryContrast = await frame
    .getByRole('button', { name: '解析 JWT', exact: true })
    .evaluate((button) => {
      const luminance = (color: string) => {
        const [r, g, b] = (color.match(/\d+/g) ?? [])
          .slice(0, 3)
          .map(Number)
          .map((c) => c / 255)
          .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const style = getComputedStyle(button);
      const fg = luminance(style.color),
        bg = luminance(style.backgroundColor);
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
  expect(primaryContrast).toBeGreaterThanOrEqual(7);
  await page.screenshot({
    path: info.outputPath('tool-narrow.png'),
    scale: 'css',
    animations: 'disabled',
  });
  await page.evaluate(() =>
    window.desktop.mutate({
      type: 'settings',
      theme: 'system',
      highContrast: false,
      reduceMotion: false,
      reduceTransparency: false,
    }),
  );
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-contrast', 'false');
  const effective = await page.locator('html').getAttribute('data-theme');
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-theme', effective!);
  expect(
    await frame
      .locator('html')
      .evaluate((el) => getComputedStyle(el).getPropertyValue('--cwb-bg').trim()),
  ).toBe(
    await page
      .locator('html')
      .evaluate((el) => getComputedStyle(el).getPropertyValue('--bg').trim()),
  );
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1380, 880));
});

test('macOS AppKit 原生鼠标在管理源与导入确认弹窗命中关闭按钮', async ({ page, app }, info) => {
  test.skip(
    process.platform !== 'darwin' || process.env.CWB_TEST_NATIVE_MOUSE !== '1',
    '独立 macOS 原生鼠标验收',
  );
  const addon = info.outputPath('window-click.node');
  await fs.mkdir(path.dirname(addon), { recursive: true });
  execFileSync('xcrun', [
    'clang',
    '-fobjc-arc',
    '-bundle',
    '-undefined',
    'dynamic_lookup',
    '-framework',
    'AppKit',
    '-I' + path.resolve(path.dirname(process.execPath), '../include/node'),
    'tests/native/window-click.m',
    '-o',
    addon,
  ]);
  await page.evaluate(() =>
    window.desktop.mutate({ type: 'settings', theme: 'light', reduceMotion: true }),
  );
  const foreground = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win?.isVisible()) return false;
    win.setSize(1200, 760);
    return true;
  });
  test.skip(!foreground, '当前测试窗口没有焦点，保留用户的前台应用。');
  await page.getByRole('menuitem', { name: '工具', exact: true }).click();
  await page.getByRole('tab', { name: '工具广场' }).click();
  const manage = page.getByRole('button', { name: '管理源' });
  await manage.click();
  const dialog = page.getByRole('dialog', { name: '管理工具源' });
  const close = dialog.getByRole('button', { name: '关闭管理工具源' });
  await expect(close).toBeVisible();
  expect(
    await close.evaluate((el) => getComputedStyle(el).getPropertyValue('-webkit-app-region')),
  ).toBe('no-drag');
  await nativeClick(app, close, addon);
  await expect(dialog).not.toBeVisible();
  await expect(manage).toBeFocused();
  await page.getByRole('tab', { name: '我的工具' }).click();
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, path.resolve('marketplace/packages/jwt-codec-1.0.0.cwbtool'));
  const importer = page.getByRole('button', { name: '导入工具', exact: true });
  await importer.click();
  const dismiss = page.getByRole('button', { name: '关闭确认导入工具' });
  await expect(dismiss).toBeVisible();
  await nativeClick(app, dismiss, addon);
  await expect(dismiss).toHaveCount(0);
  await expect(importer).toBeFocused();
});
