import { selectChoice, expectSelectValue } from './antd-controls';
import { openLedgerRecord, openSystemLedger } from './ledger-actions';
import { expect, type Page } from '@playwright/test';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sharedDesktopTests } from './shared-desktop';

const test = sharedDesktopTests('ledger-import');

const DEFAULT_VIEWPORT = { width: 1380, height: 880 };
const BULK_MASTER_PASSWORD = 'fictional-bulk-master';

async function openFreshSystemLedger(page: Page, systemName: string) {
  await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
  await openSystemLedger(page, systemName);
}

async function restoreDefaultDisplay(page: Page) {
  await page.setViewportSize(DEFAULT_VIEWPORT).catch(() => {});
  await page
    .emulateMedia({
      colorScheme: 'light',
      contrast: 'no-preference',
      reducedMotion: 'no-preference',
    })
    .catch(() => {});
}

async function ensureBulkVaultUnlocked(page: Page) {
  await page.evaluate(async (password) => {
    const status = await window.desktop.vaultStatus();
    if (!status.initialized) await window.desktop.initializeVault(password);
    else if (!status.unlocked) await window.desktop.unlockVault(password);
  }, BULK_MASTER_PASSWORD);
}

async function seedBulkSystem(page: Page, name: string) {
  return page.evaluate(async (systemName) => {
    const api = window.desktop;
    const systemId = (await api.mutate({ type: 'system.save', name: systemName })).createdId!;
    const environmentId = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
      .createdId!;
    const serverId = (
      await api.mutate({
        type: 'resource.save',
        systemId,
        environmentId,
        kind: 'server',
        name: '已有服务器',
      })
    ).createdId!;
    const otherServerId = (
      await api.mutate({
        type: 'resource.save',
        systemId,
        environmentId,
        kind: 'server',
        name: '另一台服务器',
      })
    ).createdId!;
    await api.mutate({
      type: 'account.save',
      resourceId: otherServerId,
      environmentId,
      name: '运维账号',
      username: 'operator',
    });
    const serviceId = (await api.mutate({ type: 'service.save', systemId, name: '已有服务' }))
      .createdId!;
    return { systemId, environmentId, serverId, otherServerId, serviceId };
  }, name);
}

const bulkDialog = (page: Page) =>
  page.getByRole('dialog', { name: '批量录入 · 校对后新增', exact: true });

