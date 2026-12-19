import { expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { sharedDesktopTests } from './shared-desktop';
import { toolFixture } from '../tool-package-fixture';
import type { ToolSDK } from '../../src/marketplace-types';

type ToolFrameWindow = typeof window & { cwbTool: ToolSDK };

const test = sharedDesktopTests('marketplace');
const directory = (page: Page) => page.getByRole('menuitem', { name: '工具', exact: true }).click();

async function choose(app: ElectronApplication, file: string) {
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, file);
}
async function importPackage(app: ElectronApplication, page: Page, file: string) {
  await directory(page);
  await choose(app, file);
  await page.getByRole('button', { name: '导入工具', exact: true }).click();
  const preview = page.getByRole('dialog', { name: '确认导入工具' });
  await expect(preview).toBeVisible();
  return preview;
}
test('本地导入真实离线 iframe，权限、网络和外观受工作台控制', async ({ page, app }, info) => {
  const file = info.outputPath('demo.cwbtool');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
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
  const preview = await importPackage(app, page, file);
  await expect(preview).toContainText('demo-tool');
  await expect(preview).toContainText('SHA-256');
  await preview.getByRole('button', { name: '确认安装' }).click();
  await page.getByRole('button', { name: '离线样例', exact: true }).click();
  const frame = page.frameLocator('iframe[title="离线样例"]');
  await expect(frame.locator('output')).toHaveText(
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
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-theme', 'dark');
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-contrast', 'true');
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-motion', 'reduce');
  await page.evaluate(() =>
    window.desktop.mutate({
      type: 'settings',
      theme: 'light',
      highContrast: false,
      reduceMotion: false,
    }),
  );
  await expect(frame.locator('html')).toHaveAttribute('data-cwb-theme', 'light');
});

test('经原生对话框读写文本和二进制，受控剪贴板可用，离开后会话失效', async ({
  app,
  page,
}, info) => {
  const file = info.outputPath('files.cwbtool'),
    input = info.outputPath('输入.txt'),
    output = info.outputPath('输出.txt');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(input, '工具数据');
  await fs.writeFile(
    file,
    await toolFixture(
      {
        id: 'file-example',
        name: '文件示例',
        permissions: ['file-read', 'file-write', 'clipboard'],
      },
      '<output>文件接口</output>',
    ),
  );
  const preview = await importPackage(app, page, file);
  await preview.getByRole('button', { name: '确认安装' }).click();
  await page.getByRole('button', { name: '文件示例', exact: true }).click();
  const frame = page.frameLocator('iframe[title="文件示例"]');
  await expect(frame.locator('output')).toBeVisible();
  await choose(app, input);
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, output);
  const opened = await frame.locator('output').evaluate(async () => {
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
  expect(await fs.readFile(output, 'utf8')).toBe('工具数据 保存');
  await fs.writeFile(input, Buffer.from([0, 255, 17]));
  await frame.locator('output').evaluate(async () => {
    const { files } = (window as ToolFrameWindow).cwbTool;
    const data = await files.openBinary();
    if (!data) throw Error('未选择二进制文件');
    await files.saveBinary(data.bytes, { name: '结果.bin' });
  });
  expect(await fs.readFile(output)).toEqual(Buffer.from([0, 255, 17]));
  const limit = 10 * 1024 ** 2;
  await fs.truncate(input, limit);
  expect(
    await frame.locator('output').evaluate(async () => {
      const { files } = (window as ToolFrameWindow).cwbTool;
      return (await files.openBinary())?.bytes.byteLength;
    }),
  ).toBe(limit);
  await fs.truncate(input, limit + 1);
  const errors = await frame.locator('output').evaluate(async (_, limit) => {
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
  expect(await fs.readFile(output)).toEqual(Buffer.from([0, 255, 17]));

  const protectedFile = path.join(
    await app.evaluate(({ app }) => app.getPath('userData')),
    'data',
    'CURRENT',
  );
  const original = await fs.readFile(protectedFile, 'utf8');
  await choose(app, protectedFile);
  // A separate, disposable path checks that saving inside the data directory is also denied.
  const protectedOutput = path.join(path.dirname(protectedFile), 'tool-save-probe.txt');
  await saveTo(app, protectedOutput);
  const blocked = await frame.locator('output').evaluate(async () => {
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
  await directory(page);
  await expect(page.locator('iframe[title="文件示例"]')).toHaveCount(0);
  await expect(
    page.evaluate(
      (token) => window.desktop.toolSdk.call(token, 'clipboard.readText', []),
      new URL(src!).searchParams.get('session')!,
    ),
  ).rejects.toThrow('会话');
});

async function saveTo(app: ElectronApplication, filePath: string) {
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  }, filePath);
}
test('导出内置工具和外部工具，混合合集跳过内置，卸载后可从合集恢复', async ({
  page,
  app,
}, info) => {
  const sample = info.outputPath('shared.cwbtool'),
    bundle = info.outputPath('tools.cwbtools'),
    builtin = info.outputPath('config-diff.cwbtool');
  await fs.mkdir(path.dirname(sample), { recursive: true });
  await fs.writeFile(sample, await toolFixture({ id: 'share-test', name: '可分享工具' }));
  const preview = await importPackage(app, page, sample);
  await preview.getByRole('button', { name: '确认安装' }).click();
  const article = page
    .getByRole('article')
    .filter({ has: page.getByRole('button', { name: '可分享工具', exact: true }) });
  await article.getByRole('button', { name: '设为常用工具' }).click();
  await expect(article.getByRole('button', { name: '移出常用工具' })).toBeVisible();
  await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
  await page.getByRole('button', { name: '打开常用工具 可分享工具' }).click();
  await expect(page.frameLocator('iframe[title="可分享工具"]').locator('h1')).toBeVisible();
  await directory(page);
  await saveTo(app, builtin);
  await page.getByRole('button', { name: '配置对比更多操作' }).click();
  await page.getByRole('menuitem', { name: '导出工具包' }).click();
  await expect
    .poll(async () =>
      fs
        .stat(builtin)
        .then((f) => f.size)
        .catch(() => 0),
    )
    .toBeGreaterThan(1024);
  await choose(app, builtin);
  await page.getByRole('button', { name: '导入工具', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('已内置');
  await page.getByRole('button', { name: '批量导出', exact: true }).click();
  await page.getByRole('checkbox', { name: '导出 可分享工具' }).check();
  await page.getByRole('checkbox', { name: '导出 配置对比' }).check();
  await saveTo(app, bundle);
  await page.getByRole('button', { name: /导出合集/ }).click();
  await expect
    .poll(() =>
      fs
        .stat(bundle)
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
  await choose(app, bundle);
  await page.getByRole('button', { name: '导入工具', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '导入工具合集' });
  await expect(dialog).toContainText('已内置，跳过');
  await dialog.getByRole('button', { name: /安装所选工具/ }).click();
  await expect(article).toBeVisible();
});

test('官方两款样例可离线导入并运行 ES 模块与浏览器 Worker', async ({ app, page }) => {
  for (const [id, title] of [
    ['jwt-codec', '编解码与 JWT 解析'],
    ['regex-tester', '正则调试器'],
  ]) {
    const preview = await importPackage(
      app,
      page,
      path.resolve('marketplace/packages/' + id + '-1.0.0.cwbtool'),
    );
    await preview.getByRole('button', { name: '确认安装' }).click();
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
});

test('真实 HTTP 监听端收不到工具页面及无头动作的外链资源、请求和导航', async ({
  page,
  app,
}, info) => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url!);
    res.end('unexpected');
  });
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
  try {
    await fs.mkdir(path.dirname(target), { recursive: true });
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
    const preview = await importPackage(app, page, target);
    await preview.getByRole('button', { name: '确认安装' }).click();
    await page.getByRole('button', { name: '离线检查', exact: true }).click();
    const frame = page.frameLocator('iframe[title="离线检查"]');
    await expect(frame.locator('output')).toHaveText('local,rejected,rejected,undefined,undefined');
    await expect
      .poll(() =>
        frame.locator('output').evaluate(() => Array.from((window as any).blocked as Set<string>)),
      )
      .toEqual(
        expect.arrayContaining(['connect-src', 'img-src', 'style-src-elem', 'script-src-elem']),
      );
    await frame.getByRole('link', { name: '外链' }).click();
    expect(
      await page.evaluate(() => window.desktop.actions.invoke('tool.network-test.check', {})),
    ).toEqual('rejected,rejected,undefined,undefined');
    expect(hits).toEqual([]);
    await expect(frame.locator('output')).toHaveText('local,rejected,rejected,undefined,undefined');
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
