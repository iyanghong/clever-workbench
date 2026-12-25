import { expectSelectValue, selectChoice } from './antd-controls';
import { electron } from './launch';
import { sharedDesktopTests } from './shared-desktop';
import { bareMarketplace, toolFixture } from '../tool-package-fixture';
import { encryptPath } from '../../tools/zip-text/main/zip-archive';
import { inspectBundle, inspectToolPackage, makeZip } from '../../electron/marketplace/package';
import { registryEntry } from '../../electron/marketplace/registry';
import type { ToolSDK } from '../../src/marketplace-types';
import {
  test as isolatedTest,
  expect,
  type ElectronApplication,
  type Locator,
  type Page,
} from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

type ToolFrameWindow = typeof window & { cwbTool: ToolSDK };

const SHARED_VAULT_PASSWORD = 'tool-test-shared-password';
const pasteShortcut = process.platform === 'darwin' ? 'Meta+v' : 'Control+v';
const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const zipState = (page: Page) => page.evaluate(() => window.desktop.tools.state('zip-text'));
const zipIdle = (page: Page) =>
  expect.poll(async () => (await zipState(page)).busy, { timeout: 60000 }).toBe(false);
const sidebar = (page: Page, name: string) =>
  page.getByRole('navigation', { name: '工作空间' }).getByRole('menuitem', { name, exact: true });
const zipCard = (page: Page) =>
  page.getByRole('article').filter({
    has: page.getByRole('heading', { name: 'ZIP 文本归档', exact: true }),
  });

async function resetZipSettings(page: Page) {
  await page
    .evaluate(() =>
      window.desktop.tools.command('zip-text', {
        type: 'settings',
        value: { source: '', outputDir: '', partSizeMB: 50 },
      }),
    )
    .catch(() => {});
}

async function openToolsDirectory(page: Page) {
  await page.getByRole('menuitem', { name: '工具', exact: true }).click();
}

async function openMarketplaceTab(page: Page) {
  await openToolsDirectory(page);
  await page.getByRole('tab', { name: '工具广场' }).click();
}

async function openBuiltinTool(page: Page, title: string) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
}

async function chooseFile(app: ElectronApplication, file: string) {
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, file);
}

async function saveToFile(app: ElectronApplication, filePath: string) {
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, filePath);
}

async function chooseAndSave(app: ElectronApplication, file: string) {
  await app.evaluate(({ dialog }, file) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, file);
}

async function importPackageDialog(app: ElectronApplication, page: Page, file: string) {
  await openToolsDirectory(page);
  await chooseFile(app, file);
  await page.getByRole('button', { name: '导入工具', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '确认导入工具' });
  await expect(preview).toBeVisible();
  return preview;
}

async function installDirect(app: ElectronApplication, page: Page, file: string, bytes: Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  await chooseFile(app, file);
  await page.evaluate(async () => {
    const api = window.desktop.marketplace;
    const preview = await api.prepareImport();
    if (!preview) throw Error('没有选择工具包');
    const [result] = await api.install(preview.token, [preview.items[0].id]);
    if (result.error) throw Error(result.error);
  });
}

async function invokeAction(page: Page, id: string, input: Record<string, unknown> = {}) {
  return page.evaluate(([id, input]) => window.desktop.actions.invoke(id, input), [
    id,
    input,
  ] as const);
}

async function cleanupMarketplace(page: Page) {
  await page
    .evaluate(async () => {
      const api = window.desktop.marketplace;
      const state = await api.state();
      for (const tool of state.installed) {
        await api.uninstall(tool.id, tool.packageHash);
      }
      for (const source of state.sources) {
        if (source.id !== 'official') await api.removeSource(source.id);
      }
      const snapshot = await window.desktop.snapshot();
      for (const favorite of snapshot.favorites) {
        if (favorite.kind === 'tool') {
          await window.desktop.mutate({
            type: 'favorite.set',
            kind: 'tool',
            id: favorite.id,
            pinned: false,
          });
        }
      }
    })
    .catch(() => {});
}

async function ensurePasswordVaultUnlocked(page: Page) {
  await page.evaluate(async (password) => {
    const api = window.desktop;
    const status = await api.vaultStatus();
    if (!status.initialized || status.mode !== 'password') {
      await api.initializeVault(password);
    } else if (!status.unlocked) {
      await api.unlockVault(password);
    }
  }, SHARED_VAULT_PASSWORD);
}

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

const sampleAction = (name: string, mode: 'headless' | 'ui' = 'headless') => ({
  name,
  mode,
  title: '执行 ' + name,
  description: '隔离执行样例',
  effect: 'read',
  inputSchema: { type: 'object' },
  outputSchema: { type: 'object' },
});

const actionTool = (
  id: string,
  name: string,
  permissions: string[],
  handlers: string,
  names: string[],
  html = '<h1>测试工具</h1>',
) =>
  toolFixture(
    {
      id,
      name,
      permissions,
      actions: [sampleAction('open', 'ui'), ...names.map((key) => sampleAction(key))],
    },
    html,
    [['dist/actions.js', 'export default {' + handlers + '}']],
  );

async function launchIsolated(directory: string) {
  await fs.mkdir(directory, { recursive: true });
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  await expect(page.getByLabel('快速新增任务')).toBeVisible();
  return { app, page };
}

async function openBackupSettings(page: Page) {
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
}

const test = sharedDesktopTests('tools-and-marketplace');

test.describe('共享工具与广场', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1380, height: 850 });
    await page.emulateMedia({ colorScheme: null, reducedMotion: null, contrast: null });
    await page.evaluate(() =>
      window.desktop.mutate({
        type: 'settings',
        theme: 'system',
        highContrast: false,
        reduceMotion: false,
        reduceTransparency: false,
      }),
    );
  });