test('批量录入支持手填、表格粘贴映射与密码加密隔离，校验、上限与窄屏横向滚动均保留', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  try {
    await page.setViewportSize(DEFAULT_VIEWPORT);
    await page.getByRole('menuitem', { name: '台账', exact: true }).waitFor();
    await ensureBulkVaultUnlocked(page);

    // 1. 手填与追加粘贴共用编辑表格，校验、秘密、键盘和窄窗口均保留
    const basicSeed = await seedBulkSystem(page, '批量基础验收');
    await openFreshSystemLedger(page, '批量基础验收');
    await page.getByRole('tab', { name: '服务器', exact: true }).click();
    await selectChoice(page.getByLabel('台账环境筛选'), basicSeed.environmentId);
    await page.getByRole('button', { name: '批量录入', exact: true }).click();
    let form = bulkDialog(page);
    await expectSelectValue(form.getByLabel('批量条目类型'), 'server');
    await expectSelectValue(form.getByLabel('批量环境'), basicSeed.environmentId);
    await form.getByLabel('第 1 行名称', { exact: true }).fill('手填服务器');
    await page.keyboard.press('Tab');
    await expect(form.getByLabel('第 1 行地址／IP')).toBeFocused();
    await form.getByLabel('第 1 行地址／IP').fill('192.0.2.11');
    await form.getByLabel('第 1 行说明').fill('第一行说明\n第二行说明');
    await form.getByLabel('第 1 行用户名').fill('ops');
    await form.getByLabel('第 1 行密码（加密）').fill('fictional-bulk-secret');
    await expect(form.getByLabel('第 1 行密码（加密）')).toHaveAttribute('type', 'password');
    await form.getByLabel('新增附加字段名称').fill('CPU');
    await form.getByRole('button', { name: '添加字段', exact: true }).click();
    await form.getByLabel('第 1 行CPU').fill('16 核');
    await form
      .getByLabel('粘贴表格', { exact: true })
      .fill('名称\tIP\t端口\t说明\n粘贴服务器\t192.0.2.12\tbad\t原说明');
    await form.getByRole('button', { name: '读取文本', exact: true }).click();
    await form.getByRole('button', { name: '追加到录入表格（1 行）', exact: true }).click();
    await expect(form.getByLabel('第 1 行说明')).toHaveValue('第一行说明\n第二行说明');
    await expect(form.getByRole('button', { name: '确认新增', exact: true })).toBeDisabled();
    await form.getByLabel('第 2 行端口').fill('8080');
    await form.getByLabel('第 2 行说明').fill('粘贴后修改');
    await form.getByLabel('第 2 行名称', { exact: true }).fill('');
    await expect(form.getByText('名称不能为空', { exact: true })).toBeVisible();
    await form.getByLabel('第 2 行名称', { exact: true }).fill('粘贴服务器');
    await form.getByRole('button', { name: '增加一行', exact: true }).click();
    await form.getByLabel('第 3 行名称', { exact: true }).fill('删除这行');
    await form.getByRole('button', { name: '删除第 3 行', exact: true }).click();
    await form.getByRole('button', { name: '增加一行', exact: true }).click();
    await expect(form.getByText('空白行不提交', { exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath('bulk-light.png') });
    await page.setViewportSize({ width: 880, height: 620 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', contrast: 'more' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.locator('html')).toHaveAttribute('data-high-contrast', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-reduce-transparency', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-reduce-motion', 'true');
    expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    const grid = form.getByRole('region', { name: '批量录入表格（可横向滚动）' });
    expect(
      await grid.locator('.ant-table-body').evaluate((el) => el.scrollWidth > el.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: info.outputPath('bulk-dark-narrow.png') });
    await page.keyboard.press('Escape');
    await expect(form.getByRole('button', { name: '继续校对', exact: true })).toBeFocused();
    await form.getByRole('button', { name: '继续校对', exact: true }).click();
    await form.getByRole('button', { name: '确认新增', exact: true }).click();
    await expect(form.getByText('已创建 2 条，跳过 0 条。')).toBeVisible();
    const stored = await page.evaluate(async (systemId) => {
      const snapshot = await window.desktop.snapshot();
      const resource = snapshot.resources.find(
        (r) => r.systemId === systemId && r.name === '手填服务器',
      )!;
      const account = snapshot.accounts.find((a) => a.resourceId === resource.id)!;
      return {
        resource,
        second: snapshot.resources.find((r) => r.systemId === systemId && r.name === '粘贴服务器'),
        secret: await window.desktop.readSecret(account.id, 'password'),
      };
    }, basicSeed.systemId);
    expect(stored.resource.fields.CPU).toBe('16 核');
    expect(stored.resource.environmentId).toBe(basicSeed.environmentId);
    expect(stored.resource.notes).toBe('第一行说明\n第二行说明');
    expect(stored.second?.port).toBe('8080');
    expect(stored.second?.notes).toBe('粘贴后修改');
    expect(stored.secret).toBe('fictional-bulk-secret');
    expect(JSON.stringify(stored.resource)).not.toContain(stored.secret);
    await form.getByRole('button', { name: '完成', exact: true }).click();
    await expect(page.getByRole('button', { name: '批量录入', exact: true })).toBeFocused();
    await restoreDefaultDisplay(page);

    // 2. 表格粘贴映射预览后建立服务器，密码不进入普通字段
    const pasteSystemId = await page.evaluate(
      async () =>
        (await window.desktop.mutate({ type: 'system.save', name: '粘贴映射验收' })).createdId!,
    );
    await openFreshSystemLedger(page, '粘贴映射验收');
    await page.getByRole('button', { name: '批量录入', exact: true }).click();
    form = bulkDialog(page);
    await selectChoice(form.getByLabel('批量条目类型'), 'server');
    await form.getByLabel('粘贴表格', { exact: true }).evaluate((element) => {
      const clipboard = new DataTransfer();
      clipboard.setData(
        'text/plain',
        '名称\tIP\tCPU\t内存\t密码\n节点一\t192.0.2.1\t16 核\t32 GB\tfictional-paste-secret\n名称\tIP\tCPU\t内存\t密码\n节点二\t192.0.2.1\t8 核\t16 GB\t',
      );
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }),
      );
    });
    await form.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.getByText('这些资料尚未提交，离开将丢弃本次录入内容。')).toBeVisible();
    await page.getByRole('button', { name: '继续校对', exact: true }).click();
    await expect(
      page.getByRole('region', { name: '待追加表格预览', exact: true }),
    ).not.toContainText('fictional-paste-secret');
    await expect(page.getByRole('button', { name: '确认新增', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '追加到录入表格（3 行）', exact: true }).click();
    await page.getByLabel('录入第 2 行', { exact: true }).uncheck();
    await page.getByLabel('疑似重复，仍新增独立记录').check();
    await page.getByRole('button', { name: '确认新增', exact: true }).click();
    await expect(page.getByText('已创建 2 条，跳过 1 条。')).toBeVisible();
    await page.getByRole('button', { name: '完成', exact: true }).click();
    await expect(page.locator('.workspace-list')).toContainText('节点一');
    await expect(page.locator('.workspace-list')).toContainText('节点二');
    const pasteResult = await page.evaluate(async (systemId) => {
      const snapshot = await window.desktop.snapshot();
      const resources = snapshot.resources.filter((r) => r.systemId === systemId);
      const account = snapshot.accounts.find((a) => a.systemId === systemId)!;
      return {
        resources,
        secret: await window.desktop.readSecret(account.id, 'password'),
      };
    }, pasteSystemId);
    expect(pasteResult.resources.find((r) => r.name === '节点一')?.fields.CPU).toBe('16 核');
    expect(JSON.stringify(pasteResult.resources)).not.toContain('fictional-paste-secret');
    expect(pasteResult.secret).toBe('fictional-paste-secret');

    // 3. 密码映射不能写入普通字段，追加超过上限后可选择二百条统一保存
    const capSystemId = await page.evaluate(
      async () =>
        (await window.desktop.mutate({ type: 'system.save', name: '映射上限验收' })).createdId!,
    );
    await openFreshSystemLedger(page, '映射上限验收');
    await page.getByRole('button', { name: '批量录入', exact: true }).click();
    form = bulkDialog(page);
    await selectChoice(form.getByLabel('批量条目类型'), 'server');
    await form.getByLabel('第 1 行名称', { exact: true }).fill('规模-手填');
    await form
      .getByLabel('粘贴表格', { exact: true })
      .fill('名称\t密码\n秘密映射\tfictional-mapping-secret');
    await form.getByRole('button', { name: '读取文本', exact: true }).click();
    await selectChoice(form.getByLabel('映射第 2 列'), 'notes');
    await expect(form.getByRole('alert')).toContainText('密码列只能加密保存或忽略');
    await expect(
      form.getByRole('button', { name: '追加到录入表格（1 行）', exact: true }),
    ).toBeDisabled();
    await expect(
      form.getByRole('region', { name: '待追加表格预览', exact: true }),
    ).not.toContainText('fictional-mapping-secret');
    await form.getByRole('button', { name: '放弃本次粘贴', exact: true }).click();
    await form
      .getByLabel('粘贴表格', { exact: true })
      .fill('名称\n' + Array.from({ length: 200 }, (_, i) => `规模-${i}`).join('\n'));
    await form.getByRole('button', { name: '读取文本', exact: true }).click();
    await form.getByRole('button', { name: '追加到录入表格（200 行）', exact: true }).click();
    await expect(form.getByRole('alert')).toContainText('每批最多新增 200 条');
    await expect(form.getByRole('button', { name: '确认新增', exact: true })).toBeDisabled();
    await form.getByLabel('录入第 201 行', { exact: true }).uncheck();
    await form.getByRole('button', { name: '确认新增', exact: true }).click();
    await expect(form.getByText('已创建 200 条，跳过 1 条。')).toBeVisible();
    expect(
      await page.evaluate(
        async (systemId) =>
          (await window.desktop.snapshot()).resources.filter(
            (r) => r.systemId === systemId && r.name.startsWith('规模-'),
          ).length,
        capSystemId,
      ),
    ).toBe(200);
    await form.getByRole('button', { name: '完成', exact: true }).click();
  } finally {
    await restoreDefaultDisplay(page);
  }
});

