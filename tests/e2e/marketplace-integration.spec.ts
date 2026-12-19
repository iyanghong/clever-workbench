import { expect } from '@playwright/test';
import { sharedDesktopTests } from './shared-desktop';
import { bareMarketplace } from '../tool-package-fixture';
import { inspectBundle, inspectToolPackage, makeZip } from '../../electron/marketplace/package';
import fs from 'node:fs/promises';
import path from 'node:path';
const test = sharedDesktopTests('tool-integration');
test('从 Git 广场安装两款工具，移除仓库后可无头执行、带参互调并确认建档', async ({
  page,
}, info) => {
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
  await page.getByRole('menuitem', { name: '工具', exact: true }).click();
  await page.getByRole('tab', { name: '工具广场' }).click();
  for (const name of ['编解码与 JWT 解析', '正则调试器']) {
    const card = page.getByRole('article').filter({ hasText: name });
    await card.getByRole('button', { name: '安装', exact: true }).click();
    await page.getByRole('button', { name: '确认安装', exact: true }).click();
    await expect(card.getByRole('button', { name: '已安装', exact: true })).toBeDisabled();
  }
  await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
  await fs.rm(root, { recursive: true, force: true });
  const call = (id: string, input: Record<string, unknown>) =>
    page.evaluate(([id, input]) => window.desktop.actions.invoke('tool.' + id, input), [
      id,
      input,
    ] as const);
  const token = 'e30.eyJleHAiOjF9.test-signature';
  expect(await call('jwt-codec.decode-jwt', { token })).toMatchObject({
    payload: { exp: 1 },
    expired: true,
  });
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
    .toBe(1);
  await expect(codec.getByRole('status')).toContainText('已保存');
  const saved = await page.evaluate(async () => {
    const api = window.desktop;
    return api.document((await api.snapshot()).documents[0].id);
  });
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
});

test('五个内置导出包的动作契约与运行版本一致，以新 ID 安装验证页面与无头代码均可离线独立运行', async ({
  app,
  page,
}, info) => {
  if (process.env.CWB_TEST_EXECUTABLE) {
    const paths = await app.evaluate(({ app }) => {
      // Export from the installed app with no source tree in the working directory.
      process.chdir(app.getPath('userData'));
      return { packaged: app.isPackaged, root: app.getAppPath(), cwd: process.cwd() };
    });
    expect(paths.packaged).toBe(true);
    expect(path.basename(paths.root)).toBe('app.asar');
    expect(paths.cwd.startsWith(process.cwd() + path.sep)).toBe(false);
  }
  const file = info.outputPath('all.cwbtools');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, file);
  const ids = ['config-diff', 'data-format', 'table-data', 'text-transform', 'time-cron'];
  const current = await page.evaluate(async (ids) => {
    await window.desktop.marketplace.export(ids, true);
    return window.desktop.actions.list({ provider: 'builtin-tool' });
  }, ids);
  const entries = await inspectBundle(
    await fs.readFile(file),
    await page.evaluate(async () => (await window.desktop.marketplace.state()).appVersion),
  );
  expect(entries).toHaveLength(5);
  for (const entry of entries) {
    expect(entry.error).toBeUndefined();
    const pkg = await inspectToolPackage(entry.bytes!);
    const original = pkg.manifest.id;
    const single = info.outputPath(original + '.cwbtool');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    }, single);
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
    const id = 'portable-' + original;
    pkg.files.set('manifest.json', Buffer.from(JSON.stringify({ ...pkg.manifest, id })));
    const filename = info.outputPath(id + '.cwbtool');
    await fs.writeFile(filename, await makeZip(pkg.files));
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, filename);
    const result = await page.evaluate(async (id) => {
      const api = window.desktop.marketplace;
      const preview = await api.prepareImport();
      return api.install(preview!.token, [id]);
    }, id);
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
      { id, input, headless },
    );
    const frame = page.frameLocator('iframe[title="' + pkg.manifest.name + '"]');
    await expect(
      frame.getByRole('heading', { name: pkg.manifest.name, exact: true }),
    ).toBeVisible();
    await expect(frame.locator('textarea,input').filter({ visible: true }).first()).toBeVisible();
  }
});

test('按接入文档创建独立目录，构建后离线导入，页面和无头动作计算结果一致', async ({
  app,
  page,
}, info) => {
  const { execFileSync } = await import('node:child_process');
  const documentation = await fs.readFile('docs/tools.md', 'utf8');
  const example = documentation
    .split('### 用三个文件发布第一个工具')[1]
    .split('### 包格式与安装')[0];
  const root = info.outputPath('custom-market');
  await fs.mkdir(path.join(root, 'tools/line-count/dist'), { recursive: true });
  const files = { json: 'manifest.json', js: 'dist/actions.js', html: 'dist/index.html' };
  for (const [language, name] of Object.entries(files)) {
    const code = example.split('\x60\x60\x60' + language + '\n')[1].split('\x60\x60\x60')[0];
    await fs.writeFile(path.join(root, 'tools/line-count', name), code);
  }
  for (const cmd of ['build', 'check'])
    execFileSync(process.execPath, ['scripts/marketplace.mjs', cmd, root], { stdio: 'pipe' });
  const file = path.join(root, 'packages/line-count-1.0.0.cwbtool');
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, file);
  await page.evaluate(async () => {
    const api = window.desktop.marketplace;
    const preview = await api.prepareImport();
    const [result] = await api.install(preview!.token, ['line-count']);
    if (result.error) throw Error(result.error);
  });
  await fs.rm(root, { recursive: true, force: true });
  const call = (action: string) =>
    page.evaluate(
      (action) => window.desktop.actions.invoke('tool.line-count.' + action, { text: '甲\n乙' }),
      action,
    );
  expect(await call('count')).toBe(2);
  expect(await call('open')).toEqual({ opened: true });
  const frame = page.frameLocator('iframe[title="统计行数"]');
  await expect(frame.locator('output')).toHaveText('2 行');
  await frame.getByLabel('输入文本').fill('甲\n\n乙');
  await expect(frame.locator('output')).toHaveText('3 行');
});