test('ZIP 文本归档：粘贴快捷键保留，10 分片乱序收集、去重替换与混杂校验还原 @smoke', async ({
  app,
  page,
}, info) => {
  test.setTimeout(120000);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-parts-dedupe-'));
  const copyText = (text: string) =>
    app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
  try {
    // 1. 粘贴快捷键保留路径、密码、搜索及其他页面的普通文本粘贴
    await sidebar(page, '工具').click();
    await zipCard(page).getByRole('button', { name: 'ZIP 文本归档', exact: true }).click();
    await page.getByRole('tab', { name: '剪贴板还原', exact: true }).click();
    for (const [label, text] of [
      ['输出位置', '/example/output'],
      ['归档密码', 'fixture-password'],
    ]) {
      await copyText(text);
      const input = page.getByLabel(label, { exact: true });
      await input.focus();
      await page.keyboard.press(pasteShortcut);
      await expect(input).toHaveValue(text);
    }
    await page.getByLabel('输出位置', { exact: true }).fill('');
    await page.getByLabel('归档密码', { exact: true }).fill('');
    await page.getByRole('tab', { name: '归档文件', exact: true }).click();
    await page.getByRole('button', { name: '全局搜索', exact: true }).click();
    await copyText('search text');
    await page.getByLabel('搜索工作台内容').focus();
    await page.keyboard.press(pasteShortcut);
    await expect(page.getByLabel('搜索工作台内容')).toHaveValue('search text');
    await page.keyboard.press('Escape');
    await sidebar(page, '工作台').click();
    await copyText('new task');
    await page.getByLabel('快速新增任务').focus();
    await page.keyboard.press(pasteShortcut);
    await expect(page.getByLabel('快速新增任务')).toHaveValue('new task');
    await page.getByLabel('快速新增任务').fill('');
    const initialZip = await zipState(page);
    expect(initialZip.parts).toHaveLength(0);
    expect(initialZip.error).toBe('');
    expect(initialZip.operation).toBe('');

    // 2. 10 个分片乱序收集，重复项自动跳过并保留原片，收齐后可直接还原
    const source = path.join(root, 'sample.bin');
    const content = randomBytes(7_000_000);
    await fs.writeFile(source, content);
    const partsDirectory = await encryptPath(source, 'test', root, 1);
    const names = (await fs.readdir(partsDirectory)).sort();
    expect(names).toHaveLength(10);
    const copyPart = async (index: number) =>
      copyText(await fs.readFile(path.join(partsDirectory, names[index]), 'utf8'));
    const add = async () => {
      await page.getByRole('button', { name: '从剪贴板加入', exact: true }).click();
      await zipIdle(page);
    };
    const pasteTarget = page.getByRole('textbox', { name: '粘贴分片区域' });
    const paste = async () => {
      await expect(pasteTarget).toHaveAttribute('aria-disabled', 'false');
      await page.keyboard.press(pasteShortcut);
      await zipIdle(page);
      await expect(pasteTarget).toHaveAttribute('aria-disabled', 'false');
    };

    await sidebar(page, '工具').click();
    await zipCard(page).getByRole('button', { name: 'ZIP 文本归档', exact: true }).click();
    await page.getByRole('tab', { name: '剪贴板还原', exact: true }).click();
    await expect(pasteTarget).toBeFocused();
    await copyPart(0);
    await paste();
    expect((await zipState(page)).parts).toHaveLength(1);
    expect((await zipState(page)).notice).toBe('');
    await expect(pasteTarget).toBeFocused();
    const first = (await zipState(page)).parts;
    const preview = page.locator('.tool-part code').first();
    await expect(preview).toHaveText(`${first[0].preview}…`);
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((theme) => window.desktop.mutate({ type: 'settings', theme }), theme);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      for (const width of [1800, 850]) {
        await page.setViewportSize({ width, height: 900 });
        await preview.scrollIntoViewIfNeeded();
        const bounds = await preview.evaluate((element) => ({
          width: element.clientWidth,
          contentWidth: element.scrollWidth,
          right: element.getBoundingClientRect().right,
        }));
        expect(bounds.width).toBeGreaterThan(0);
        expect(bounds.contentWidth).toBeGreaterThan(bounds.width);
        const replace = page.getByRole('button', { name: '替换第 1 片', exact: true });
        const remove = page.getByRole('button', { name: '移除第 1 片', exact: true });
        await expect(replace).toBeInViewport();
        await expect(remove).toBeInViewport();
        expect((await replace.boundingBox())!.x - bounds.right).toBeLessThan(20);
        expect((await replace.boundingBox())!.x).toBeGreaterThan(bounds.right);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        await page.screenshot({ path: info.outputPath(`part-preview-${theme}-${width}.png`) });
      }
    }
    await page.getByRole('button', { name: '替换第 1 片', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: '移除第 1 片', exact: true })).toBeFocused();
    await pasteTarget.focus();
    await paste();
    expect((await zipState(page)).parts).toEqual(first);
    expect((await zipState(page)).error).toBe('');
    await expect(
      page.getByRole('status').filter({ hasText: '第 1 / 10 片已存在，已自动跳过，保留原分片。' }),
    ).toBeVisible();
    await expect(page.locator('.tool-part')).toHaveCount(1);

    await copyPart(1);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.paste());
    await expect.poll(async () => (await zipState(page)).parts.length).toBe(2);
    await zipIdle(page);
    const pair = (await zipState(page)).parts;
    await copyPart(0);
    await page.getByRole('button', { name: '替换第 2 片', exact: true }).click();
    await zipIdle(page);
    expect((await zipState(page)).parts).toEqual(pair);
    expect((await zipState(page)).error).toBe('');
    // An explicit replacement of the same slot must still work, including repairing a bad copy.
    await page.getByRole('button', { name: '替换第 1 片', exact: true }).click();
    await zipIdle(page);
    expect((await zipState(page)).parts.find((part) => part.index === 1)?.id).not.toBe(first[0].id);
    expect((await zipState(page)).parts).toHaveLength(2);
    for (let index = 9; index >= 2; index--) {
      await copyPart(index);
      await paste();
    }
    const complete = (await zipState(page)).parts;
    await page.getByLabel('输出位置', { exact: true }).fill(root);
    await page.getByLabel('归档密码', { exact: true }).fill('test');
    await expect(page.getByRole('button', { name: '开始还原', exact: true })).toBeEnabled();
    await add();
    expect((await zipState(page)).parts).toEqual(complete);
    expect((await zipState(page)).partsReady).toBe(true);
    await expect(page.getByRole('button', { name: '开始还原', exact: true })).toBeEnabled();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('duplicate-skipped.png') });
    expect((await pasteTarget.textContent())!.length).toBeLessThan(100);

    // A matching index from a different archive remains a mixed-archive error, not a duplicate.
    await copyText(await fs.readFile('tests/fixtures/zip-text/legacy-part.txt', 'utf8'));
    await add();
    const mixed = await zipState(page);
    expect(mixed.parts).toHaveLength(11);
    expect(mixed.partsReady).toBe(false);
    expect(mixed.partsDescription).toContain('不同归档');
    const extra = mixed.parts.find((part) => !complete.some((old) => old.id === part.id))!;
    await page.evaluate(
      (id) => window.desktop.tools.command('zip-text', { type: 'paste.remove', id }),
      extra.id,
    );
    await zipIdle(page);
    await page.getByRole('button', { name: '开始还原', exact: true }).click();
    await zipIdle(page);
    expect((await zipState(page)).error).toBe('');
    expect(checksum(await fs.readFile(path.join(root, 'restored', 'sample.bin')))).toBe(
      checksum(content),
    );
  } finally {
    await zipIdle(page).catch(() => {});
    await resetZipSettings(page);
    await app.evaluate(({ clipboard }) => clipboard.clear()).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ZIP 文本归档：Git 提交筛选预览打包，以及关键字模糊筛选、单列分页、跨页批量选择与仅看已选 @smoke', async ({
  page,
}, info) => {
  test.setTimeout(120000);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-tools-git-'));
  const simpleSource = path.join(root, 'repository');
  const pagerSource = path.join(root, 'repo');
  await fs.mkdir(simpleSource);
  await fs.mkdir(pagerSource);

  const simpleGit = (...args: string[]) => execFileSync('git', ['-C', simpleSource, ...args]);
  simpleGit('init', '-b', 'main');
  simpleGit('config', 'user.name', 'UI Author');
  simpleGit('config', 'user.email', 'ui@example.invalid');
  await fs.writeFile(path.join(simpleSource, 'file.txt'), 'committed');
  simpleGit('add', '.');
  simpleGit('commit', '-m', '示例提交');
  await fs.writeFile(path.join(simpleSource, 'file.txt'), 'current content');

  const pagerGit = (...args: string[]) =>
    execFileSync('git', ['-C', pagerSource, ...args], { encoding: 'utf8' }).trim();
  pagerGit('init', '-b', 'main');
  pagerGit('config', 'user.name', 'Pager Author');
  pagerGit('config', 'user.email', 'pager@example.invalid');
  const shas: string[] = [];
  for (let i = 1; i <= 25; i++) {
    await fs.writeFile(path.join(pagerSource, `item-${i}.txt`), `value-${i}`);
    pagerGit('add', '.');
    const message =
      i === 4
        ? '整理归档配置\n\n补充外部工具加密备份恢复边界说明。'
        : i === 22
          ? '优化发布清单\n\n支持双平台校验摘要核对。'
          : `常规迭代提交 ${String(i).padStart(2, '0')}`;
    const stamp = `${1700000000 + i * 60} +0800`;
    execFileSync('git', ['-C', pagerSource, 'commit', '-m', message], {
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp },
    });
    shas.push(pagerGit('rev-parse', 'HEAD'));
  }
  const bodyHitSha = shas[3]; // i === 4
  const secondHitSha = shas[21]; // i === 22

  try {
    // Part A: Git 提交筛选预览并打包当前磁盘文件
    await sidebar(page, '工具').click();
    await zipCard(page).getByRole('button', { name: 'ZIP 文本归档', exact: true }).click();
    await page.getByRole('tab', { name: 'Git 筛选归档', exact: true }).click();
    await page.getByLabel('Git 工作目录', { exact: true }).fill(simpleSource);
    await page.getByRole('button', { name: '读取分支' }).click();
    await zipIdle(page);
    await expectSelectValue(page.getByLabel('分支', { exact: true }), 'refs/heads/main');
    await page.getByLabel('作者', { exact: true }).fill('UI Author');
    await page.getByRole('button', { name: '应用筛选', exact: true }).click();
    await zipIdle(page);
    await page.getByRole('checkbox', { name: /示例提交/ }).check();
    await expect(page.getByRole('heading', { name: '将打包 1 个文件', exact: true })).toBeVisible();
    await page.getByLabel('设置归档密码', { exact: true }).fill('test');
    await page.getByLabel('再次输入密码', { exact: true }).fill('test');
    await page.screenshot({ path: info.outputPath('zip-git.png') });
    await page.getByRole('button', { name: '开始归档', exact: true }).click();
    await zipIdle(page);
    const packed = await zipState(page);
    expect(packed.error).toBe('');
    await page.evaluate(
      (source) =>
        window.desktop.tools.command('zip-text', {
          type: 'restore',
          settings: { source, outputDir: '', partSizeMB: 50 },
          password: 'test',
        }),
      packed.output,
    );
    await zipIdle(page);
    const restored = await zipState(page);
    expect(restored.error).toBe('');
    expect(await fs.readFile(path.join(restored.output, 'repository', 'file.txt'), 'utf8')).toBe(
      'current content',
    );

    // Part A2: Git 筛选免密码直接导出文件，自动编号不覆盖并保留已选提交
    await page.getByRole('radio', { name: '直接导出文件', exact: true }).locator('..').click();
    await expect(page.getByRole('heading', { name: '将导出 1 个文件', exact: true })).toBeVisible();
    await expect(page.getByLabel('每个 TXT 大小上限', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('设置归档密码', { exact: true })).toHaveCount(0);
    await expect(page.locator('#zip-output-hint')).toContainText('repository-export');
    const exportButton = page.getByRole('button', { name: '导出文件', exact: true });
    await expect(exportButton).toBeEnabled();
    await page.screenshot({ path: info.outputPath('zip-git-direct-export.png') });
    await exportButton.click();
    await zipIdle(page);
    const firstExport = await zipState(page);
    expect(firstExport.error).toBe('');
    expect(path.basename(firstExport.output)).toBe('repository-export');
    expect(await fs.readFile(path.join(firstExport.output, 'file.txt'), 'utf8')).toBe(
      'current content',
    );
    await fs.writeFile(path.join(firstExport.output, 'keep.txt'), 'existing');
    await exportButton.click();
    await zipIdle(page);
    const secondExport = await zipState(page);
    expect(secondExport.error).toBe('');
    expect(path.basename(secondExport.output)).toBe('repository-export (2)');
    expect(await fs.readFile(path.join(firstExport.output, 'keep.txt'), 'utf8')).toBe('existing');
    expect(await fs.readFile(path.join(secondExport.output, 'file.txt'), 'utf8')).toBe(
      'current content',
    );
    await page.getByRole('radio', { name: '加密 TXT 分片', exact: true }).locator('..').click();
    await expect(page.getByRole('heading', { name: '将打包 1 个文件', exact: true })).toBeVisible();
    await expect(page.getByLabel('设置归档密码', { exact: true })).toBeVisible();

    // Part B: Git 提交关键字模糊筛选、单列分页、跨页批量选择与仅看已选
    await page.getByLabel('作者', { exact: true }).fill('');
    await page.getByLabel('Git 工作目录', { exact: true }).fill(pagerSource);
    await page.getByRole('button', { name: '读取分支', exact: true }).click();
    await zipIdle(page);

    await page.getByRole('button', { name: '应用筛选', exact: true }).click();
    await zipIdle(page);

    // 1. Verify single-column vertical layout and default 20/page pagination
    const rows = page.locator('.tool-commit-row');
    await expect(rows).toHaveCount(20);
    await expect(page.getByText('第 1-20 项，共 25 条')).toBeVisible();
    const firstThreeBoxes = await rows.evaluateAll((elements) =>
      elements.slice(0, 3).map((el) => {
        const rect = el.getBoundingClientRect();
        return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width) };
      }),
    );
    expect(firstThreeBoxes[0].x).toBe(firstThreeBoxes[1].x);
    expect(firstThreeBoxes[1].x).toBe(firstThreeBoxes[2].x);
    expect(firstThreeBoxes[1].y).toBeGreaterThan(firstThreeBoxes[0].y);
    expect(firstThreeBoxes[2].y).toBeGreaterThan(firstThreeBoxes[1].y);

    // Flip to page 2 and verify 5 remaining commits
    await page.locator('.tool-commits-pagination .ant-pagination-item-2').click();
    await expect(rows).toHaveCount(5);
    await expect(page.getByText('第 21-25 项，共 25 条')).toBeVisible();
    expect((await zipState(page)).commits).toHaveLength(5);

    // Select current page (5 items), then select all filtered (25 items)
    await page.getByRole('button', { name: '全选本页', exact: true }).click();
    await expect(page.locator('.tool-selection-summary')).toContainText('已选 5 项');
    await page.getByRole('button', { name: '反选本页', exact: true }).click();
    await expect(page.locator('.tool-selection-summary')).toContainText('已选 0 项');
    await page.getByRole('button', { name: '全选全部筛选结果（共 25 项）', exact: true }).click();
    await expect(page.locator('.tool-selection-summary')).toContainText('已选 25 项');
    await zipIdle(page);
    await page.getByRole('button', { name: '清空', exact: true }).click();
    await expect(page.locator('.tool-selection-summary')).toContainText('已选 0 项');

    // 2. Fuzzy multi-keyword filter (subject + body AND) via Enter key + highlight & body excerpt
    const keywordInput = page.getByLabel('提交关键字', { exact: true });
    await keywordInput.fill('归档 加密备份');
    await keywordInput.press('Enter');
    await zipIdle(page);
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('.tool-commit-subject mark')).toHaveText('归档');
    await expect(rows.first().locator('.tool-commit-excerpt')).toContainText('加密备份');
    await expect(rows.first().locator('.tool-commit-excerpt mark')).toHaveText('加密备份');
    await rows.first().getByRole('checkbox').check();
    await expect(page.getByRole('heading', { name: '将打包 1 个文件', exact: true })).toBeVisible();
    await zipIdle(page);

    // 3. Re-filter by SHA prefix, verify cross-filter retention & "仅看已选" view
    await keywordInput.fill(secondHitSha.slice(0, 10));
    await keywordInput.press('Enter');
    await zipIdle(page);
    await expect(rows).toHaveCount(1);
    await expect(rows.first().locator('.tool-commit-sha mark')).toHaveText(
      secondHitSha.slice(0, 8),
    );
    await expect(page.locator('.tool-selection-summary')).toContainText(
      '已选 1 项（其中 1 项不在当前筛选结果内）',
    );
    await rows.first().getByRole('checkbox').check();
    await expect(page.getByRole('heading', { name: '将打包 2 个文件', exact: true })).toBeVisible();
    await zipIdle(page);

    await page.getByRole('button', { name: '仅看已选', exact: true }).click();
    await expect(rows).toHaveCount(2);
    await expect(page.locator('.tool-commit-outside-tag')).toHaveText('当前筛选外');
    await expect(rows.filter({ hasText: bodyHitSha.slice(0, 8) })).toBeVisible();

    // 4. Verify dark theme & narrow 850px viewport layout without horizontal overflow
    await page.getByRole('button', { name: '仅看已选', exact: true }).click();
    await keywordInput.fill('');
    await keywordInput.press('Enter');
    await zipIdle(page);
    await expect(rows).toHaveCount(20);
    await page.screenshot({ path: info.outputPath('zip-git-paginated-light.png') });
    await page.evaluate(() => window.desktop.mutate({ type: 'settings', theme: 'dark' }));
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.setViewportSize({ width: 850, height: 820 });
    await page.screenshot({ path: info.outputPath('zip-git-paginated-dark-narrow.png') });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );

    // 5. No-match empty state
    await keywordInput.fill('绝不存在的关键字xyz');
    await keywordInput.press('Enter');
    await zipIdle(page);
    await expect(rows).toHaveCount(0);
    await expect(page.getByText(/当前筛选条件下没有匹配的提交/)).toBeVisible();
  } finally {
    await zipIdle(page).catch(() => {});
    await resetZipSettings(page);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('内置效率工具：整张工具卡片可点击、收藏独立、键盘与减少动态效果及深浅窄窗口布局', async ({
  page,
}, info) => {
  await sidebar(page, '工具').click();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() =>
    window.desktop.mutate({ type: 'settings', theme: 'dark', reduceMotion: false }),
  );
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const enter = page.getByRole('button', { name: '配置对比', exact: true });
  const card = page.getByRole('article').filter({ has: enter });
  const padding = { x: 110, y: 22 };
  await card.hover({ position: padding });
  await expect(card).not.toHaveCSS('transform', 'none');
  await page.screenshot({ path: info.outputPath('tools-dark-hover.png') });
  await card.click({ position: padding });
  await expect(page.getByLabel('原始配置')).toBeVisible();
  await page.getByRole('button', { name: '工具', exact: true }).click();
  await card.getByRole('button', { name: '设为常用工具' }).click();
  await expect(card.getByRole('button', { name: '移出常用工具' })).toBeVisible();
  await page.setViewportSize({ width: 820, height: 650 });
  await page.evaluate(() =>
    window.desktop.mutate({ type: 'settings', theme: 'light', reduceMotion: true }),
  );
  await card.hover({ position: padding });
  await expect(page.locator('html')).toHaveAttribute('data-reduce-motion', 'true');
  await expect(card).toHaveCSS('transform', 'none');
  await page.screenshot({ path: info.outputPath('tools-light-narrow.png') });
  await enter.focus();
  await page.keyboard.press('Tab');
  await expect(card.getByRole('button', { name: '移出常用工具' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(enter).toBeFocused();
  await expect(card).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('原始配置')).toBeVisible();
  await page.evaluate(() =>
    window.desktop.mutate({ type: 'favorite.set', kind: 'tool', id: 'config-diff', pinned: false }),
  );

  // 新增工具布局支持深浅主题与窄窗口
  await page.getByRole('button', { name: '工具', exact: true }).click();
  await openBuiltinTool(page, '批量文本处理');
  for (const [theme, width] of [
    ['light', 1280],
    ['dark', 760],
  ] as const) {
    await page.setViewportSize({ width, height: 850 });
    await page.evaluate((theme) => window.desktop.mutate({ type: 'settings', theme }), theme);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(page.getByLabel('批量文本输入')).toBeVisible();
    await expect(page.getByLabel('批量文本输出')).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    ).toBe(false);
  }
});

test('内置效率工具：配置对比、数据格式、时间 Cron、批量文本与表格转换核心能力', async ({
  page,
}) => {
  await sidebar(page, '工具').click();

  await openBuiltinTool(page, '配置对比');
  await selectChoice(page.getByLabel('对比格式'), 'json');
  await page.getByLabel('原始配置').fill('{"b":2,"a":1}');
  await page.getByLabel('对比配置').fill('{"a":1,"b":3}');
  await page.getByRole('button', { name: '开始对比' }).click();
  await expect(page.getByText('新增 1 行，删除 1 行，相同 3 行')).toBeVisible();
  await page.getByText('左右分栏', { exact: true }).click();
  await expect(page.getByText('左侧内容', { exact: true })).toBeVisible();
  await page.getByText('统一视图', { exact: true }).click();

  await page.getByRole('button', { name: '工具', exact: true }).click();
  await openBuiltinTool(page, '数据格式助手');
  await selectChoice(page.getByLabel('JSON 操作'), 'query');
  await page.getByLabel('JSON 路径').fill('$.service.nodes[0].address');
  await page.getByLabel('JSON 输入').fill('{"service":{"nodes":[{"address":"127.0.0.1"}]}}');
  await page.getByRole('button', { name: '处理数据' }).click();
  await expect(page.getByLabel('JSON 输出')).toHaveValue('"127.0.0.1"');

  await page.getByRole('button', { name: '工具', exact: true }).click();
  await openBuiltinTool(page, '时间与 Cron');
  await page.getByLabel('时间戳或日期时间').fill('0');
  await page.getByRole('button', { name: '转换时间' }).click();
  await expect(page.getByText('1970-01-01T00:00:00.000Z')).toBeVisible();
  await page.getByLabel('Cron 表达式').fill('0 9 * * *');
  await page.getByRole('button', { name: '解释并预测' }).click();
  await expect(page.getByText('每天 09:00 执行')).toBeVisible();
  await expect(page.getByRole('list', { name: '未来执行时间' }).getByRole('listitem')).toHaveCount(
    5,
  );

  await page.getByRole('button', { name: '工具', exact: true }).click();
  await openBuiltinTool(page, '批量文本处理');
  await selectChoice(page.getByLabel('文本处理方式'), 'dedupe');
  await page.getByLabel('批量文本输入').fill('b\na\na');
  await page.getByRole('button', { name: '处理文本' }).click();
  await expect(page.getByLabel('批量文本输出')).toHaveValue('b\na');
  await expect(page.getByText('3 行 → 2 行；5 字符 → 3 字符')).toBeVisible();

  await page.getByRole('button', { name: '工具', exact: true }).click();
  await openBuiltinTool(page, '表格数据转换');
  const csv = 'name,note\n订单,"第一行\n第二行"';
  await page.getByLabel('表格数据输入').fill(csv);
  await page.getByRole('button', { name: '转换数据' }).click();
  await expect(page.getByText('1 行数据，2 列')).toBeVisible();
  const json = await page.getByLabel('表格数据输出').inputValue();
  expect(JSON.parse(json)).toEqual([{ name: '订单', note: '第一行\n第二行' }]);
  await selectChoice(page.getByLabel('表格转换方向'), 'json-csv');
  await page.getByLabel('表格数据输入').fill(json);
  await page.getByRole('button', { name: '转换数据' }).click();
  await expect(page.getByLabel('表格数据输出')).toHaveValue(csv);
});

test('目录对比与 Git：双目录内容 diff、导出补丁、Git 文件最后提交日期树、分支切换与响应式主题', async ({
  app,
  page,
}, info) => {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'cwb-e2e-dir-diff-'));
  const leftDir = path.join(work, 'left');
  const rightDir = path.join(work, 'right');
  const repoDir = path.join(work, 'repo');
  const exportDiffPath = info.outputPath('dir-diff.diff');
  const exportCsvPath = info.outputPath('git-dates.csv');

  try {
    // 1. 准备双目录对比样本
    await fs.mkdir(path.join(leftDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(rightDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(leftDir, 'src', 'service.ts'),
      'export const mode = "old";\nexport const keep = true;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(rightDir, 'src', 'service.ts'),
      'export const mode = "new";\nexport const keep = true;\n',
      'utf8',
    );
    await fs.writeFile(path.join(leftDir, 'only-left.txt'), 'removed line\n', 'utf8');
    await fs.writeFile(path.join(rightDir, 'only-right.txt'), 'added line\n', 'utf8');
    await fs.writeFile(path.join(leftDir, 'eol.txt'), 'line1\r\nline2\r\n', 'utf8');
    await fs.writeFile(path.join(rightDir, 'eol.txt'), 'line1\nline2\n', 'utf8');
    await fs.writeFile(path.join(leftDir, 'bin.dat'), Buffer.from([0, 1, 2]));
    await fs.writeFile(path.join(rightDir, 'bin.dat'), Buffer.from([0, 9, 2]));

    // 2. 准备临时 Git 仓库样本
    await fs.mkdir(path.join(repoDir, 'pkg'), { recursive: true });
    const gitExec = (args: string[], extraEnv: Record<string, string> = {}) =>
      execFileSync('git', ['-C', repoDir, ...args], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv },
        encoding: 'utf8',
      });
    gitExec(['init', '-b', 'main']);
    gitExec(['config', 'user.name', 'E2E Tester']);
    gitExec(['config', 'user.email', 'e2e@example.com']);
    await fs.writeFile(path.join(repoDir, 'README.md'), '# demo\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'pkg', 'index.ts'), 'export const a = 1;\n', 'utf8');
    gitExec(['add', '.']);
    gitExec(['commit', '-m', '首次提交'], {
      GIT_AUTHOR_DATE: '2024-02-01T08:00:00Z',
      GIT_COMMITTER_DATE: '2024-02-01T08:00:00Z',
    });
    await fs.writeFile(path.join(repoDir, 'pkg', 'index.ts'), 'export const a = 2;\n', 'utf8');
    gitExec(['add', 'pkg/index.ts']);
    gitExec(['commit', '-m', '更新模块'], {
      GIT_AUTHOR_DATE: '2024-06-10T09:30:00Z',
      GIT_COMMITTER_DATE: '2024-06-10T09:30:00Z',
    });
    gitExec(['checkout', '-b', 'feature/demo']);
    await fs.writeFile(path.join(repoDir, 'pkg', 'feature.ts'), 'export const f = 1;\n', 'utf8');
    gitExec(['add', 'pkg/feature.ts']);
    gitExec(['commit', '-m', '分支新增文件'], {
      GIT_AUTHOR_DATE: '2024-07-05T10:00:00Z',
      GIT_COMMITTER_DATE: '2024-07-05T10:00:00Z',
    });
    gitExec(['checkout', 'main']);
    await fs.writeFile(path.join(repoDir, 'pkg', 'index.ts'), 'export const a = 3;\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'untracked.txt'), 'draft\n', 'utf8');

    // 3. 在界面完成目录对比、统一/分栏切换、忽略换行符及导出 .diff
    await page.setViewportSize({ width: 1280, height: 850 });
    await sidebar(page, '工具').click();
    await openBuiltinTool(page, '目录对比与 Git');
    await page.getByLabel('基准目录（左）').fill(leftDir);
    await page.getByLabel('对比目录（右）').fill(rightDir);
    await page.getByRole('checkbox', { name: '忽略换行符差异（CRLF/LF）' }).check();
    await page.getByRole('button', { name: '开始对比' }).click();

    await expect(page.getByLabel('目录对比统计')).toContainText('新增 1');
    await expect(page.getByLabel('目录对比统计')).toContainText('修改 2');
    await expect(page.getByLabel('目录对比统计')).toContainText('删除 1');
    await expect(page.getByLabel('目录对比统计')).toContainText('一致 1');

    const treePane = page.getByLabel('差异文件树');
    await treePane.getByRole('button', { name: /service\.ts/ }).click();
    await expect(page.getByLabel('文件内容差异')).toContainText('export const mode = "old";');
    await expect(page.getByLabel('文件内容差异')).toContainText('export const mode = "new";');
    await page.getByText('左右分栏', { exact: true }).click();
    await expect(page.getByText('左侧内容', { exact: true })).toBeVisible();
    await page.getByText('统一视图', { exact: true }).click();

    await treePane.getByRole('button', { name: /bin\.dat/ }).click();
    await expect(page.getByText(/二进制文件不支持文本逐行对比/)).toBeVisible();

    await saveToFile(app, exportDiffPath);
    await page.getByRole('button', { name: /导出 \.diff 补丁/ }).click();
    await expect
      .poll(async () => fs.readFile(exportDiffPath, 'utf8').catch(() => ''))
      .toContain('diff --git a/src/service.ts b/src/service.ts');

    // 窄窗口返回文件树 & 深色主题无横向滚动条
    await page.setViewportSize({ width: 760, height: 850 });
    await page.evaluate(() => window.desktop.mutate({ type: 'settings', theme: 'dark' }));
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByRole('button', { name: '返回文件树' })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    ).toBe(false);
    await page.getByRole('button', { name: '返回文件树' }).click();
    await expect(treePane).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.evaluate(() => window.desktop.mutate({ type: 'settings', theme: 'light' }));

    // 4. 切换 Git 文件提交树，验证文件与文件夹提交日期、未提交徽标、切分支快照与导出 CSV
    await page.getByRole('tab', { name: 'Git 文件提交树' }).click();
    await page.getByLabel('Git 目录').fill(repoDir);
    await page.getByRole('button', { name: '扫描提交日期' }).click();

    const gitTreePane = page.getByLabel('Git 文件最后提交日期树');
    await expect(gitTreePane).toContainText('index.ts');
    await expect(gitTreePane).toContainText('更新模块');
    await expect(gitTreePane).toContainText('未提交修改');
    await expect(gitTreePane).toContainText('untracked.txt');
    await expect(gitTreePane).toContainText('未跟踪');

    // 切换分支查看快照
    await selectChoice(page.getByLabel('分支或引用'), 'refs/heads/feature/demo');
    await expect(page.getByText(/当前查看的是分支快照/)).toBeVisible();
    await expect(gitTreePane).toContainText('feature.ts');
    await expect(gitTreePane).not.toContainText('untracked.txt');

    await saveToFile(app, exportCsvPath);
    await page.getByRole('button', { name: /导出 CSV/ }).click();
    await expect
      .poll(async () => fs.readFile(exportCsvPath, 'utf8').catch(() => ''))
      .toContain('pkg/feature.ts');
  } finally {
    await page.setViewportSize({ width: 1280, height: 850 }).catch(() => {});
    await page
      .evaluate(() => window.desktop.mutate({ type: 'settings', theme: 'light' }))
      .catch(() => {});
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
});

test('外部工具沙箱：离线 iframe 权限与外观、文件与剪贴板限额、合集导入导出、官方样例与零外网隔离', async ({
  app,
  page,
}, info) => {
  test.setTimeout(120000);
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url!);
    res.end('unexpected');
  });
  try {
    // 1. 本地导入真实离线 iframe，权限、网络和外观受工作台控制
    const demoFile = info.outputPath('demo.cwbtool');
    await fs.mkdir(path.dirname(demoFile), { recursive: true });
    await fs.writeFile(
      demoFile,
      await toolFixture(
        {},
        `<!doctype html><html><body><h1>离线样例</h1><output></output><script>
  (async()=>{
   const sdk=window.cwbTool;
   await sdk.storage.set('welcome',42);
   const denied=await Promise.allSettled([sdk.clipboard.readText(),sdk.files.openText(),fetch('https://example.invalid/')]);
   document.querySelector('output').textContent=[typeof window.desktop,sdk.tool.id,await sdk.storage.get('welcome'),...denied.map(x=>x.status)].join(',');
  })();
 </script></body></html>`,
      ),
    );
    let preview = await importPackageDialog(app, page, demoFile);
    await expect(preview).toContainText('demo-tool');
    await expect(preview).toContainText('SHA-256');
    await preview.getByRole('button', { name: '确认安装' }).click();
    await page.getByRole('button', { name: '离线样例', exact: true }).click();
    const demoFrame = page.frameLocator('iframe[title="离线样例"]');
    await expect(demoFrame.locator('output')).toHaveText(
      'undefined,demo-tool,42,rejected,rejected,rejected',
    );
    await page.evaluate(() =>
      window.desktop.mutate({
        type: 'settings',
        theme: 'dark',
        highContrast: true,
        reduceTransparency: true,
        reduceMotion: true,
      }),
    );
    await expect(demoFrame.locator('html')).toHaveAttribute('data-cwb-theme', 'dark');
    await expect(demoFrame.locator('html')).toHaveAttribute('data-cwb-contrast', 'true');
    await expect(demoFrame.locator('html')).toHaveAttribute('data-cwb-motion', 'reduce');
    await page.evaluate(() =>
      window.desktop.mutate({
        type: 'settings',
        theme: 'light',
        highContrast: false,
        reduceMotion: false,
      }),
    );
    await expect(demoFrame.locator('html')).toHaveAttribute('data-cwb-theme', 'light');

    // 2. 经原生对话框读写文本和二进制，受控剪贴板可用，资料目录受保护，离开后会话失效
    const filePkg = info.outputPath('files.cwbtool');
    const inputFile = info.outputPath('输入.txt');
    const outputFile = info.outputPath('输出.txt');
    await fs.writeFile(inputFile, '工具数据');
    await fs.writeFile(
      filePkg,
      await toolFixture(
        {
          id: 'file-example',
          name: '文件示例',
          permissions: ['file-read', 'file-write', 'clipboard'],
        },
        '<output>文件接口</output>',
      ),
    );
    preview = await importPackageDialog(app, page, filePkg);
    await preview.getByRole('button', { name: '确认安装' }).click();
    await page.getByRole('button', { name: '文件示例', exact: true }).click();
    const fileFrame = page.frameLocator('iframe[title="文件示例"]');
    await expect(fileFrame.locator('output')).toBeVisible();
    await chooseFile(app, inputFile);
    await saveToFile(app, outputFile);
    const opened = await fileFrame.locator('output').evaluate(async () => {
      const { files, clipboard } = (window as ToolFrameWindow).cwbTool;
      const text = await files.openText({ extensions: ['txt'] });
      if (!text) throw Error('未选择文本文件');
      await clipboard.writeText(text.text);
      const saved = await files.saveText((await clipboard.readText()) + ' 保存', {
        name: '结果.txt',
      });
      return { text, saved };
    });
    expect(opened).toEqual({
      text: { name: '输入.txt', text: '工具数据' },
      saved: { name: '输出.txt' },
    });
    expect(await fs.readFile(outputFile, 'utf8')).toBe('工具数据 保存');
    await fs.writeFile(inputFile, Buffer.from([0, 255, 17]));
    await fileFrame.locator('output').evaluate(async () => {
      const { files } = (window as ToolFrameWindow).cwbTool;
      const data = await files.openBinary();
      if (!data) throw Error('未选择二进制文件');
      await files.saveBinary(data.bytes, { name: '结果.bin' });
    });
    expect(await fs.readFile(outputFile)).toEqual(Buffer.from([0, 255, 17]));
    const limit = 10 * 1024 ** 2;
    await fs.truncate(inputFile, limit);
    expect(
      await fileFrame.locator('output').evaluate(async () => {
        const { files } = (window as ToolFrameWindow).cwbTool;
        return (await files.openBinary())?.bytes.byteLength;
      }),
    ).toBe(limit);
    await fs.truncate(inputFile, limit + 1);
    const errors = await fileFrame.locator('output').evaluate(async (_, limit) => {
      const { files, clipboard } = (window as ToolFrameWindow).cwbTool;
      const failure = (task: Promise<unknown>) =>
        task.then(
          () => '',
          (e) => String(e),
        );
      return [
        await failure(files.openBinary()),
        await failure(files.saveBinary(new Uint8Array(limit + 1))),
        await failure(clipboard.writeText('文'.repeat(Math.floor(limit / 6) + 1))),
      ];
    }, limit);
    expect(errors[0]).toContain('10 MB');
    expect(errors[1]).toContain('10 MB');
    expect(errors[2]).toContain('5 MB');
    expect(await fs.readFile(outputFile)).toEqual(Buffer.from([0, 255, 17]));

    const protectedFile = path.join(
      await app.evaluate(({ app }) => app.getPath('userData')),
      'data',
      'CURRENT',
    );
    const original = await fs.readFile(protectedFile, 'utf8');
    await chooseFile(app, protectedFile);
    // A separate, disposable path checks that saving inside the data directory is also denied.
    const protectedOutput = path.join(path.dirname(protectedFile), 'tool-save-probe.txt');
    await saveToFile(app, protectedOutput);
    const blocked = await fileFrame.locator('output').evaluate(async () => {
      const { files } = (window as ToolFrameWindow).cwbTool;
      const failure = (task: Promise<unknown>) =>
        task.then(
          () => '',
          (e) => String(e),
        );
      return [await failure(files.openText()), await failure(files.saveText('不得写入'))];
    });
    for (const error of blocked) {
      expect(error).toContain('资料库以外');
      expect(error).not.toContain(path.dirname(protectedFile));
    }
    expect(await fs.readFile(protectedFile, 'utf8')).toBe(original);
    await expect(fs.stat(protectedOutput)).rejects.toMatchObject({ code: 'ENOENT' });
    const src = await page.locator('iframe[title="文件示例"]').getAttribute('src');
    await openToolsDirectory(page);
    await expect(page.locator('iframe[title="文件示例"]')).toHaveCount(0);
    await expect(
      page.evaluate(
        (token) => window.desktop.toolSdk.call(token, 'clipboard.readText', []),
        new URL(src!).searchParams.get('session')!,
      ),
    ).rejects.toThrow('会话');

    // 3. 导出内置工具和外部工具，混合合集跳过内置，卸载后可从合集恢复
    const samplePkg = info.outputPath('shared.cwbtool');
    const bundleFile = info.outputPath('tools.cwbtools');
    const builtinFile = info.outputPath('config-diff.cwbtool');
    await fs.writeFile(samplePkg, await toolFixture({ id: 'share-test', name: '可分享工具' }));
    preview = await importPackageDialog(app, page, samplePkg);
    await preview.getByRole('button', { name: '确认安装' }).click();
    const article = page
      .getByRole('article')
      .filter({ has: page.getByRole('button', { name: '可分享工具', exact: true }) });
    await article.getByRole('button', { name: '设为常用工具' }).click();
    await expect(article.getByRole('button', { name: '移出常用工具' })).toBeVisible();
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await page.getByRole('button', { name: '打开常用工具 可分享工具' }).click();
    await expect(page.frameLocator('iframe[title="可分享工具"]').locator('h1')).toBeVisible();
    await openToolsDirectory(page);
    await saveToFile(app, builtinFile);
    await page.getByRole('button', { name: '配置对比更多操作' }).click();
    await page.getByRole('menuitem', { name: '导出工具包' }).click();
    await expect
      .poll(async () =>
        fs
          .stat(builtinFile)
          .then((f) => f.size)
          .catch(() => 0),
      )
      .toBeGreaterThan(1024);
    await chooseFile(app, builtinFile);
    await page.getByRole('button', { name: '导入工具', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('已内置');
    await page.getByRole('button', { name: '批量导出', exact: true }).click();
    await page.getByRole('checkbox', { name: '导出 可分享工具' }).check();
    await page.getByRole('checkbox', { name: '导出 配置对比' }).check();
    await saveToFile(app, bundleFile);
    await page.getByRole('button', { name: /导出合集/ }).click();
    await expect
      .poll(() =>
        fs
          .stat(bundleFile)
          .then((f) => f.size)
          .catch(() => 0),
      )
      .toBeGreaterThan(1024);
    await article.getByRole('button', { name: '可分享工具更多操作' }).click();
    await page.getByRole('menuitem', { name: '卸载' }).click();
    await page.getByRole('button', { name: '确认卸载' }).click();
    await expect(article).toHaveCount(0);
    expect(
      (await page.evaluate(() => window.desktop.snapshot())).favorites.some(
        (f) => f.id === 'share-test',
      ),
    ).toBe(false);
    await chooseFile(app, bundleFile);
    await page.getByRole('button', { name: '导入工具', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '导入工具合集' });
    await expect(dialog).toContainText('已内置，跳过');
    await dialog.getByRole('button', { name: /安装所选工具/ }).click();
    await expect(article).toBeVisible();

    // 4. 官方两款样例可离线导入并运行 ES 模块与浏览器 Worker
    for (const [id, title] of [
      ['jwt-codec', '编解码与 JWT 解析'],
      ['regex-tester', '正则调试器'],
    ]) {
      const samplePreview = await importPackageDialog(
        app,
        page,
        path.resolve('marketplace/packages/' + id + '-1.1.0.cwbtool'),
      );
      await samplePreview.getByRole('button', { name: '确认安装' }).click();
      await page.getByRole('button', { name: title, exact: true }).click();
      const frame = page.frameLocator('iframe[title="' + title + '"]');
      if (id === 'jwt-codec') {
        await frame.getByLabel('待处理文本').fill('e30.eyJleHAiOjF9.sig');
        await frame.getByRole('button', { name: '解析 JWT' }).click();
        await expect(frame.getByRole('status')).toContainText('已过期');
        await expect(frame.getByLabel('输出结果')).toHaveValue(/"exp": 1/);
      } else {
        await frame.getByLabel('正则表达式', { exact: true }).fill('([a-z]+)=(\\d+)');
        await frame.getByLabel('测试文本').fill('a=1 b=2');
        await expect(frame.locator('mark')).toHaveCount(2);
        await frame.getByLabel('替换为').fill('$2');
        await expect(frame.getByLabel('替换预览')).toHaveValue('1 2');
      }
    }

    // 5. 真实 HTTP 监听端收不到工具页面及无头动作的外链资源、请求和导航
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error();
    const origin = 'http://127.0.0.1:' + address.port;
    const target = info.outputPath('network.cwbtool');
    const action = {
      name: 'check',
      title: '离线检查',
      description: '本地回环测试',
      mode: 'headless',
      effect: 'read',
      inputSchema: { type: 'object' },
    };
    const probe =
      'async function check(){' +
      'const attempts=await Promise.allSettled([fetch("' +
      origin +
      '/fetch"),import("' +
      origin +
      '/module.js")]);' +
      'return attempts.map(a=>a.status).join(",")+","+typeof RTCPeerConnection+","+typeof window.desktop;}';
    const html =
      '<output></output><script>window.blocked=new Set();window.addEventListener("securitypolicyviolation",e=>window.blocked.add(e.effectiveDirective));' +
      probe +
      '</script>' +
      '<script src="' +
      origin +
      '/script.js"></script><link rel="stylesheet" href="' +
      origin +
      '/css"><img src="' +
      origin +
      '/image">' +
      '<script type="module">import {local} from "./local.js";const result=await check();' +
      'document.querySelector("output").textContent=local+","+result;</script>' +
      '<a href="' +
      origin +
      '/navigation">外链</a>';
    await fs.writeFile(
      target,
      await toolFixture({ id: 'network-test', name: '离线检查', actions: [action] }, html, [
        ['dist/actions.js', probe + ';export default {check}'],
        ['dist/local.js', 'export const local="local";'],
      ]),
    );
    preview = await importPackageDialog(app, page, target);
    await preview.getByRole('button', { name: '确认安装' }).click();
    await page.getByRole('button', { name: '离线检查', exact: true }).click();
    const netFrame = page.frameLocator('iframe[title="离线检查"]');
    await expect(netFrame.locator('output')).toHaveText('local,rejected,rejected,undefined,undefined');
    await expect
      .poll(() =>
        netFrame
          .locator('output')
          .evaluate(() => Array.from((window as any).blocked as Set<string>)),
      )
      .toEqual(
        expect.arrayContaining(['connect-src', 'img-src', 'style-src-elem', 'script-src-elem']),
      );
    await netFrame.getByRole('link', { name: '外链' }).click();
    expect(
      await page.evaluate(() => window.desktop.actions.invoke('tool.network-test.check', {})),
    ).toEqual('rejected,rejected,undefined,undefined');
    expect(hits).toEqual([]);
    await expect(netFrame.locator('output')).toHaveText('local,rejected,rejected,undefined,undefined');
  } finally {
    if (server.listening) {
      server.close();
      server.closeAllConnections();
    }
    await cleanupMarketplace(page);
  }
});

