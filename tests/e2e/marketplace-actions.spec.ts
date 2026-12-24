import { expect, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';
import { sharedDesktopTests } from './shared-desktop';
import { toolFixture } from '../tool-package-fixture';
import type { ToolSDK } from '../../src/marketplace-types';

type ToolFrameWindow = typeof window & { cwbTool: ToolSDK };

const test = sharedDesktopTests('tool-actions');
async function install(app: ElectronApplication, page: Page, file: string, bytes: Buffer) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  await app.evaluate(({ dialog }, file) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  }, file);
  await page.evaluate(async () => {
    const api = window.desktop.marketplace;
    const preview = await api.prepareImport();
    if (!preview) throw Error('没有选择工具包');
    const [result] = await api.install(preview.token, [preview.items[0].id]);
    if (result.error) throw Error(result.error);
  });
}
async function invoke(page: Page, id: string, input: Record<string, unknown> = {}) {
  return page.evaluate(([id, input]) => window.desktop.actions.invoke(id, input), [
    id,
    input,
  ] as const);
}
test('沙箱仅列出获准动作，可调用内置计算并带参打开配置对比', async ({ page, app }, info) => {
  await install(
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
  await page.getByRole('menuitem', { name: '工具', exact: true }).click();
  await page.getByRole('button', { name: '动作样例', exact: true }).click();
  const frame = page.frameLocator('iframe[title="动作样例"]');
  await expect(frame.locator('output')).toHaveText(
    'tool.config-diff.open,tool.data-format.process {"k":2}',
  );
  await expect(
    frame
      .locator('output')
      .evaluate(() =>
        (window as ToolFrameWindow).cwbTool.actions.invoke('tool.data-format.open', {}),
      ),
  ).rejects.toThrow('权限');
  await expect(
    frame
      .locator('output')
      .evaluate(() => (window as ToolFrameWindow).cwbTool.storage.get('prefs')),
  ).rejects.toThrow('存储权限');
  expect(
    await invoke(page, 'tool.config-diff.compare', {
      left: 'shared\nbefore',
      right: 'shared\nafter',
    }),
  ).toMatchObject({ same: 1, removed: 1, added: 1 });
  await frame.getByText('对比').click();
  await expect(page.getByLabel('原始配置')).toHaveValue('{"k":2}');
  await expect(page.getByLabel('对比配置')).toHaveValue('{}');
});
test('工作台带参打开五个工具前保存当前编辑', async ({ page }) => {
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
    expect(await invoke(page, 'tool.' + tool + '.open', { input: '123456' })).toEqual({
      opened: true,
    });
    await expect(page.getByLabel(label, { exact: true })).toHaveValue('123456');
  }
  await invoke(page, 'tool.config-diff.open', { left: '左侧' });
  await expect(page.getByLabel('原始配置')).toHaveValue('左侧');
  expect(
    await page.evaluate(async () =>
      (await window.desktop.snapshot()).tasks.some((t) => t.title === '动作切页已保存'),
    ),
  ).toBe(true);
});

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