test('批量录入覆盖全部十类对象、按所属对象查重、失败整批回滚与退出解锁保存保护', async ({
  app,
  page,
}) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  const onError = (e: Error) => errors.push(e.message);
  page.on('pageerror', onError);
  try {
    await page.setViewportSize(DEFAULT_VIEWPORT);
    await page.getByRole('menuitem', { name: '台账', exact: true }).waitFor();
    await ensureBulkVaultUnlocked(page);
    const seed = await seedBulkSystem(page, '批量十类回滚验收');
    await openFreshSystemLedger(page, '批量十类回滚验收');

    // 1. 全部十类可直接录入，账号按所属对象查重，服务与节点保存环境
    for (const kind of [
      'access',
      'server',
      'database',
      'redis',
      'other',
      'service',
      'job',
      'backup',
      'account',
      'node',
    ]) {
      await page.getByRole('button', { name: '批量录入', exact: true }).click();
      const form = bulkDialog(page);
      await selectChoice(form.getByLabel('批量条目类型'), kind);
      if (kind !== 'account') await selectChoice(form.getByLabel('批量环境'), seed.environmentId);
      if (kind === 'account')
        await selectChoice(form.getByLabel('批量所属对象'), `resource:${seed.serverId}`);
      if (kind === 'node')
        await selectChoice(form.getByLabel('批量所属对象'), `service:${seed.serviceId}`);
      await form
        .getByLabel('第 1 行名称', { exact: true })
        .fill(kind === 'account' ? '运维账号' : `手填-${kind}`);
      await form.getByLabel('第 1 行说明').fill(`${kind} 说明`);
      if (kind === 'account') {
        await form.getByLabel('第 1 行用户名').fill('operator');
        await expect(form.getByLabel('疑似重复，仍新增独立记录')).toHaveCount(0);
      }
      if (kind === 'access')
        await form.getByLabel('第 1 行地址／IP').fill('https://example.invalid/bulk');
      if (kind === 'service')
        await form.getByLabel('第 1 行代码仓库').fill('https://example.invalid/repo');
      if (kind === 'job' || kind === 'backup') {
        await form.getByLabel('第 1 行频率').fill('每天');
        await selectChoice(form.getByLabel('第 1 行状态'), 'active');
        // Returning to the default must not send an invalid empty status to the main process.
        await selectChoice(form.getByLabel('第 1 行状态'), '');
      }
      if (kind === 'node') {
        await selectChoice(form.getByLabel('第 1 行运行方式'), 'scheduled');
        await form.getByLabel('第 1 行节点数量').fill('2～4');
      }
      await form.getByRole('button', { name: '确认新增', exact: true }).click();
      await expect(form.getByText('已创建 1 条，跳过 0 条。')).toBeVisible();
      await form.getByRole('button', { name: '完成', exact: true }).click();
    }
    const snapshot = await page.evaluate(() => window.desktop.snapshot());
    expect(
      snapshot.resources.filter((r) => r.systemId === seed.systemId && r.name.startsWith('手填-')),
    ).toHaveLength(4);
    const service = snapshot.services.find(
      (r) => r.systemId === seed.systemId && r.name === '手填-service',
    )!;
    expect(snapshot.scopes.find((s) => s.ownerId === service.id)?.environmentIds).toEqual([
      seed.environmentId,
    ]);
    const systemOps = snapshot.operations.filter((o) => o.systemId === seed.systemId);
    expect(systemOps).toHaveLength(2);
    expect(systemOps.every((r) => r.status === 'unverified' && r.frequency === '每天')).toBe(true);
    expect(snapshot.deploymentNodes.find((n) => n.serviceId === seed.serviceId)).toMatchObject({
      serviceId: seed.serviceId,
      environmentId: seed.environmentId,
      mode: 'scheduled',
      count: '2～4',
    });
    expect(snapshot.accounts.find((a) => a.resourceId === seed.serverId)?.username).toBe(
      'operator',
    );
    expect(errors).toEqual([]);

    // 2. 失败整批回滚，原生关闭保护草稿，全局保存等待解锁与提交
    await page.getByRole('button', { name: '批量录入', exact: true }).click();
    let form = bulkDialog(page);
    await selectChoice(form.getByLabel('批量条目类型'), 'service');
    await form.getByLabel('第 1 行名称', { exact: true }).fill('回滚服务');
    await form.getByRole('button', { name: '增加一行', exact: true }).click();
    await form.getByLabel('第 2 行名称', { exact: true }).fill('已有服务');
    await form.getByLabel('疑似重复，仍新增独立记录').check();
    await form.getByRole('button', { name: '确认新增', exact: true }).click();
    await expect(form.getByRole('alert')).toContainText('同名服务');
    expect(
      await page.evaluate(
        async (systemId) =>
          (await window.desktop.snapshot()).services.some(
            (s) => s.systemId === systemId && s.name === '回滚服务',
          ),
        seed.systemId,
      ),
    ).toBe(false);
    await expect(form.getByLabel('第 1 行名称', { exact: true })).toHaveValue('回滚服务');
    await form.getByLabel('第 2 行名称', { exact: true }).fill('修正服务');
    await form.getByRole('button', { name: '确认新增', exact: true }).click();
    await expect(form.getByText('已创建 2 条，跳过 0 条。')).toBeVisible();
    await form.getByRole('button', { name: '完成', exact: true }).click();

    await page.getByRole('button', { name: '批量录入', exact: true }).click();
    form = bulkDialog(page);
    await selectChoice(form.getByLabel('批量条目类型'), 'server');
    await form.getByLabel('第 1 行名称', { exact: true }).fill('退出保护服务器');
    const message = await app.evaluate(
      ({ BrowserWindow, dialog }) =>
        new Promise<string>((resolve) => {
          const original = dialog.showMessageBox;
          dialog.showMessageBox = (async (...args: any[]) => {
            dialog.showMessageBox = original;
            resolve(args[args.length - 1].message);
            return { response: 0, checkboxChecked: false };
          }) as typeof dialog.showMessageBox;
          BrowserWindow.getAllWindows()[0].close();
        }),
    );
    expect(message).toContain('批量资料尚未提交');
    await expect(form.getByLabel('第 1 行名称', { exact: true })).toHaveValue('退出保护服务器');
    await form.getByRole('button', { name: '继续校对', exact: true }).click();
    await form.getByLabel('第 1 行密码（加密）').fill('fictional-await-secret');
    await page.evaluate(() => window.desktop.lockVault());
    await form.getByRole('button', { name: '确认新增', exact: true }).click();
    const unlock = page.getByRole('dialog', { name: '解锁秘密', exact: true });
    await expect(unlock).toBeVisible();
    const flushed = app.evaluate(
      ({ BrowserWindow, ipcMain }) =>
        new Promise<string | null>((resolve) => {
          const token = 'bulk-entry-test-flush';
          const handler = (_event: unknown, received: string, error: string | null) => {
            if (received !== token) return;
            ipcMain.removeListener('flushed', handler);
            resolve(error);
          };
          ipcMain.on('flushed', handler);
          BrowserWindow.getAllWindows()[0].webContents.send('flush', token);
        }),
    );
    await unlock.getByLabel('主密码', { exact: true }).fill(BULK_MASTER_PASSWORD);
    await unlock.getByRole('button', { name: '解锁', exact: true }).click();
    expect(await flushed).toBeNull();
    await expect(form.getByText('已创建 1 条，跳过 0 条。')).toBeVisible();
    expect(
      await page.evaluate(
        async (systemId) =>
          (await window.desktop.snapshot()).resources.filter(
            (r) => r.systemId === systemId && r.name === '退出保护服务器',
          ).length,
        seed.systemId,
      ),
    ).toBe(1);
    await form.getByRole('button', { name: '完成', exact: true }).click();
  } finally {
    page.off('pageerror', onError);
    await ensureBulkVaultUnlocked(page).catch(() => {});
    await restoreDefaultDisplay(page);
  }
});