test('工具目录和管理源适配窄窗口，键盘切换、弹窗 Esc 与焦点返回及高对比度联动', async ({
  app,
  page,
}, info) => {
  try {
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
  } finally {
    await app
      .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1380, 880))
      .catch(() => {});
    await cleanupMarketplace(page);
  }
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
  try {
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
    await chooseFile(app, path.resolve('marketplace/packages/jwt-codec-1.0.0.cwbtool'));
    const importer = page.getByRole('button', { name: '导入工具', exact: true });
    await importer.click();
    const dismiss = page.getByRole('button', { name: '关闭确认导入工具' });
    await expect(dismiss).toBeVisible();
    await nativeClick(app, dismiss, addon);
    await expect(dismiss).toHaveCount(0);
    await expect(importer).toBeFocused();
  } finally {
    await app
      .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1380, 880))
      .catch(() => {});
  }
});

test('外部工具集成：Git 广场离线互调与确认建档、五款内置导出包契约校验及文档三文件构建', async ({
  app,
  page,
}, info) => {
  test.setTimeout(120000);
  let originalMainCwd: string | null = null;
  try {
    // 1. 从 Git 广场安装两款工具，移除仓库后可无头执行、带参互调并确认建档
    const root = info.outputPath('repository');
    const repoUrl = await bareMarketplace(root);
    await page.evaluate(
      (url) =>
        window.desktop.marketplace.saveSource({
          name: '离线实验室',
          repoUrl: url,
          branch: 'main',
          subdir: 'catalog',
          enabled: true,
          transport: 'git-cli',
          authMode: 'none',
        }),
      repoUrl,
    );
    await openMarketplaceTab(page);
    for (const name of ['编解码与 JWT 解析', '正则调试器']) {
      const card = page.getByRole('article').filter({ hasText: name });
      await card.getByRole('button', { name: '安装', exact: true }).click();
      await page.getByRole('button', { name: '确认安装', exact: true }).click();
      await expect(card.getByRole('button', { name: '已安装', exact: true })).toBeDisabled();
    }
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await fs.rm(root, { recursive: true, force: true });
    const call = (id: string, input: Record<string, unknown>) =>
      invokeAction(page, 'tool.' + id, input);
    const token = 'e30.eyJleHAiOjF9.test-signature';
    expect(await call('jwt-codec.decode-jwt', { token })).toMatchObject({
      payload: { exp: 1 },
      expired: true,
    });
    const pooled = () =>
      app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()
          .filter((w) => !w.isVisible())
          .map((w) => w.id),
      );
    const first = await pooled();
    expect(first.length).toBeGreaterThan(0);
    expect(await call('jwt-codec.decode-jwt', { token })).toMatchObject({ payload: { exp: 1 } });
    expect(await pooled()).toEqual(first);
    const regex = { pattern: '(\\w+)=(\\d+)', text: 'a=1 b=2' };
    expect(await call('regex-tester.match', regex)).toMatchObject([
      { value: 'a=1', groups: ['a', '1'] },
      { value: 'b=2' },
    ]);
    const open = () => call('jwt-codec.open', { input: token, mode: 'jwt' });
    const codec = page.frameLocator('iframe[title="编解码与 JWT 解析"]');
    await open();
    await codec.getByRole('button', { name: /在数据格式助手中打开/ }).click();
    await expect(page.getByLabel('JSON 输入')).toHaveValue(/"exp": 1/);
    await open();
    await codec.getByRole('button', { name: /对比两份/ }).click();
    await codec.getByLabel('第二份 JWT 或 Payload').fill('{"exp":2}');
    await codec.getByRole('button', { name: '打开配置对比', exact: true }).click();
    await expect(page.getByLabel('原始配置')).toHaveValue(/"exp": 1/);
    await expect(page.getByLabel('对比配置')).toHaveValue(/"exp": 2/);
    const beforeDocIds = await page.evaluate(async () =>
      (await window.desktop.snapshot()).documents.map((d) => d.id),
    );
    await open();
    await codec.getByRole('button', { name: /保存排查笔记/ }).click();
    const prompt = page.getByRole('dialog', { name: '确认创建技术文档' });
    await expect(prompt).toContainText('编解码与 JWT 解析');
    await expect(prompt).not.toContainText('test-signature');
    const toolFrame = page.locator('iframe[title="编解码与 JWT 解析"]');
    await expect(toolFrame).toHaveCSS('pointer-events', 'none');
    await prompt.getByRole('button', { name: '确认创建', exact: true }).click();
    await expect(prompt).toBeHidden();
    await expect(toolFrame).toHaveCSS('pointer-events', 'auto');
    await expect
      .poll(() => page.evaluate(async () => (await window.desktop.snapshot()).documents.length))
      .toBe(beforeDocIds.length + 1);
    await expect(codec.getByRole('status')).toContainText('已保存');
    const saved = await page.evaluate(async (existingIds) => {
      const api = window.desktop;
      const created = (await api.snapshot()).documents.find((d) => !existingIds.includes(d.id))!;
      return api.document(created.id);
    }, beforeDocIds);
    expect(saved.title).toContain('JWT');
    expect(saved.markdown).toContain('"exp": 1');
    expect(saved.markdown).not.toContain('test-signature');
    const match = page.frameLocator('iframe[title="正则调试器"]');
    await call('regex-tester.open', regex);
    await match.getByRole('button', { name: /批量文本处理/ }).click();
    await expect(page.getByLabel('批量文本输入')).toHaveValue('a=1\nb=2');
    await call('regex-tester.open', regex);
    await match.getByRole('button', { name: /表格数据转换/ }).click();
    await expect(page.getByLabel('表格数据输入')).toHaveValue(/a=1.*b=2/s);

    // 2. 五个内置导出包的动作契约与运行版本一致，以新 ID 安装验证页面与无头代码均可离线独立运行
    if (process.env.CWB_TEST_EXECUTABLE) {
      originalMainCwd = await app.evaluate(() => process.cwd());
      const paths = await app.evaluate(({ app }) => {
        // Export from the installed app with no source tree in the working directory.
        process.chdir(app.getPath('userData'));
        return { packaged: app.isPackaged, root: app.getAppPath(), cwd: process.cwd() };
      });
      expect(paths.packaged).toBe(true);
      expect(path.basename(paths.root)).toBe('app.asar');
      expect(paths.cwd.startsWith(process.cwd() + path.sep)).toBe(false);
    }
    const allFile = info.outputPath('all.cwbtools');
    await fs.mkdir(path.dirname(allFile), { recursive: true });
    await saveToFile(app, allFile);
    const ids = ['config-diff', 'data-format', 'table-data', 'text-transform', 'time-cron'];
    const current = await page.evaluate(async (ids) => {
      await window.desktop.marketplace.export(ids, true);
      return window.desktop.actions.list({ provider: 'builtin-tool' });
    }, ids);
    const entries = await inspectBundle(
      await fs.readFile(allFile),
      await page.evaluate(async () => (await window.desktop.marketplace.state()).appVersion),
    );
    expect(entries).toHaveLength(5);
    for (const entry of entries) {
      expect(entry.error).toBeUndefined();
      const pkg = await inspectToolPackage(entry.bytes!);
      const original = pkg.manifest.id;
      const single = info.outputPath(original + '.cwbtool');
      await saveToFile(app, single);
      expect(
        await page.evaluate((id) => window.desktop.marketplace.export([id], false), original),
      ).toBe(true);
      expect((await fs.readFile(single)).equals(pkg.bytes)).toBe(true);
      const actions = current
        .filter((item) => item.providerId === original)
        .map(({ id, providerId, requiredPermission, provider, ...rest }) => rest);
      expect(actions).toHaveLength(2);
      expect(pkg.manifest.actions).toEqual(actions);
      expect(pkg.files.has('dist/actions.js')).toBe(true);
      expect(pkg.files.get('dist/tool.js')?.toString()).not.toContain('window.desktop');
      const portableId = 'portable-' + original;
      pkg.files.set(
        'manifest.json',
        Buffer.from(JSON.stringify({ ...pkg.manifest, id: portableId })),
      );
      const filename = info.outputPath(portableId + '.cwbtool');
      await fs.writeFile(filename, await makeZip(pkg.files));
      await chooseFile(app, filename);
      const result = await page.evaluate(async (id) => {
        const api = window.desktop.marketplace;
        const preview = await api.prepareImport();
        return api.install(preview!.token, [id]);
      }, portableId);
      expect(result[0].error).toBeUndefined();
      const input =
        original === 'config-diff'
          ? { left: 'a', right: 'b' }
          : { input: original === 'data-format' ? '{}' : '123' };
      const headless = actions.find((a) => a.mode === 'headless')!.name;
      await page.evaluate(
        async ({ id, input, headless }) => {
          const actions = window.desktop.actions;
          await actions.invoke('tool.' + id + '.' + headless, input);
          await actions.invoke('tool.' + id + '.open', input);
        },
        { id: portableId, input, headless },
      );
      const frame = page.frameLocator('iframe[title="' + pkg.manifest.name + '"]');
      await expect(
        frame.getByRole('heading', { name: pkg.manifest.name, exact: true }),
      ).toBeVisible();
      await expect(frame.locator('textarea,input').filter({ visible: true }).first()).toBeVisible();
    }

    // 3. 按接入文档创建独立目录，构建后离线导入，页面和无头动作计算结果一致
    const documentation = await fs.readFile('docs/tools.md', 'utf8');
    const example = documentation
      .split('### 用三个文件发布第一个工具')[1]
      .split('### 包格式与安装')[0];
    const customRoot = info.outputPath('custom-market');
    await fs.mkdir(path.join(customRoot, 'tools/line-count/dist'), { recursive: true });
    const files = { json: 'manifest.json', js: 'dist/actions.js', html: 'dist/index.html' };
    for (const [language, name] of Object.entries(files)) {
      const code = example.split('\x60\x60\x60' + language + '\n')[1].split('\x60\x60\x60')[0];
      await fs.writeFile(path.join(customRoot, 'tools/line-count', name), code);
    }
    for (const cmd of ['build', 'check'])
      execFileSync(process.execPath, ['scripts/marketplace.mjs', cmd, customRoot], {
        stdio: 'pipe',
      });
    const builtFile = path.join(customRoot, 'packages/line-count-1.0.0.cwbtool');
    await chooseFile(app, builtFile);
    await page.evaluate(async () => {
      const api = window.desktop.marketplace;
      const preview = await api.prepareImport();
      const [result] = await api.install(preview!.token, ['line-count']);
      if (result.error) throw Error(result.error);
    });
    await fs.rm(customRoot, { recursive: true, force: true });
    const callLineCount = (action: string) =>
      invokeAction(page, 'tool.line-count.' + action, { text: '甲\n乙' });
    expect(await callLineCount('count')).toBe(2);
    expect(await callLineCount('open')).toEqual({ opened: true });
    const lineFrame = page.frameLocator('iframe[title="统计行数"]');
    await expect(lineFrame.locator('output')).toHaveText('2 行');
    await lineFrame.getByLabel('输入文本').fill('甲\n\n乙');
    await expect(lineFrame.locator('output')).toHaveText('3 行');
  } finally {
    if (originalMainCwd) {
      await app.evaluate((_, dir) => process.chdir(dir), originalMainCwd).catch(() => {});
    }
    await cleanupMarketplace(page);
  }
});