test('外部无头动作在隐藏浏览器中执行，复用受控存储和内置动作，异常或死循环后销毁窗口', async ({
  page,
  app,
}, info) => {
  const file = info.outputPath('sandbox.cwbtool');
  await install(
    app,
    page,
    file,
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
  const windows = () =>
    app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
  expect(await invoke(page, 'tool.sandbox-test.run', { input: '{ "a": 1 }' })).toEqual({
    id: 'sandbox-test',
    desktop: 'undefined',
    process: 'undefined',
    offline: true,
    previous: '{ "a": 1 }',
    text: '{"a":1}',
  });
  await expect(invoke(page, 'tool.sandbox-test.fail')).rejects.toThrow('样例错误');
  await expect.poll(windows).toHaveLength(1);
  const start = Date.now();
  const outcome = invoke(page, 'tool.sandbox-test.loop').catch((e) => String(e));
  await expect.poll(windows).toContain(false);
  await page.getByLabel('快速新增任务').fill('主窗口可用');
  expect(await outcome).toContain('超时');
  expect(Date.now() - start).toBeGreaterThanOrEqual(9500);
  await expect.poll(windows).toHaveLength(1);
  expect(await invoke(page, 'tool.sandbox-test.run', { input: '{}' })).toMatchObject({
    text: '{}',
  });
});
test('外部带参打开后传递原始调用链，接收方不能替调用方读取剪贴板', async ({ page, app }, info) => {
  await install(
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
  await install(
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
  await invoke(page, 'tool.sender.open');
  await page.frameLocator('iframe[title="发送方"]').getByText('发送').click();
  const target = page.frameLocator('iframe[title="接收方"]');
  await expect(target.locator('h1')).toHaveText('来自发送方');
  await expect(target.locator('output')).toHaveText('来自发送方');
  await expect(
    target.locator('output').evaluate(() => (window as any).cwbTool.clipboard.readText()),
  ).rejects.toThrow('权限');
});

test('权限不足时整条调用链被拒绝，获得授权后需用户逐次确认文档与任务创建', async ({
  app,
  page,
}, info) => {
  const permissions = [
    'host:ledger:read',
    'host:tasks:read',
    'host:tasks:write',
    'host:documents:write',
    'host:search:read',
  ];
  await install(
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
  const sender = (id: string, grants: string[]) =>
    actionTool(
      id,
      id === 'high' ? '授权来源' : '受限来源',
      ['tool:relay:forward', ...grants],
      'send(payload,ctx){return ctx.invoke("tool.relay.forward",payload)}',
      ['send'],
    );
  await install(app, page, info.outputPath('low.cwbtool'), await sender('low', []));
  await install(app, page, info.outputPath('high.cwbtool'), await sender('high', permissions));
  const systemId = await page.evaluate(async () => {
    const api = window.desktop;
    const systemId = (await api.mutate({ type: 'system.save', name: '动作测试系统' })).createdId!;
    const environmentId = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
      .createdId!;
    const id = (
      await api.mutate({
        type: 'account.save',
        name: '生产账号',
        environmentId,
        username: 'not-for-tools-username',
      })
    ).createdId!;
    await api.initializeVault('fictional-action-password');
    for (const kind of ['password', 'privateKey', 'token'] as const)
      await api.saveSecret(id, kind, 'not-for-tools-' + kind);
    await api.lockVault();
    return systemId;
  });
  const send = (who: string, action: string, input: Record<string, unknown>) =>
    invoke(page, 'tool.' + who + '.send', { action: 'host.' + action, input });
  await expect(send('low', 'tasks.list', {})).rejects.toThrow('权限');
  await expect(send('low', 'tasks.create', { title: '无权限' })).rejects.toThrow('权限');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const search = await send('high', 'search.query', { query: '生产' });
  const systems = await send('high', 'ledger.system-summary', { systemId });
  const tasks = await send('high', 'tasks.list', {});
  expect(JSON.stringify(systems)).toContain('生产账号');
  expect(JSON.stringify([search, systems, tasks])).not.toContain('not-for-tools');
  await page.getByRole('menuitem', { name: '知识库', exact: true }).click();
  const draft = { title: '生产排障笔记', markdown: '检查配置项', systemId };
  const create = () =>
    send('high', 'documents.create', draft).then(
      (value) => ({ value, error: '' }),
      (error) => ({ value: null, error: String(error) }),
    );
  const prompt = page.getByRole('dialog', { name: '确认创建技术文档' });
  const rejected = create();
  await expect(prompt).toContainText(/授权来源.*代办工具.*创建技术文档/);
  await expect(prompt).toContainText('检查配置项');
  await expect(prompt).toContainText('动作测试系统');
  await prompt.getByRole('button', { name: '拒绝' }).click();
  expect((await rejected).error).toContain('取消');
  expect(await page.evaluate(async () => (await window.desktop.snapshot()).documents.length)).toBe(
    0,
  );
  const approved = create();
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
  await invoke(page, 'host.ui.navigate', { module: 'tasks', objectId: created.result.id });
  await expect(page.getByLabel('任务标题', { exact: true })).toHaveValue('补充技术记录');
});

test('工具升级及卸载时取消正在执行的旧版本调用，关闭隐藏窗口并刷新动作列表', async ({
  app,
  page,
}, info) => {
  const file = info.outputPath('changes.cwbtool');
  const run = 'tool.lifecycle.run';
  const build = (version: string) =>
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
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  await install(app, page, file, await build('1.0.0'));
  for (const change of ['升级', '卸载']) {
    const pending = invoke(page, run).catch((err) => String(err));
    await expect.poll(windows).toBe(2);
    if (change === '升级') {
      await install(app, page, file, await build('2.0.0'));
    } else {
      await page.evaluate(async () => {
        const api = window.desktop.marketplace;
        const tool = (await api.state()).installed.find((t) => t.id === 'lifecycle')!;
        await api.uninstall(tool.id, tool.packageHash);
      });
    }
    expect(await pending).toContain('取消');
    await expect.poll(windows).toBe(1);
    const actions = await page.evaluate(() =>
      window.desktop.actions.list({ providerId: 'lifecycle' }),
    );
    expect(actions.map((action) => action.id)).toEqual(change === '升级' ? [run] : []);
  }
});