test('文件导入复核工作台：跳过和恢复候选立即刷新匹配与进度，窄屏键盘流只保存保留项', async ({
  app,
  page,
}) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cwb-import-review-'));
  const file = path.join(tempDir, '同批地址.csv');
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body);
    const content = messages.at(-1).content;
    const result = content.includes('"blocks"')
      ? {
          candidates: JSON.parse(content)
            .blocks[0].rows.slice(1)
            .map((row: object[], i: number) => ({
              key: 'entry' + i,
              kind: 'access',
              name: row[1],
              addresses: [{ label: row[1], url: row[2] }],
            })),
        }
      : { name: '样例门户', address: 'https://demo.example.invalid' };
    response.setHeader('Content-Type', 'text/event-stream');
    response.end(
      'data: ' +
        JSON.stringify({
          choices: [{ delta: { content: JSON.stringify(result) }, finish_reason: 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await page.setViewportSize(DEFAULT_VIEWPORT);
    await fs.writeFile(
      file,
      '类型,名称,地址\n访问入口,演示主入口,https://shared.example.invalid\n访问入口,演示备用入口,https://shared.example.invalid\n',
    );
    const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
    const reviewSystemId = await page.evaluate(async (endpoint) => {
      const { desktop } = window;
      const systemId = (await desktop.mutate({ type: 'system.save', name: '校对样例' })).createdId!;
      const production = await desktop.mutate({ type: 'environment.save', systemId, name: '生产' });
      await desktop.mutate({ type: 'environment.save', systemId, name: '仿真' });
      await desktop.mutate({
        type: 'access.save',
        systemId,
        environmentId: production.createdId!,
        name: '演示主入口',
        addresses: [{ label: '生产地址', url: 'https://existing.example.invalid' }],
      });
      await desktop.agent.saveProvider({
        baseUrl: endpoint,
        protocol: 'openai-compatible',
        name: '本机测试服务',
        models: ['fixture-chat'],
        defaultModel: 'fixture-chat',
      });
      return systemId;
    }, endpoint);
    await app.evaluate(({ dialog }, filePath) => {
      (globalThis as any).__origShowOpenDialog = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
    }, file);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await openFreshSystemLedger(page, '校对样例');
    await button('智能导入').click();
    await button('选择文件').click();
    await button('开始提取').click();
    const panel = page.getByRole('complementary', { name: '工作台 Agent 导入纠偏' });
    await expect(panel).toContainText('本次对话仅在内存');
    await panel.getByRole('button', { name: '返回校对' }).click();
    const first = button('编辑候选 演示主入口（演练）');
    const second = button('编辑候选 演示备用入口');
    const matches = page.getByRole('region', { name: '疑似重复对象' });
    const summary = page.getByRole('region', { name: '保存前汇总' });
    await expect(button('疑似重复 2')).toBeVisible();
    await expect(matches).toContainText('2 个匹配');
    await expect(button('保留为新增')).toHaveCount(0);
    await button('修改名称').click();
    await page.getByLabel('候选名称', { exact: true }).fill('演示主入口（演练）');
    await button('保留为新增').click();
    await page.getByLabel('候选说明', { exact: true }).fill('保留本行编辑');
    await button('确认本条并看下一条').click();
    await expect(second).toHaveAttribute('aria-current', 'true');
    await button('跳过本条').press('Enter');
    await expect(summary).toContainText('已跳过');
    await button('修改第 1 条').click();
    await expect(button('疑似重复 0')).toBeVisible();
    await expect(first).toContainText('已校对');
    await expect(matches).toHaveCount(0);

    const wide = page.viewportSize() ?? { width: 1280, height: 800 };
    await page.setViewportSize({ width: 560, height: 700 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await button('返回候选清单').click();
    await expect(second).toContainText('已跳过');
    await second.press('Enter');
    await expect(matches).toHaveCount(0);
    await button('恢复校对').press('Enter');
    await expect(page.getByRole('heading', { name: '演示备用入口', exact: true })).toBeFocused();
    await expect(matches).toContainText('演示主入口');
    await page.setViewportSize(wide);
    await expect(first).toContainText('待处置');
    await first.click();
    const scope = page.getByRole('combobox', { name: '候选适用环境' });
    await scope.click();
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option')
      .filter({ hasText: '仿真' })
      .click();
    await scope.press('Escape');
    await button('疑似重复 2').click();
    await second.click();
    await button('跳过本条').click();
    await expect(button('疑似重复 0')).toBeVisible();
    await expect(page.getByRole('heading', { name: '当前筛选已核对完' })).toBeFocused();
    await button('返回全部待核对').click();
    await expect(matches).toHaveCount(0);
    if (!(await page.getByLabel('候选说明', { exact: true }).isVisible()))
      await page.getByText('编辑候选字段与附属资料', { exact: true }).click();
    await expect(page.getByLabel('候选说明', { exact: true })).toHaveValue('保留本行编辑');
    await button('确认并查看汇总').click();
    await button('恢复第 2 条校对').click();
    await expect(button('疑似重复 2')).toBeVisible();
    await expect(first).toContainText('待处置');
    await button('跳过本条').click();
    await expect(summary).toContainText('已跳过');
    await button('确认保存所选台账').click();
    await expect(page.getByText(/已新增 1 条台账/)).toBeVisible();
    const saved = await page.evaluate(
      async (systemId) =>
        (await window.desktop.snapshot()).accessEntries.filter((r) => r.systemId === systemId),
      reviewSystemId,
    );
    expect(saved.map((r) => r.addresses[0].url).sort()).toEqual([
      'https://existing.example.invalid',
      'https://shared.example.invalid',
    ]);
    expect(saved.find((r) => r.notes === '保留本行编辑')?.name).toBe('演示主入口（演练）');
  } finally {
    await page
      .evaluate(async () => {
        const state = await window.desktop.localLedgerImport.state();
        if (state.job) {
          await window.desktop.localLedgerImport.discard(state.job.id).catch(() => {});
        }
        const provider = (await window.desktop.agent.state()).providers.find(
          (p) => p.name === '本机测试服务',
        );
        if (provider) await window.desktop.agent.deleteProvider(provider.id);
      })
      .catch(() => {});
    await app
      .evaluate(({ dialog }) => {
        if ((globalThis as any).__origShowOpenDialog) {
          dialog.showOpenDialog = (globalThis as any).__origShowOpenDialog;
          delete (globalThis as any).__origShowOpenDialog;
        }
      })
      .catch(() => {});
    await restoreDefaultDisplay(page);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

type ImportStep = { content?: string; tool_calls?: unknown[] };
function callStep(name: string, args: object): ImportStep {
  return {
    tool_calls: [
      {
        index: 0,
        type: 'function',
        id: 'step-' + name,
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  };
}
async function withModel(
  page: Page,
  steps: ((payload: string) => ImportStep)[],
  run: (calls: string[]) => Promise<void>,
) {
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push(body);
    const delta = steps.shift()?.(body) ?? { content: '已完成。' };
    res.setHeader('Content-Type', 'text/event-stream');
    res.end(
      'data: ' +
        JSON.stringify({
          choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
  const id = await page.evaluate(async (baseUrl) => {
    const provider = await window.desktop.agent.saveProvider({
      baseUrl,
      name: '演练模型',
      protocol: 'openai-compatible',
      defaultModel: 'mock',
      models: ['mock'],
    });
    await window.desktop.agent.updateSettings({
      defaultProviderId: provider.id,
      defaultModel: 'mock',
      capabilities: { ledgerWrite: true },
    });
    return provider.id;
  }, endpoint);
  try {
    await restoreDefaultDisplay(page);
    await run(calls);
  } finally {
    await page
      .evaluate(async (id) => {
        const api = window.desktop.localLedgerImport;
        const job = (await api.state()).job;
        if (job) await api.discard(job.id);
        await window.desktop.agent.deleteProvider(id);
      }, id)
      .catch(() => {});
    server.closeAllConnections();
    server.close();
    await restoreDefaultDisplay(page);
  }
}
test('粘贴文本后在侧栏建环境、纠偏与撤销，窄屏复查后批量确认无冲突项', async ({ page }) => {
  const system = await seedBulkSystem(page, '粘贴演练');
  let ids: string[] = [];
  const adjust = () =>
    callStep('edit_draft', {
      action: 'change',
      ids,
      newEnvironment: '隔离演练',
      tags: ['等待发布'],
    });
  await withModel(
    page,
    [
      () => ({
        content: JSON.stringify({
          candidates: [
            { key: 'one', kind: 'service', name: { source: 's1', value: '订单清分' } },
            { key: 'two', kind: 'service', name: { source: 's1', value: '仓库出库' } },
          ],
        }),
      }),
      adjust,
      () => ({ content: '已映射到演练环境。' }),
      adjust,
      () => ({ content: '已重新映射。' }),
    ],
    async (calls) => {
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await openFreshSystemLedger(page, '粘贴演练');
      await button('智能导入').click();
      await page.getByLabel('粘贴文本', { exact: true }).fill('服务有订单清分和仓库出库');
      await button('本机预检').click();
      await button('开始提取').click();
      const panel = page.getByLabel('工作台 Agent 导入纠偏');
      await expect(panel).toBeVisible();
      ids = await page.evaluate(async () =>
        (await window.desktop.localLedgerImport.state()).job!.candidates.map((c) => c.id),
      );
      expect(ids).toHaveLength(2);
      await panel.getByLabel('导入纠偏指令').fill('两条都改成隔离演练，加上等待发布标签');
      await button('发送纠偏指令').click();
      await expect(panel).toContainText('修改 2 条');
      await button('撤销此次调整').click();
      await expect(panel).toContainText('已撤销上次调整');
      await page.setViewportSize({ width: 590, height: 780 });
      await page.emulateMedia({ colorScheme: 'dark', contrast: 'more', reducedMotion: 'reduce' });
      await panel.getByLabel('导入纠偏指令').fill('再改一次');
      await panel.getByLabel('导入纠偏指令').press('Enter');
      await expect(panel).toContainText('已重新映射');
      await button('返回校对').click();
      await button('预览无冲突项（2）').click();
      const preview = page.getByRole('dialog', { name: '预览无冲突新增' });
      await expect(preview).toContainText('仓库出库');
      await page.keyboard.press('Escape');
      await expect(preview).toBeHidden();
      await button('预览无冲突项（2）').click();
      await button('确认全部无冲突项').click();
      await expect(page.getByLabel('保存前汇总')).toContainText('隔离演练');
      await button('确认保存所选台账').click();
      await expect(page.getByText(/已新增 2 条台账/)).toBeVisible();
      const snapshot = await page.evaluate(() => window.desktop.snapshot());
      expect(
        snapshot.services.filter((r) => r.systemId === system.systemId).map((r) => r.name),
      ).toEqual(expect.arrayContaining(['订单清分', '仓库出库']));
      expect(snapshot.environments.filter((e) => e.name === '隔离演练')).toHaveLength(1);
      expect(calls).toHaveLength(5);
    },
  );
});
test('普通 Agent 只给草稿卡片，点开跳转校对台后才能新增服务', async ({ page }) => {
  const { systemId } = await seedBulkSystem(page, '卡片演练');
  await withModel(
    page,
    [
      () =>
        callStep('host__ledger__draft', {
          systemId,
          candidates: [{ kind: 'service', name: '批次对账' }],
        }),
    ],
    async () => {
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await button('切换工作台 Agent').click();
      const panel = page.getByLabel('工作台 Agent 对话面板');
      await panel.getByLabel('输入给工作台 Agent 的消息').fill('给卡片演练整理一份台账草稿');
      await panel.getByRole('button', { name: '发送', exact: true }).click();
      await panel.getByRole('button', { name: '确认执行', exact: true }).click();
      const card = button('打开校对台');
      await expect(card).toBeVisible();
      await expect(page.getByLabel('智能导入 · 校对后保存')).toBeHidden();
      expect(
        (await page.evaluate(() => window.desktop.snapshot())).services.some(
          (s) => s.name === '批次对账',
        ),
      ).toBe(false);
      await card.click();
      await page
        .getByLabel('工作台 Agent 导入纠偏')
        .getByRole('button', { name: '返回校对' })
        .click();
      await expect(button('编辑候选 批次对账')).toBeVisible();
      const scope = page.getByRole('combobox', { name: '候选适用环境' });
      await scope.click();
      await page
        .locator('.ant-select-dropdown:visible .ant-select-item-option')
        .filter({ hasText: '系统通用' })
        .click();
      await scope.press('Escape');
      await button('确认并查看汇总').click();
      await button('确认保存所选台账').click();
      await expect(page.getByText(/已新增 1 条台账/)).toBeVisible();
    },
  );
});

async function selectLocalFile(
  app: import('@playwright/test').ElectronApplication,
  page: Page,
  name: string,
  bytes: Buffer,
) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'import-source-'));
  const filename = path.join(folder, name);
  await fs.writeFile(filename, bytes);
  await app.evaluate(({ dialog }, file) => {
    const original = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => {
      dialog.showOpenDialog = original;
      return { canceled: false, filePaths: [file] };
    };
  }, filename);
  await page.getByRole('button', { name: '选择文件', exact: true }).click();
  return () => fs.rm(folder, { recursive: true, force: true });
}
test('锁定保留增量更新选择，重读原件恢复新账号密码，已有密码不变', async ({ app, page }) => {
  await ensureBulkVaultUnlocked(page);
  const { otherServerId } = await seedBulkSystem(page, '增量演练');
  const accountId = await page.evaluate(async (id) => {
    const existing = (await window.desktop.snapshot()).accounts.find((a) => a.resourceId === id)!;
    await window.desktop.saveSecret(existing.id, 'password', 'original-value');
    return existing.id;
  }, otherServerId);
  await withModel(
    page,
    [
      () => ({
        content: JSON.stringify({
          candidates: [
            {
              key: 'item',
              kind: 'server',
              name: { source: 's6', value: '另一台服务器' },
              accounts: [
                {
                  name: { source: 's8', value: '巡检' },
                  username: { source: 's9', value: 'auditor' },
                  passwordSource: 's10',
                },
              ],
            },
          ],
        }),
      }),
    ],
    async (calls) => {
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await openFreshSystemLedger(page, '增量演练');
      await button('智能导入').click();
      const cleanup = await selectLocalFile(
        app,
        page,
        '密码.csv',
        Buffer.from(
          '名称,环境,账号用途,用户名,密码\n另一台服务器,生产,巡检,auditor,locked-example-value\n',
        ),
      );
      try {
        await button('开始提取').click();
        await page
          .getByLabel('工作台 Agent 导入纠偏')
          .getByRole('button', { name: '返回校对' })
          .click();
        await expect(page.getByRole('button', { name: /预览无冲突项/ })).toHaveCount(0);
        await button('更新已有').click();
        const append = page.getByRole('checkbox', { name: /追加 账号.*auditor/ });
        await append.check();
        await page.evaluate(() => window.desktop.lockVault());
        await expect(append).toBeChecked();
        const recover = button('重新读取原文件恢复密码引用');
        await expect(recover).toBeVisible();
        await ensureBulkVaultUnlocked(page);
        await recover.click();
        await expect(recover).toBeHidden();
        await button('确认并查看汇总').click();
        await expect(page.getByLabel('保存前汇总')).toContainText('写入 1 个新密码');
        await button('确认保存所选台账').click();
        await expect(page.getByText(/已新增 0 条、更新 1 条/)).toBeVisible();
        const values = await page.evaluate(
          async ({ accountId, otherServerId }) => {
            const api = window.desktop;
            const added = (await api.snapshot()).accounts.find(
              (a) => a.resourceId === otherServerId && a.username === 'auditor',
            )!;
            return [
              await api.readSecret(accountId, 'password'),
              await api.readSecret(added.id, 'password'),
            ];
          },
          { accountId, otherServerId },
        );
        expect(values).toEqual(['original-value', 'locked-example-value']);
        expect(calls.join()).not.toMatch(/locked-example-value|original-value/);
      } finally {
        await cleanup();
      }
    },
  );
});
test('云端图片高风险二次确认，Esc 返回后再次授权，识别文本脱敏', async ({ app, page }) => {
  await seedBulkSystem(page, '图片演练');
  const id = await page.evaluate(async () => {
    const service = await window.desktop.agent.saveProvider({
      name: '远端演练',
      protocol: 'openai-compatible',
      baseUrl: 'https://cloud.invalid/v1',
      models: ['mock'],
      defaultModel: 'mock',
      confirmCloudConsent: true,
    });
    await window.desktop.agent.updateSettings({
      defaultProviderId: service.id,
      defaultModel: 'mock',
    });
    await window.desktop.knowledge.saveParser({
      enabled: true,
      kind: 'docling',
      baseUrl: 'https://parse.invalid',
      model: '',
      providerId: null,
      confirmCloudConsent: true,
    });
    return service.id;
  });
  await app.evaluate(({ net }) => {
    const state = globalThis as any;
    state.importOriginal = net.fetch;
    state.importCalls = [];
    net.fetch = async (url, init) => {
      state.importCalls.push([String(url), String(init?.body)]);
      if (String(url).startsWith('https://parse.invalid'))
        return Response.json({ document: { md_content: '订单清分\n密码：private-image-value' } });
      if (!String(url).startsWith('https://cloud.invalid')) throw Error('Unexpected destination');
      const content = JSON.stringify({
        candidates: [{ key: 'one', kind: 'service', name: { source: 's1', value: '订单清分' } }],
      });
      return new Response(
        'data: ' +
          JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) +
          '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    };
  });
  const requests = () => app.evaluate(() => (globalThis as any).importCalls as string[][]);
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  await openFreshSystemLedger(page, '图片演练');
  await button('智能导入').click();
  const cleanup = await selectLocalFile(
    app,
    page,
    '截图.png',
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  try {
    await page.emulateMedia({ colorScheme: 'dark', contrast: 'more', reducedMotion: 'reduce' });
    const consent = page.getByRole('checkbox', { name: '允许本次导入外发至上述服务' });
    await expect(consent).toBeVisible();
    await expect(button('开始提取')).toBeDisabled();
    await consent.check();
    await button('开始提取').click();
    const warning = page.getByRole('dialog', { name: /高风险操作/ });
    await expect(warning).toContainText('明文凭据');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    for (const attr of ['high-contrast', 'reduce-transparency', 'reduce-motion'])
      await expect(page.locator('html')).toHaveAttribute('data-' + attr, 'true');
    await expect(button('确认上传未脱敏原件')).toBeInViewport();
    await page.emulateMedia({ colorScheme: 'light' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.keyboard.press('Escape');
    await expect(warning).toBeHidden();
    await expect(button('开始提取')).toBeFocused();
    expect(await requests()).toEqual([]);
    await button('开始提取').click();
    await button('确认上传未脱敏原件').click();
    await expect(page.getByLabel('工作台 Agent 导入纠偏')).toBeVisible();
    const calls = await requests();
    expect(calls).toHaveLength(2);
    expect(calls[1][1]).toContain('订单清分');
    expect(calls[1][1]).not.toContain('private-image-value');
    await button('返回校对').click();
    await button('返回技术台账').click();
    await button('放弃并关闭').click();
  } finally {
    await restoreDefaultDisplay(page);
    await app.evaluate(({ net }) => {
      net.fetch = (globalThis as any).importOriginal;
      delete (globalThis as any).importCalls;
      delete (globalThis as any).importOriginal;
    });
    await cleanup();
    await page.evaluate(async (id) => {
      const api = window.desktop.localLedgerImport;
      const job = (await api.state()).job;
      if (job) await api.discard(job.id);
      await window.desktop.agent.deleteProvider(id);
      await window.desktop.knowledge.saveParser({
        enabled: false,
        kind: 'docling',
        baseUrl: 'https://parse.invalid',
        providerId: null,
        model: '',
      });
    }, id);
  }
});
test('设置显式迁入旧分析服务，保留本机模型目录，迁入后不重复提示', async ({ app, page }) => {
  const root = await app.evaluate(({ app }) => app.getPath('userData'));
  const old = path.join(root, 'analysis-models.json');
  const dir = path.join(root, 'local-models');
  const fixture = path.join(dir, 'test-model');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(fixture, 'retained');
  await fs.writeFile(
    old,
    JSON.stringify({
      service: {
        name: '历史远端',
        endpoint: 'https://legacy.invalid/v1',
        model: 'fixture',
        revision: '1',
        secret: '',
      },
    }),
  );
  await ensureBulkVaultUnlocked(page);
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await expect(page.getByRole('tab', { name: '分析模型' })).toHaveCount(0);
  await page.getByRole('tab', { name: '工作台 Agent' }).click();
  const migrate = page.getByRole('button', { name: '一键迁入模型服务' });
  await expect(migrate).toBeVisible();
  await expect(page.getByText(/请先确认其他程序不再依赖/)).toContainText(dir);
  await migrate.click();
  await expect(migrate).toBeHidden();
  await expect(page.getByText(/服务已迁入/)).toBeVisible();
  expect(await fs.readFile(fixture, 'utf8')).toBe('retained');
  const state = await page.evaluate(() => window.desktop.agent.state());
  const provider = state.providers.find((p) => p.name === '历史远端')!;
  expect(provider.cloudConsentAt).toBeNull();
  await page.evaluate((id) => window.desktop.agent.deleteProvider(id), provider.id);
});
test('知识库多选 Markdown 和文本，保存来源引用后从应用部署跳回文档', async ({ app, page }) => {
  await seedBulkSystem(page, '引用演练');
  const folder = path.join(
    await app.evaluate(({ app }) => app.getPath('userData')),
    'data',
    'Knowledge',
  );
  await fs.writeFile(path.join(folder, '服务手册.md'), '分仓查询');
  await fs.writeFile(path.join(folder, '交接备注.txt'), '分仓查询的交接备注');
  await page.evaluate(async () => {
    const space = (await window.desktop.snapshot()).knowledgeSpaces![0];
    await window.desktop.agent.updateSettings({ authorizedSpaces: { [space.id]: 'all' } });
  });
  await withModel(
    page,
    [
      () => ({
        content: JSON.stringify({
          candidates: [
            {
              key: 'entry',
              kind: 'service',
              name: { source: 's1', value: '分仓查询' },
              notes: { source: 's2', value: '交接备注' },
            },
          ],
        }),
      }),
    ],
    async (calls) => {
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      await page.getByRole('menuitem', { name: '知识库', exact: true }).click();
      await button('刷新目录').click();
      await expect(button('文档 服务手册')).toBeVisible();
      await button('多选提取台账').click();
      const select = page.getByRole('combobox', { name: '待提取文档' });
      await select.click();
      for (const name of ['服务手册.md', '交接备注.txt'])
        await page
          .locator('.ant-select-dropdown:visible .ant-select-item-option')
          .filter({ hasText: name })
          .click();
      await select.press('Escape');
      await selectChoice(page.getByLabel('导入到系统', { exact: true }), { label: '引用演练' });
      await button('继续导入').click();
      await button('开始提取').click();
      await page
        .getByLabel('工作台 Agent 导入纠偏')
        .getByRole('button', { name: '返回校对' })
        .click();
      expect(calls.join()).toContain('分仓查询的交接备注');
      await button('确认并查看汇总').click();
      await page.getByRole('checkbox', { name: /服务手册/ }).check();
      await page.getByRole('checkbox', { name: /交接备注/ }).check();
      await button('确认保存所选台账').click();
      await button('完成').click();
      await openLedgerRecord(page, '应用部署', '分仓查询');
      const docs = page.getByLabel('操作文档');
      await expect(docs).toContainText('交接备注');
      await docs.getByRole('button', { name: /服务手册/ }).click();
      await expect(button('提取台账')).toBeVisible();
    },
  );
});