test('工具源连接缓存与离线浏览、302 跳转去授权，以及私有源升级校验与锁定保护', async ({
  page,
}, info) => {
  test.setTimeout(120000);
  const servers: ReturnType<typeof createServer>[] = [];
  const trackServer = (srv: ReturnType<typeof createServer>) => {
    servers.push(srv);
    return srv;
  };
  try {
    // 1. 从回环源测试连接、缓存、安装与离线浏览，支持本地 Git 子目录
    const loopback = trackServer(
      createServer(async (req, res) => {
        if (
          ![
            '/registry.json',
            '/packages/jwt-codec-1.1.0.cwbtool',
            '/packages/regex-tester-1.1.0.cwbtool',
          ].includes(req.url!)
        ) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.end(await fs.readFile('marketplace' + req.url));
      }),
    );
    loopback.listen(0, '127.0.0.1');
    await once(loopback, 'listening');
    const loopbackAddr = loopback.address();
    if (!loopbackAddr || typeof loopbackAddr === 'string') throw Error();
    const loopbackUrl = 'http://127.0.0.1:' + loopbackAddr.port;

    await openMarketplaceTab(page);
    await page.getByRole('button', { name: '管理源' }).click();
    const dialog = page.getByRole('dialog', { name: '管理工具源' });
    await dialog.getByRole('button', { name: '新增工具源' }).click();
    await dialog.getByLabel('源名称').fill('本地测试源');
    await dialog.getByLabel('Git 仓库地址').fill(loopbackUrl);
    await dialog.getByRole('button', { name: '测试连接' }).click();
    await expect(dialog).toContainText('读取到 2 个工具');
    await dialog.getByRole('button', { name: '保存工具源' }).click();
    await expect(dialog.getByText('本地测试源', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    const jwtCard = page.getByRole('article').filter({ hasText: '编解码与 JWT 解析' });
    await jwtCard.getByRole('button', { name: '安装', exact: true }).click();
    const preview = page.getByRole('dialog', { name: '确认导入工具' });
    await expect(preview).toContainText('已核对索引');
    await preview.getByRole('button', { name: '确认安装' }).click();
    await expect(jwtCard.getByRole('button', { name: '已安装', exact: true })).toBeDisabled();
    loopback.close();
    loopback.closeAllConnections();
    await page.getByLabel('选择工具源').selectOption({ label: '本地测试源' });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await expect(page.getByText(/显示上次/)).toBeVisible();
    await expect(jwtCard).toBeVisible();
    await page.reload();
    await openMarketplaceTab(page);
    await expect(jwtCard).toBeVisible();
    const repoUrl = await bareMarketplace(info.outputPath('git'));
    const gitSource = await page.evaluate(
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
    expect(gitSource.lastError).toBeNull();
    expect(gitSource.registry?.tools).toHaveLength(2);
    const installedState = await page.evaluate(() => window.desktop.marketplace.state());
    expect(installedState.installed.find((t) => t.id === 'jwt-codec')).toMatchObject({
      id: 'jwt-codec',
      sourceName: '本地测试源',
    });
    await cleanupMarketplace(page);

    // 2. 实际 Electron GET 逐跳检查重定向，私有源授权不会转发给另一端口的下载服务
    const redirectToken = 'loopback-access-for-test-4942';
    const authorized: string[] = [];
    const anonymous: string[] = [];
    const download = trackServer(
      createServer(async (req, res) => {
        anonymous.push(req.headers.authorization ?? '');
        res.end(await fs.readFile('marketplace/packages/jwt-codec-1.1.0.cwbtool'));
      }),
    );
    download.listen(0, '127.0.0.1');
    await once(download, 'listening');
    const cdn = download.address();
    if (!cdn || typeof cdn === 'string') throw Error();
    const origin = trackServer(
      createServer(async (req, res) => {
        authorized.push(req.headers.authorization ?? '');
        if (req.url === '/registry.json') res.end(await fs.readFile('marketplace/registry.json'));
        else {
          res.writeHead(302, { location: 'http://127.0.0.1:' + cdn.port + '/signed' });
          res.end();
        }
      }),
    );
    origin.listen(0, '127.0.0.1');
    await once(origin, 'listening');
    const host = origin.address();
    if (!host || typeof host === 'string') throw Error();
    const verified = await page.evaluate(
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
      { repoUrl: 'http://127.0.0.1:' + host.port, token: redirectToken },
    );
    expect(verified).toBe(true);
    expect(authorized.length).toBeGreaterThan(1);
    expect(authorized.every((value) => value === 'Bearer ' + redirectToken)).toBe(true);
    expect(anonymous.length).toBeGreaterThan(0);
    expect(anonymous.every((value) => value === '')).toBe(true);

    // 3. 私有源不回显 Token，升级前校验索引，确认升级保留工具偏好，锁定后拒绝访问
    const privateToken = 'source-test-fixture-only-8142';
    const generate = async (version: string) =>
      inspectToolPackage(
        await toolFixture(
          { id: 'update-example', name: '升级样例', version },
          '<h1>' + version + '</h1>',
        ),
      );
    let pkg = await generate('1.0.0');
    let damaged = false;
    const requests: string[] = [];
    const privateServer = trackServer(
      createServer((req, res) => {
        requests.push(req.url!);
        if (req.headers.authorization !== 'Bearer ' + privateToken) {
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
      }),
    );
    privateServer.listen(0, '127.0.0.1');
    await once(privateServer, 'listening');
    const privateAddr = privateServer.address();
    if (!privateAddr || typeof privateAddr === 'string') throw Error();

    await ensurePasswordVaultUnlocked(page);
    const privateSource = await page.evaluate(
      (draft) => window.desktop.marketplace.saveSource(draft),
      {
        name: '私有测试源',
        repoUrl: 'http://127.0.0.1:' + privateAddr.port,
        subdir: '',
        branch: 'main',
        authMode: 'token',
        transport: 'https',
        enabled: true,
        token: privateToken,
      } as const,
    );
    expect(privateSource.lastError).toBeNull();
    expect(privateSource.hasToken).toBe(true);
    expect(JSON.stringify(privateSource)).not.toContain(privateToken);
    const count = requests.length;
    await page.reload();
    await openMarketplaceTab(page);
    const updateCard = page.getByRole('article').filter({ hasText: '升级样例' });
    await expect(updateCard).toBeVisible();
    expect(requests).toHaveLength(count);
    await updateCard.getByRole('button', { name: '安装', exact: true }).click();
    await page.getByRole('button', { name: '确认安装' }).click();
    await expect(updateCard.getByRole('button', { name: '已安装', exact: true })).toBeDisabled();
    await page.evaluate(async () => {
      const sdk = window.desktop.toolSdk;
      const s = await sdk.open('update-example');
      await sdk.call(s.token, 'storage.set', ['prefs', { indent: 2 }]);
      await sdk.close(s.token);
    });
    pkg = await generate('2.0.0');
    await page.getByLabel('选择工具源').selectOption({ label: '私有测试源' });
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    const updateButton = updateCard.getByRole('button', { name: '更新到 v2.0.0' });
    await expect(updateButton).toBeVisible();
    damaged = true;
    await updateButton.click();
    await expect(page.getByRole('alert')).toContainText('SHA-256');
    damaged = false;
    await updateButton.click();
    const upgradeDialog = page.getByRole('dialog', { name: '确认导入工具' });
    await expect(upgradeDialog).toContainText('v1.0.0 → v2.0.0');
    await upgradeDialog.getByRole('button', { name: '确认升级' }).click();
    await expect(updateCard.getByRole('button', { name: '已安装', exact: true })).toBeDisabled();
    expect(
      await page.evaluate(async () => {
        const sdk = window.desktop.toolSdk;
        const s = await sdk.open('update-example');
        const value = await sdk.call(s.token, 'storage.get', ['prefs']);
        await sdk.close(s.token);
        return value;
      }),
    ).toEqual({ indent: 2 });
    await page.evaluate(() => window.desktop.lockVault());
    const before = requests.length;
    await expect(
      page.evaluate((id) => window.desktop.marketplace.refreshSource(id), privateSource.id),
    ).rejects.toThrow('解锁');
    expect(requests).toHaveLength(before);
    expect(
      JSON.stringify(await page.evaluate(() => window.desktop.marketplace.state())),
    ).not.toContain(privateToken);
  } finally {
    for (const srv of servers) {
      if (srv.listening) {
        srv.close();
        srv.closeAllConnections();
      }
    }
    await cleanupMarketplace(page);
  }
});

test('外部工具动作总线：沙箱调用、切页保存、无头超时、调用链确认及升级卸载取消', async ({
  app,
  page,
}, info) => {
  test.setTimeout(120000);
  try {
    // 1. 沙箱仅列出获准动作，可调用内置计算并带参打开配置对比
    await installDirect(
      app,
      page,
      info.outputPath('caller.cwbtool'),
      await toolFixture(
        {
          id: 'caller-a',
          name: '动作样例',
          permissions: ['tool:data-format:process', 'tool:config-diff:open'],
        },
        '<output></output><button>对比</button><script>' +
          'const {actions}=window.cwbTool; (async()=>{' +
          "const actionsList=await actions.list();const text=await actions.invoke('tool.data-format.process',{operation:'minify',input:'{ \"k\": 2 }'});" +
          "document.querySelector('output').textContent=actionsList.map(a=>a.id).sort().join(',')+' '+text;" +
          "document.querySelector('button').onclick=()=>actions.invoke('tool.config-diff.open',{mode:'json',left:text,right:'{}'});" +
          '})();</script>',
      ),
    );
    await openToolsDirectory(page);
    await page.getByRole('button', { name: '动作样例', exact: true }).click();
    const callerFrame = page.frameLocator('iframe[title="动作样例"]');
    await expect(callerFrame.locator('output')).toHaveText(
      'tool.config-diff.open,tool.data-format.process {"k":2}',
    );
    await expect(
      callerFrame
        .locator('output')
        .evaluate(() =>
          (window as ToolFrameWindow).cwbTool.actions.invoke('tool.data-format.open', {}),
        ),
    ).rejects.toThrow('权限');
    await expect(
      callerFrame
        .locator('output')
        .evaluate(() => (window as ToolFrameWindow).cwbTool.storage.get('prefs')),
    ).rejects.toThrow('存储权限');
    expect(
      await invokeAction(page, 'tool.config-diff.compare', {
        left: 'shared\nbefore',
        right: 'shared\nafter',
      }),
    ).toMatchObject({ same: 1, removed: 1, added: 1 });
    await callerFrame.getByText('对比').click();
    await expect(page.getByLabel('原始配置')).toHaveValue('{"k":2}');
    await expect(page.getByLabel('对比配置')).toHaveValue('{}');

    // 2. 工作台带参打开五个工具前保存当前编辑
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    const quick = page.getByLabel('快速新增任务');
    await quick.fill('待保存的动作任务');
    await quick.press('Enter');
    await page.getByRole('button', { name: /^待保存的动作任务/ }).click();
    await page.getByLabel('任务标题', { exact: true }).fill('动作切页已保存');
    for (const [tool, label] of [
      ['time-cron', '时间戳或日期时间'],
      ['data-format', 'JSON 输入'],
      ['table-data', '表格数据输入'],
      ['text-transform', '批量文本输入'],
    ]) {
      expect(await invokeAction(page, 'tool.' + tool + '.open', { input: '123456' })).toEqual({
        opened: true,
      });
      await expect(page.getByLabel(label, { exact: true })).toHaveValue('123456');
    }
    await invokeAction(page, 'tool.config-diff.open', { left: '左侧' });
    await expect(page.getByLabel('原始配置')).toHaveValue('左侧');
    expect(
      await page.evaluate(async () =>
        (await window.desktop.snapshot()).tasks.some((t) => t.title === '动作切页已保存'),
      ),
    ).toBe(true);

    // 3. 外部无头动作在隐藏浏览器中执行，复用受控存储和内置动作，异常或死循环后销毁窗口
    await sidebar(page, '工作台').click();
    await installDirect(
      app,
      page,
      info.outputPath('sandbox.cwbtool'),
      await actionTool(
        'sandbox-test',
        '无头测试',
        ['tool:data-format:process', 'storage'],
        "async run({input},ctx){await ctx.storage.set('test',input);let offline=false;try{await fetch('https://example.invalid/');}catch{offline=true}" +
          "return {id:ctx.tool.id,desktop:typeof window.desktop,process:typeof process,offline,previous:await ctx.storage.get('test'),text:await ctx.invoke('tool.data-format.process',{input,operation:'minify'})};}," +
          "fail(){throw Error('样例错误')}, loop(){while(true){}}",
        ['run', 'fail', 'loop'],
      ),
    );
    await expect(page.getByLabel('快速新增任务')).toBeVisible();
    const windowsVisible = () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
    expect(await invokeAction(page, 'tool.sandbox-test.run', { input: '{ "a": 1 }' })).toEqual({
      id: 'sandbox-test',
      desktop: 'undefined',
      process: 'undefined',
      offline: true,
      previous: '{ "a": 1 }',
      text: '{"a":1}',
    });
    await expect(invokeAction(page, 'tool.sandbox-test.fail')).rejects.toThrow('样例错误');
    await expect.poll(windowsVisible).toHaveLength(1);
    const start = Date.now();
    const outcome = invokeAction(page, 'tool.sandbox-test.loop').catch((e) => String(e));
    await expect.poll(windowsVisible).toContain(false);
    await page.getByLabel('快速新增任务').fill('主窗口可用');
    expect(await outcome).toContain('超时');
    expect(Date.now() - start).toBeGreaterThanOrEqual(9500);
    await expect.poll(windowsVisible).toHaveLength(1);
    expect(await invokeAction(page, 'tool.sandbox-test.run', { input: '{}' })).toMatchObject({
      text: '{}',
    });
    await page.getByLabel('快速新增任务').fill('');

    // 4. 外部带参打开后传递原始调用链，接收方不能替调用方读取剪贴板
    await installDirect(
      app,
      page,
      info.outputPath('target.cwbtool'),
      await actionTool(
        'receiver',
        '接收方',
        ['clipboard'],
        '',
        [],
        '<h1></h1><output></output><script>const sdk=window.cwbTool;document.querySelector("h1").textContent=sdk.launch.get().input; sdk.launch.onLaunch(v=>document.querySelector("output").textContent=v.input);</script>',
      ),
    );
    await installDirect(
      app,
      page,
      info.outputPath('sender.cwbtool'),
      await actionTool(
        'sender',
        '发送方',
        ['tool:receiver:open'],
        '',
        [],
        "<button onclick=\"window.cwbTool.actions.invoke('tool.receiver.open',{input:'来自发送方'})\">发送</button>",
      ),
    );
    await invokeAction(page, 'tool.sender.open');
    await page.frameLocator('iframe[title="发送方"]').getByText('发送').click();
    const receiverFrame = page.frameLocator('iframe[title="接收方"]');
    await expect(receiverFrame.locator('h1')).toHaveText('来自发送方');
    await expect(receiverFrame.locator('output')).toHaveText('来自发送方');
    await expect(
      receiverFrame
        .locator('output')
        .evaluate(() => (window as ToolFrameWindow).cwbTool.clipboard.readText()),
    ).rejects.toThrow('权限');

    // 5. 权限不足时整条调用链被拒绝，获得授权后需用户逐次确认文档与任务创建
    const permissions = [
      'host:ledger:read',
      'host:tasks:read',
      'host:tasks:write',
      'host:documents:write',
      'host:search:read',
    ];
    await installDirect(
      app,
      page,
      info.outputPath('proxy.cwbtool'),
      await actionTool(
        'relay',
        '代办工具',
        permissions,
        'async forward({action,input},ctx){return {result:await ctx.invoke(action,input)}}',
        ['forward'],
      ),
    );
    const makeSender = (id: string, grants: string[]) =>
      actionTool(
        id,
        id === 'high' ? '授权来源' : '受限来源',
        ['tool:relay:forward', ...grants],
        'send(payload,ctx){return ctx.invoke("tool.relay.forward",payload)}',
        ['send'],
      );
    await installDirect(app, page, info.outputPath('low.cwbtool'), await makeSender('low', []));
    await installDirect(
      app,
      page,
      info.outputPath('high.cwbtool'),
      await makeSender('high', permissions),
    );
    await ensurePasswordVaultUnlocked(page);
    const systemId = await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '动作测试系统' })).createdId!;
      const environmentId = (
        await api.mutate({ type: 'environment.save', systemId, name: '生产' })
      ).createdId!;
      const id = (
        await api.mutate({
          type: 'account.save',
          name: '生产账号',
          environmentId,
          username: 'not-for-tools-username',
        })
      ).createdId!;
      for (const kind of ['password', 'privateKey', 'token'] as const)
        await api.saveSecret(id, kind, 'not-for-tools-' + kind);
      await api.lockVault();
      return systemId;
    });
    const send = (who: string, action: string, input: Record<string, unknown>) =>
      invokeAction(page, 'tool.' + who + '.send', { action: 'host.' + action, input });
    await expect(send('low', 'tasks.list', {})).rejects.toThrow('权限');
    await expect(send('low', 'tasks.create', { title: '无权限' })).rejects.toThrow('权限');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    const search = await send('high', 'search.query', { query: '生产' });
    const systems = await send('high', 'ledger.system-summary', { systemId });
    const tasks = await send('high', 'tasks.list', {});
    expect(JSON.stringify(systems)).toContain('生产账号');
    expect(JSON.stringify([search, systems, tasks])).not.toContain('not-for-tools');
    await page.getByRole('menuitem', { name: '知识库', exact: true }).click();
    const initialDocCount = await page.evaluate(
      async () => (await window.desktop.snapshot()).documents.length,
    );
    const draft = { title: '生产排障笔记', markdown: '检查配置项', systemId };
    const createDoc = () =>
      send('high', 'documents.create', draft).then(
        (value) => ({ value, error: '' }),
        (error) => ({ value: null, error: String(error) }),
      );
    const prompt = page.getByRole('dialog', { name: '确认创建技术文档' });
    const rejected = createDoc();
    await expect(prompt).toContainText(/授权来源.*代办工具.*创建技术文档/);
    await expect(prompt).toContainText('检查配置项');
    await expect(prompt).toContainText('动作测试系统');
    await prompt.getByRole('button', { name: '拒绝' }).click();
    expect((await rejected).error).toContain('取消');
    expect(
      await page.evaluate(async () => (await window.desktop.snapshot()).documents.length),
    ).toBe(initialDocCount);
    const approved = createDoc();
    await expect(prompt).toBeVisible();
    await page.screenshot({
      path: info.outputPath('create-document.png'),
      scale: 'css',
      animations: 'disabled',
    });
    await prompt.getByRole('button', { name: '确认创建', exact: true }).click();
    const result = await approved;
    expect(result.error).toBe('');
    expect(result.value).toMatchObject({ result: { id: expect.any(String) } });
    await expect(page.getByText('生产排障笔记', { exact: true }).first()).toBeVisible();
    const task = send('high', 'tasks.create', { title: '补充技术记录', systemId });
    await page
      .getByRole('dialog', { name: '确认创建任务' })
      .getByRole('button', { name: '确认创建', exact: true })
      .click();
    const created = (await task) as { result: { id: string } };
    await invokeAction(page, 'host.ui.navigate', { module: 'tasks', objectId: created.result.id });
    await expect(page.getByLabel('任务标题', { exact: true })).toHaveValue('补充技术记录');

    // 6. 工具升级及卸载时取消正在执行的旧版本调用，关闭隐藏窗口并刷新动作列表
    const lifecycleFile = info.outputPath('changes.cwbtool');
    const run = 'tool.lifecycle.run';
    const buildLifecycle = (version: string) =>
      toolFixture(
        { id: 'lifecycle', name: '生命周期', version, actions: [sampleAction('run')] },
        '<p>样例</p>',
        [
          [
            'dist/actions.js',
            'export default {run(){return new Promise(resolve=>setTimeout(()=>resolve({}),30000))}}',
          ],
        ],
      );
    const windowCount = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    await installDirect(app, page, lifecycleFile, await buildLifecycle('1.0.0'));
    for (const change of ['升级', '卸载']) {
      const pending = invokeAction(page, run).catch((err) => String(err));
      await expect.poll(windowCount).toBe(2);
      if (change === '升级') {
        await installDirect(app, page, lifecycleFile, await buildLifecycle('2.0.0'));
      } else {
        await page.evaluate(async () => {
          const api = window.desktop.marketplace;
          const tool = (await api.state()).installed.find((t) => t.id === 'lifecycle')!;
          await api.uninstall(tool.id, tool.packageHash);
        });
      }
      expect(await pending).toContain('取消');
      await expect.poll(windowCount).toBe(1);
      const actions = await page.evaluate(() =>
        window.desktop.actions.list({ providerId: 'lifecycle' }),
      );
      expect(actions.map((action) => action.id)).toEqual(change === '升级' ? [run] : []);
    }
  } finally {
    await cleanupMarketplace(page);
  }
});
});

isolatedTest('工具收藏、后台运行与退出保护、目录及剪贴板还原', async ({}, info) => {
  isolatedTest.setTimeout(120000);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-tools-ui-')));
  await fs.mkdir(path.join(root, 'data'));
  const env: Record<string, string> = {
    ...process.env,
    CLEVER_WORKBENCH_DATA_DIR: path.join(root, 'data'),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const source = path.join(root, '待归档');
  const restoreParent = path.join(root, '还原结果');
  await fs.mkdir(source);
  await fs.mkdir(restoreParent);
  const content = randomBytes(32_000_000);
  await fs.writeFile(path.join(source, '二进制.bin'), content);
  await fs.mkdir(path.join(source, '空目录'));
  await fs.writeFile(path.join(source, '说明.txt'), '示例文件');
  let app = await electron.launch({ args: ['.'], env });
  let page = await app.firstWindow();
  try {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await sidebar(page, '工具').click();
    await expect(page.getByRole('heading', { name: '工具', exact: true })).toBeVisible();
    await zipCard(page).getByRole('button', { name: '设为常用工具', exact: true }).click();
    await zipCard(page).getByRole('button', { name: 'ZIP 文本归档', exact: true }).click();
    await page.getByLabel('待归档文件或目录', { exact: true }).fill(source);
    await page.getByLabel('设置归档密码', { exact: true }).fill('归档-secret');
    await page.getByLabel('再次输入密码', { exact: true }).fill('归档-secret');
    await page.screenshot({ path: info.outputPath('zip-light.png') });
    await page.getByRole('button', { name: '开始归档', exact: true }).click();
    expect((await zipState(page)).busy).toBe(true);
    await app.evaluate(({ BrowserWindow, dialog }) => {
      const host = globalThis as typeof globalThis & { toolCloseMessage?: string };
      dialog.showMessageBox = (async (_window: unknown, options: { message: string }) => {
        host.toolCloseMessage = options.message;
        return { response: 0, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
      BrowserWindow.getAllWindows()[0].close();
    });
    await expect
      .poll(() =>
        app.evaluate(
          () => (globalThis as typeof globalThis & { toolCloseMessage?: string }).toolCloseMessage,
        ),
      )
      .toContain('工具任务尚未完成');
    await sidebar(page, '工作台').click();
    await expect(page.getByRole('heading', { name: '我的工作台' })).toBeVisible();
    await page.getByRole('button', { name: '打开常用工具 ZIP 文本归档', exact: true }).click();
    await zipIdle(page);
    const packed = await zipState(page);
    expect(packed.error).toBe('');
    await expect(page.getByRole('button', { name: '打开结果目录' })).toBeVisible();
    await expect(page.getByLabel('设置归档密码', { exact: true })).toHaveValue('');
    await page.getByRole('tab', { name: '目录还原', exact: true }).click();
    await page.getByLabel('文本分片目录', { exact: true }).fill(packed.output);
    const outputPreview = page.locator('#zip-output-hint code');
    await expect(outputPreview).toHaveText(path.join(packed.output, 'restored'));
    await page.getByLabel('输出位置', { exact: true }).fill(restoreParent);
    const previous = path.join(restoreParent, 'restored');
    const directoryResult = path.join(restoreParent, 'restored (2)');
    const pasteResult = path.join(restoreParent, 'restored (3)');
    await expect(outputPreview).toHaveText(previous);
    // Another writer takes the previewed name before the user starts the restore.
    await fs.mkdir(previous);
    await fs.writeFile(path.join(previous, '已有文件'), '保留');
    await page.getByLabel('归档密码', { exact: true }).fill('归档-secret');
    await page.getByRole('button', { name: '开始还原', exact: true }).click();
    await zipIdle(page);
    expect((await zipState(page)).error).toBe('');
    await expect(page.locator('.tool-result code')).toHaveText(directoryResult);
    expect(checksum(await fs.readFile(path.join(directoryResult, '待归档', '二进制.bin')))).toBe(
      checksum(content),
    );
    await page.getByRole('tab', { name: '剪贴板还原', exact: true }).click();
    const encoded = await fs.readFile(path.join(packed.output, 'part-000001.txt'), 'utf8');
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), ` \n${encoded}\n `);
    await page.getByRole('textbox', { name: '粘贴分片区域' }).focus();
    await page.keyboard.press(pasteShortcut);
    await page.keyboard.press(pasteShortcut);
    await zipIdle(page);
    expect((await zipState(page)).error).toBe('');
    expect((await zipState(page)).notice).toBe('');
    await expect(page.getByText(/已收齐 1 片/)).toBeVisible();
    await sidebar(page, '工作台').click();
    await page.getByRole('button', { name: '打开常用工具 ZIP 文本归档', exact: true }).click();
    await expect(page.getByText(/已收齐 1 片/)).toBeVisible();
    await expect(page.getByLabel('输出位置', { exact: true })).toHaveValue(restoreParent);
    await expect(outputPreview).toHaveText(pasteResult);
    await page.getByLabel('归档密码', { exact: true }).fill('wrong');
    await page.getByRole('button', { name: '开始还原', exact: true }).click();
    await zipIdle(page);
    expect((await zipState(page)).parts).toHaveLength(1);
    await expect(page.getByRole('alert')).toContainText('密码错误');
    await expect(fs.lstat(pasteResult)).rejects.toMatchObject({ code: 'ENOENT' });
    await page.getByLabel('归档密码', { exact: true }).fill('归档-secret');
    await page.getByRole('button', { name: '开始还原', exact: true }).click();
    await zipIdle(page);
    expect((await zipState(page)).error).toBe('');
    expect((await zipState(page)).parts).toHaveLength(0);
    await expect(page.locator('.tool-result code')).toHaveText(pasteResult);
    await page.getByRole('button', { name: '复制输出路径', exact: true }).click();
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toBe(pasteResult);
    expect(await fs.readFile(path.join(previous, '已有文件'), 'utf8')).toBe('保留');
    expect(checksum(await fs.readFile(path.join(pasteResult, '待归档', '二进制.bin')))).toBe(
      checksum(content),
    );
    await page.evaluate(() => window.desktop.mutate({ type: 'settings', theme: 'dark' }));
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect
      .poll(() =>
        page.locator('#zip-output').evaluate((input) => getComputedStyle(input).backgroundColor),
      )
      .toBe('rgb(28, 32, 38)');
    await page.setViewportSize({ width: 850, height: 740 });
    await expect(outputPreview).toHaveText(path.join(restoreParent, 'restored (4)'));
    await page.screenshot({ path: info.outputPath('zip-dark-narrow.png') });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    expect(errors).toEqual([]);
    await app.evaluate(({ clipboard }) => clipboard.clear());
    await app.close();
    app = await electron.launch({ args: ['.'], env });
    page = await app.firstWindow();
    await expect(
      page.getByRole('button', { name: '打开常用工具 ZIP 文本归档', exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: '打开常用工具 ZIP 文本归档', exact: true }).click();
    await expect(page.getByLabel('输出位置', { exact: true })).toHaveValue(restoreParent);
    expect((await zipState(page)).parts).toHaveLength(0);
  } finally {
    await zipIdle(page).catch(() => {});
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

isolatedTest(
  '外部工具完整加密备份跨设备恢复（system 与 password 模式）及单包离线移交',
  async () => {
    isolatedTest.setTimeout(120000);
    await using temp = await fs.mkdtempDisposable(
      path.join(os.tmpdir(), 'cwb-ui-tool-migration-'),
    );
    const token = 'offline-tool-fixture-credential-938404';
    let requests = 0;
    let denied = 0;
    let offline = false;
    const server = createServer(async (req, res) => {
      requests++;
      if (offline || req.headers.authorization !== 'Bearer ' + token) {
        denied++;
        res.writeHead(403);
        res.end();
        return;
      }
      if (!['/registry.json', '/packages/jwt-codec-1.1.0.cwbtool'].includes(req.url!)) {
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

    const portableOriginal = path.join(temp.path, 'original.cwbtool');
    const portableExported = path.join(temp.path, 'export.cwbtool');
    const portableBytes = await toolFixture(
      { id: 'portable-example', name: '离线移交' },
      '<h1>离线移交</h1><output></output><script>window.cwbTool.storage.get("private").then(value=>document.querySelector("output").textContent=value??"未设置");</script>',
    );
    await fs.writeFile(portableOriginal, portableBytes);

    let current: ElectronApplication | null = null;
    try {
      for (const mode of ['system', 'password'] as const) {
        offline = false;
        const backupFile = path.join(temp.path, `offline-${mode}.cwb`);
        const source = await launchIsolated(path.join(temp.path, `original-${mode}`));
        current = source.app;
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
        await chooseAndSave(source.app, backupFile);
        await openBackupSettings(source.page);
        await source.page.getByRole('button', { name: '导出完整备份', exact: true }).click();
        await expect(
          source.page.getByRole('status').filter({ hasText: '备份已保存' }),
        ).toBeVisible();
        expect((await fs.readFile(backupFile)).includes(Buffer.from(token))).toBe(false);

        // 在 system 源实例上同步验证单包导出保留原始字节，且不影响完整备份内容
        if (mode === 'system') {
          await chooseAndSave(source.app, portableOriginal);
          await openToolsDirectory(source.page);
          await source.page.getByRole('button', { name: '导入工具', exact: true }).click();
          await source.page.getByRole('button', { name: '确认安装' }).click();
          await expect(
            source.page.getByRole('button', { name: '离线移交', exact: true }),
          ).toBeVisible();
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
          await chooseAndSave(source.app, portableExported);
          await source.page.getByRole('button', { name: '离线移交更多操作' }).click();
          await source.page.getByRole('menuitem', { name: '导出工具包' }).click();
          await expect
            .poll(() =>
              fs
                .readFile(portableExported)
                .then((data) => data.equals(portableBytes))
                .catch(() => false),
            )
            .toBe(true);
        }

        await current.close();
        current = null;
        if (mode === 'system') await fs.rm(portableOriginal);

        offline = true;
        const count = requests;
        const target = await launchIsolated(path.join(temp.path, `fresh-${mode}`));
        current = target.app;
        const { page, app } = target;
        if (mode === 'password')
          await page.evaluate(() => window.desktop.initializeVault('target-machine-password'));
        await chooseAndSave(app, backupFile);
        await openBackupSettings(page);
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

        // 在独立目标资料库导入单包，验证离线独立可用且偏好与收藏不随包传递
        if (mode === 'system') {
          await chooseAndSave(app, portableExported);
          await openToolsDirectory(page);
          await page.getByRole('button', { name: '导入工具', exact: true }).click();
          await page.getByRole('button', { name: '确认安装' }).click();
          await expect(page.getByRole('button', { name: '离线移交', exact: true })).toBeVisible();
          await fs.rm(portableExported);
          await page.getByRole('button', { name: '离线移交', exact: true }).click();
          const portableFrame = page.frameLocator('iframe[title="离线移交"]');
          await expect(portableFrame.locator('output')).toHaveText('未设置');
          expect(
            (await page.evaluate(() => window.desktop.snapshot())).favorites.some(
              (f) => f.id === 'portable-example',
            ),
          ).toBe(false);
        }

        await current.close();
        current = null;
      }
    } finally {
      server.close();
      server.closeAllConnections();
      if (current) await current.close().catch(() => {});
    }
  },
);

isolatedTest(
  '工具任务与文件选择阻止关闭和恢复、代次切换及重载撤销会话、退出不等待无头超时',
  async () => {
    isolatedTest.setTimeout(120000);
    await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-tool-lifecycle-'));
    const { app, page } = await launchIsolated(path.join(temp.path, 'device'));
    let quit = false;
    try {
      // 1. 文件选择过程中阻止关闭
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
      const pendingImport = page.evaluate(() => window.desktop.marketplace.prepareImport());
      await expect.poll(() => app.evaluate(() => !!(globalThis as any).cancelChooser)).toBe(true);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
      await expect
        .poll(() => app.evaluate(() => (globalThis as any).closingMessage))
        .toContain('工具任务');
      await app.evaluate(() => {
        (globalThis as any).cancelChooser();
        delete (globalThis as any).cancelChooser;
      });
      expect(await pendingImport).toBeNull();

      // 2. 无头运行和待返回的导入选择会阻止恢复，切换后旧会话与动作不可复用
      const slowFile = path.join(temp.path, 'slow.cwbtool');
      const waitAction = {
        name: 'wait',
        title: '短暂等待',
        description: '验收切换',
        mode: 'headless',
        effect: 'read',
        inputSchema: { type: 'object' },
      };
      await fs.writeFile(
        slowFile,
        await toolFixture({ actions: [waitAction] }, '<h1>临时工具</h1>', [
          [
            'dist/actions.js',
            'export default { wait:()=>new Promise(resolve=>setTimeout(()=>resolve(true),1500)) }',
          ],
        ]),
      );
      await chooseAndSave(app, slowFile);
      const restoreSession = await page.evaluate(async () => {
        const api = window.desktop.marketplace;
        const preview = await api.prepareImport();
        await api.install(preview!.token, ['demo-tool']);
        return window.desktop.toolSdk.open('demo-tool');
      });
      await chooseAndSave(app, path.resolve('tests/fixtures/marketplace/baseline-v13.cwb'));
      const restoreToken = await page.evaluate(async () => {
        const api = window.desktop;
        const selection = await api.chooseBackup();
        const info = await api.inspectBackup(selection!.token, 'v13-migration-fixture');
        return info.token;
      });
      const active = page.evaluate(() => window.desktop.actions.invoke('tool.demo-tool.wait', {}));
      await expect
        .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length))
        .toBeGreaterThan(1);
      await expect(
        page.evaluate((token) => window.desktop.restoreBackup(token), restoreToken),
      ).rejects.toThrow('工具任务');
      await active;
      await app.evaluate(({ dialog }) => {
        dialog.showOpenDialog = () =>
          new Promise((resolve) => {
            (globalThis as any).releaseToolImport = () =>
              resolve({ canceled: true, filePaths: [] });
          });
      });
      const importing = page.evaluate(() => window.desktop.marketplace.prepareImport());
      await expect
        .poll(() => app.evaluate(() => typeof (globalThis as any).releaseToolImport))
        .toBe('function');
      await expect(
        page.evaluate((token) => window.desktop.restoreBackup(token), restoreToken),
      ).rejects.toThrow('工具任务');
      await app.evaluate(() => {
        (globalThis as any).releaseToolImport();
        delete (globalThis as any).releaseToolImport;
      });
      expect(await importing).toBeNull();
      expect(
        await page.evaluate(
          (token) => window.desktop.toolSdk.call(token, 'storage.keys', []),
          restoreSession.token,
        ),
      ).toEqual([]);
      await page.evaluate((token) => window.desktop.restoreBackup(token), restoreToken);
      await expect(
        page.evaluate(
          (token) => window.desktop.toolSdk.call(token, 'storage.keys', []),
          restoreSession.token,
        ),
      ).rejects.toThrow('会话');
      await expect(
        page.evaluate(() => window.desktop.actions.invoke('tool.demo-tool.wait', {})),
      ).rejects.toThrow('不存在');
      expect(await page.evaluate(() => window.desktop.marketplace.state())).toMatchObject({
        installed: [],
        sources: [{ id: 'official' }],
      });

      // 3. 重新加载撤销旧会话，退出应用不用等无头动作超时
      const waitingFile = path.join(temp.path, 'waiting.cwbtool');
      const pendingAction = {
        name: 'pending',
        title: '等待取消',
        description: '退出验收',
        mode: 'headless',
        effect: 'read',
        inputSchema: { type: 'object' },
      };
      await fs.writeFile(
        waitingFile,
        await toolFixture({ actions: [pendingAction] }, '<p>临时工具</p>', [
          ['dist/actions.js', 'export default { pending:()=>new Promise(()=>{}) }'],
        ]),
      );
      await chooseAndSave(app, waitingFile);
      const reloadSession = await page.evaluate(async () => {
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
          reloadSession.token,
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
  },
);
