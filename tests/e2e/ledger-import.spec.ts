import { selectChoice, expectSelectValue } from './antd-controls';
import { openSystemLedger } from './ledger-actions';
import { test as isolatedTest, expect, type ElectronApplication, type Page } from '@playwright/test';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { electron } from './launch';
import { sharedDesktopTests } from './shared-desktop';
import { createLedgerImportFixtures } from '../fixtures/ledger-import';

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
      async () => (await window.desktop.mutate({ type: 'system.save', name: '粘贴映射验收' }))
        .createdId!,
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
      async () => (await window.desktop.mutate({ type: 'system.save', name: '映射上限验收' }))
        .createdId!,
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
    await expect(form.getByRole('region', { name: '待追加表格预览', exact: true })).not.toContainText(
      'fictional-mapping-secret',
    );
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
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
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
      const service = { endpoint, name: '本机测试服务', model: 'fixture-chat' };
      await desktop.localLedgerImport.testService(service, 'extract');
      await desktop.localLedgerImport.saveService(service);
      return systemId;
    }, endpoint);
    await app.evaluate(({ dialog }, filePath) => {
      (globalThis as any).__origShowOpenDialog = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
    }, file);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await openFreshSystemLedger(page, '校对样例');
    await button('文件导入').click();
    await button('选择文件').click();
    await page.getByLabel('允许本文件交给指定第三方提取').check();
    await selectChoice(page.getByLabel('本次提取服务', { exact: true }), { label: '本机测试服务' });
    await button('使用本机测试服务提取此文件').click();

    const first = button('编辑候选 演示主入口');
    const second = button('编辑候选 演示备用入口');
    const matches = page.getByRole('region', { name: '疑似重复对象' });
    const summary = page.getByRole('region', { name: '保存前汇总' });
    await expect(button('疑似重复 2')).toBeVisible();
    await expect(matches).toContainText('2 个匹配');
    await button('保留为新增').click();
    await page.getByText('编辑候选字段与附属资料', { exact: true }).click();
    await page.getByLabel('候选说明', { exact: true }).fill('保留本行编辑');
    await button('确认本条并看下一条').click();
    await expect(second).toHaveAttribute('aria-current', 'true');
    await button('跳过本条').press('Enter');
    await expect(summary).toContainText('已跳过');
    await button('修改第 1 条').click();
    await expect(button('疑似重复 1')).toBeVisible();
    await expect(first).toContainText('已校对');
    await expect(matches).toContainText('已有台账');
    await expect(matches).toHaveText(/1 个匹配/);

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
    expect(saved.find((r) => r.notes === '保留本行编辑')?.name).toBe('演示主入口');
  } finally {
    await page
      .evaluate(async () => {
        const state = await window.desktop.localLedgerImport.state();
        if (state.job) {
          await window.desktop.localLedgerImport.discard(state.job.id).catch(() => {});
        }
        await window.desktop.localLedgerImport.removeService().catch(() => {});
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

// --- Isolated mock-keychain tests ---

isolatedTest(
  '明确允许的文件可经兼容服务提取，已有台账、识别的密码和旧目标始终留在本机',
  async ({}, info) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cwb-compatible-import-'));
    const filename =
      '业务管理平台交接清单（测试环境与仿真环境）—服务器、服务及访问入口汇总（示例）.csv';
    const file = path.join(directory, filename),
      calls: string[] = [];
    const server = createServer(async (req, res) => {
      if (
        req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' ||
        req.headers.authorization !== 'Bearer fixture-service-key'
      ) {
        res.writeHead(403).end();
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push(body);
      const { messages } = JSON.parse(body);
      const content = messages.at(-1).content;
      let reply: unknown = { ok: true };
      if (content.includes('样例门户'))
        reply = { name: '样例门户', address: 'https://demo.example.invalid' };
      if (content.includes('"blocks"')) {
        const rows = JSON.parse(content).blocks[0].rows;
        const name = rows[1][1],
          url = rows[1][2];
        reply = {
          candidates: [
            {
              key: 'entry1',
              kind: 'access',
              name: { source: name.source, value: name.value },
              addresses: [
                {
                  label: { source: name.source, value: name.value },
                  url: { source: url.source, value: url.value },
                },
              ],
            },
          ],
        };
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: JSON.stringify(reply) },
            },
          ],
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    const env: Record<string, string> = {
      ...process.env,
      CLEVER_WORKBENCH_DATA_DIR: directory,
    };
    if (process.platform === 'darwin') env.CWB_TEST_MOCK_KEYCHAIN = '1';
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await electron.launch({ args: ['.'], env });
    try {
      await fs.writeFile(
        file,
        '类型,名称,地址,密码\n访问入口,公开入口,https://new.example.invalid,known-secret-fixture\n',
      );
      const page = await app.firstWindow();
      await page.evaluate(async () => {
        const id = (
          await window.desktop.mutate({ type: 'system.save', name: 'PRIVATE-SYSTEM-FIXTURE' })
        ).createdId!;
        const environment = await window.desktop.mutate({
          type: 'environment.save',
          systemId: id,
          name: 'PRIVATE-ENV-FIXTURE',
        });
        await window.desktop.mutate({ type: 'environment.save', systemId: id, name: '仿真' });
        await window.desktop.mutate({
          type: 'access.save',
          systemId: id,
          environmentId: environment.createdId!,
          name: '公开入口',
          notes: 'PRIVATE-OLD-NOTES',
          addresses: [{ label: '访问地址', url: 'https://private-old.example.invalid' }],
        });
      });
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
      }, file);
      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      await page.getByRole('button', { name: '文件导入', exact: true }).click();
      const setup = page.getByRole('region', { name: '导入设置', exact: true });
      await expect(setup.getByRole('button', { name: '选择文件' })).toBeEnabled();
      await page.screenshot({ path: info.outputPath('setup-empty.png'), animations: 'disabled' });
      await page.getByRole('button', { name: '选择文件', exact: true }).click();
      await expect(page.getByText(filename, { exact: true })).toHaveCount(1);
      await expect(setup.getByText('已在本机解析', { exact: true })).toBeVisible();
      await expect(setup.getByLabel('允许本文件交给指定第三方提取')).toHaveCount(0);
      await expect(setup.getByRole('button', { name: '开始本地分析' })).toHaveCount(0);
      const runtime = await page.evaluate(() => window.desktop.localLedgerImport.detectOllama());
      const localAction = setup.getByRole('button', {
        name: runtime.phase === 'missing' ? '前往安装 Ollama' : '启动 Ollama',
        exact: true,
      });
      await expect(localAction).toBeEnabled();
      await setup.screenshot({
        path: info.outputPath('setup-selected.png'),
        animations: 'disabled',
        scale: 'css',
      });
      const before = page.viewportSize();
      await page.setViewportSize({ width: 560, height: 640 });
      await page.emulateMedia({ colorScheme: 'dark', contrast: 'more', reducedMotion: 'reduce' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      expect(await setup.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      const nameBox = await setup.getByText(filename, { exact: true }).boundingBox();
      const resetBox = await setup.getByRole('button', { name: '清空重选' }).boundingBox();
      expect(
        nameBox &&
          resetBox &&
          (nameBox.x + nameBox.width <= resetBox.x + 1 ||
            nameBox.y + nameBox.height <= resetBox.y + 1),
      ).toBe(true);
      await localAction.scrollIntoViewIfNeeded();
      await expect(localAction).toBeInViewport();
      await page.screenshot({ path: info.outputPath('setup-narrow-dark.png') });
      await page.setViewportSize(before ?? { width: 1280, height: 800 });
      await page.emulateMedia({
        colorScheme: 'light',
        contrast: 'no-preference',
        reducedMotion: 'no-preference',
      });
      await page.getByRole('button', { name: '管理分析模型' }).click();
      await page.getByRole('button', { name: '第三方服务', exact: true }).click();
      await page.getByLabel('服务名称', { exact: true }).fill('测试网关');
      await page.getByLabel('远端模型名').fill('fixture-chat');
      await page.getByLabel('模型接口地址').fill('http://127.0.0.1:' + port + '/v1');
      await page.getByLabel('API Key（可选）', { exact: true }).fill('fixture-service-key');
      await page.getByRole('button', { name: '测试连接' }).click();
      await page.getByRole('button', { name: '测试台账提取' }).click();
      await page.getByRole('button', { name: '保存配置' }).click();
      await expect(page.getByRole('status').filter({ hasText: '服务配置已保存' })).toBeVisible();
      await page.screenshot({ path: info.outputPath('model-settings.png') });
      expect(await fs.readFile(path.join(directory, 'analysis-models.json'), 'utf8')).not.toContain(
        'fixture-service-key',
      );
      await page.getByRole('button', { name: '返回文件导入' }).click();
      await expect(page.getByText(filename, { exact: true }).first()).toBeVisible();
      const start = await page.evaluate(async () => ({
        s: await window.desktop.localLedgerImport.settings(),
        j: (await window.desktop.localLedgerImport.state()).job!,
      }));
      expect(start.s.service?.hasKey).toBe(true);
      expect(calls).toHaveLength(2);
      for (const p of [
        { fileId: start.j.id, allow: false, serviceRevision: start.s.service!.revision },
        { fileId: 'other-file', allow: true, serviceRevision: start.s.service!.revision },
        { fileId: start.j.id, allow: true, serviceRevision: 'old-service' },
      ]) {
        await expect(
          page.evaluate((p) => window.desktop.localLedgerImport.analyzeRemote(p as never), p),
        ).rejects.toThrow();
      }
      expect(calls).toHaveLength(2);
      await page.getByLabel('允许本文件交给指定第三方提取').check();
      await selectChoice(page.getByLabel('本次提取服务', { exact: true }), { label: '测试网关' });
      await page.getByRole('button', { name: '使用测试网关提取此文件' }).click();
      await page.getByRole('button', { name: '编辑候选 公开入口' }).click();
      await expect(page.getByText('完整同名', { exact: true })).toBeVisible();
      const scope = page.getByRole('combobox', { name: '候选适用环境' });
      async function setScope(label: string) {
        await scope.click();
        await page
          .locator('.ant-select-dropdown:visible .ant-select-item-option')
          .filter({ hasText: label })
          .click();
        await scope.press('Escape');
      }
      await setScope('仿真');
      await expect(page.getByRole('button', { name: '疑似重复 0', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '选为更新目标' })).toHaveCount(0);
      await setScope('系统通用');
      await expect(page.getByRole('button', { name: '疑似重复 1', exact: true })).toBeVisible();
      expect(calls).toHaveLength(3);
      expect(calls[2]).toContain('new.example.invalid');
      for (const v of [
        'PRIVATE-',
        'private-old.example.invalid',
        'known-secret-fixture',
        'fixture-service-key',
      ])
        expect(calls.join('')).not.toContain(v);
      await page.screenshot({ path: info.outputPath('duplicate-review.png') });
      await page.getByRole('button', { name: '保留为新增', exact: true }).click();
      await page.getByText('编辑候选字段与附属资料', { exact: true }).click();
      const section = page
        .locator('section.local-import-section')
        .filter({ has: page.getByRole('heading', { name: '访问地址', exact: true }) });
      await section.getByRole('button', { name: '增加地址' }).click();
      const second = section.getByLabel('地址 2 URL');
      await second.fill('sftp://files.example.invalid');
      await page.getByRole('button', { name: '确认并查看汇总' }).click();
      await expect(second).toBeFocused();
      await expect(section.getByRole('alert')).toContainText('地址仅支持 HTTP(S)');
      await second.fill('192.0.2.33:8080/demo/login.html');
      await second.press('Tab');
      await expect(second).toHaveValue('http://192.0.2.33:8080/demo/login.html');
      await expect(section.getByRole('alert')).toHaveCount(0);
      async function checkAddressButtons() {
        const input = (await second.boundingBox())!;
        const remove = (await section.getByRole('button', { name: '移除地址 2' }).boundingBox())!;
        expect(
          remove.x >= input.x + input.width + 5 || remove.y >= input.y + input.height + 5,
        ).toBe(true);
      }
      await checkAddressButtons();
      await section.screenshot({ path: info.outputPath('addresses-wide.png'), scale: 'css' });
      await page.getByRole('button', { name: '返回技术台账' }).click();
      const leave = page.getByRole('dialog', { name: '放弃本次导入？' });
      await expect(leave.getByRole('button', { name: '继续校对' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(leave).toHaveCount(0);
      await expect(page.getByRole('button', { name: '返回技术台账' })).toBeFocused();
      await expect(second).toHaveValue('http://192.0.2.33:8080/demo/login.html');
      await page.setViewportSize({ width: 500, height: 640 });
      await page.emulateMedia({ colorScheme: 'dark', contrast: 'more', reducedMotion: 'reduce' });
      await checkAddressButtons();
      await section.screenshot({ path: info.outputPath('addresses-narrow.png'), scale: 'css' });
      await section.getByRole('button', { name: '移除地址 2' }).click();
      await expect(second).toHaveCount(0);
      await page.setViewportSize(before ?? { width: 1280, height: 800 });
      await page.emulateMedia({
        colorScheme: 'light',
        contrast: 'no-preference',
        reducedMotion: 'no-preference',
      });
      await page.getByRole('button', { name: '选为更新目标' }).click();
      await page.getByLabel('替换 访问地址', { exact: true }).check();
      await page.getByRole('button', { name: '确认并查看汇总' }).click();
      await expect(page.getByLabel('保存前汇总')).toContainText(
        'https://private-old.example.invalid',
      );
      await page.screenshot({ path: info.outputPath('remote-summary.png') });
      await page.getByRole('button', { name: '确认保存所选台账' }).click();
      await expect(page.getByText(/已新增 0 条、更新 1 条/)).toBeVisible();
      expect(
        await page.evaluate(
          async () => (await window.desktop.snapshot()).accessEntries[0].addresses[0].url,
        ),
      ).toBe('https://new.example.invalid');
      expect(calls).toHaveLength(3);
    } finally {
      await app
        .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()))
        .catch(() => {});
      await app.close();
      await new Promise<void>((r) => server.close(() => r()));
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

isolatedTest.describe('真实 Ollama 文件导入', () => {
  isolatedTest.skip(
    process.env.CWB_TEST_REAL_OLLAMA !== '1',
    '需显式启用真实模型回归，并准备本机 Ollama 与模型缓存。',
  );
  let app: ElectronApplication, page: Page, directory: string, source: string;
  let environmentId: string;

  isolatedTest.beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cwb-real-import-'));
    const runtimeDirectory = process.env.CWB_TEST_OLLAMA_DIR;
    const models = process.env.CWB_TEST_OLLAMA_MODELS;
    if (!models) throw new Error('请设置 CWB_TEST_OLLAMA_MODELS，指向含测试模型的本地缓存。');
    await fs.symlink(models, path.join(directory, 'local-models'), 'dir');
    source = (await createLedgerImportFixtures(path.join(directory, 'fixtures')))[0].filename;
    const env: Record<string, string> = {
      ...process.env,
      CLEVER_WORKBENCH_DATA_DIR: directory,
      PATH: [runtimeDirectory, process.env.PATH].filter(Boolean).join(path.delimiter),
    };
    if (process.platform === 'darwin') env.CWB_TEST_MOCK_KEYCHAIN = '1';
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ args: ['.'], env });
    page = await app.firstWindow();
    await page.getByRole('menuitem', { name: '台账', exact: true }).waitFor();
    environmentId = await page.evaluate(async () => {
      const systemId = (await window.desktop.mutate({ type: 'system.save', name: '合成导入验收' }))
        .createdId!;
      const environment = (
        await window.desktop.mutate({ type: 'environment.save', systemId, name: '生产' })
      ).createdId!;
      await window.desktop.initializeVault('fictional-real-import-master');
      return environment;
    });
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await app.evaluate(({ dialog }, filename) => {
      // Only the native file picker is replaced; parsing, IPC, model process and storage are real.
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filename] });
    }, source);
  });

  isolatedTest.afterEach(async () => {
    if (app) {
      await app
        .evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().forEach((window) => window.destroy()),
        )
        .catch(() => {});
      await app.close();
    }
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });

  isolatedTest(
    '关闭窗口保留未复核导入，真实模型分析跨重载继续，人工校对保存且错误回滚与密码不外露',
    async ({}, info) => {
      isolatedTest.setTimeout(300_000);
      // 1. 即使导入弹窗没有打开，关闭窗口前仍保留尚未复核的导入
      await page.evaluate(async () => {
        const snapshot = await window.desktop.snapshot();
        await window.desktop.localLedgerImport.chooseFile({
          systemId: snapshot.systems[0].id,
          kind: 'all',
        });
      });
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.localLedgerImport.state())).job?.phase,
        )
        .toBe('ready');
      const outcome = await app.evaluate(async ({ dialog, BrowserWindow }) => {
        const target = BrowserWindow.getAllWindows()[0];
        let message = '';
        const original = dialog.showMessageBox;
        dialog.showMessageBox = async (...args: unknown[]) => {
          message = (args.at(-1) as { message: string }).message;
          return { response: 0, checkboxChecked: false };
        };
        try {
          target.close();
          const started = Date.now();
          while (!target.isDestroyed() && !message && Date.now() - started < 3000)
            await new Promise((resolve) => setTimeout(resolve, 25));
          return { closed: target.isDestroyed(), message };
        } finally {
          dialog.showMessageBox = original;
        }
      });
      expect(outcome.closed).toBe(false);
      expect(outcome.message).toContain('文件导入尚未确认');
      const readyState = await page.evaluate(() => window.desktop.localLedgerImport.state());
      expect(readyState.job?.phase).toBe('ready');
      expect(readyState.job?.sourceCount).toBeGreaterThan(0);
      await page.evaluate(async (id) => {
        await window.desktop.localLedgerImport.discard(id);
      }, readyState.job!.id);

      // 2. 真实模型分析跨渲染重载继续，人工校对后统一保存，错误回滚且密码不外露
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const open = () => page.getByRole('button', { name: '文件导入', exact: true }).click();
      const dialog = () => page.getByRole('main', { name: '文件导入 · 校对后保存', exact: true });
      await open();
      await dialog().getByRole('button', { name: '启动 Ollama', exact: true }).click();
      await expect
        .poll(
          async () =>
            (await page.evaluate(() => window.desktop.localLedgerImport.state())).runtime.phase,
        )
        .toBe('ready');
      await dialog().getByRole('button', { name: '选择文件', exact: true }).click();
      await expect(dialog().getByRole('button', { name: '开始本地分析', exact: true })).toBeEnabled(
        { timeout: 20_000 },
      );
      await page.keyboard.press('Escape');
      const leave = page.getByRole('dialog', { name: '放弃本次导入？' });
      await expect(leave.getByRole('button', { name: '继续校对', exact: true })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(leave).toHaveCount(0);
      await expect(dialog().getByRole('button', { name: '开始本地分析', exact: true })).toBeEnabled();
      await dialog().getByRole('button', { name: '开始本地分析', exact: true }).click();
      await expect(dialog().getByRole('button', { name: '取消分析', exact: true })).toBeVisible();
      const session = await page.evaluate(() => window.desktop.localLedgerImport.state());
      expect(session.job?.phase).toBe('analyzing');
      expect(JSON.stringify(session)).not.toContain('fixture-');
      await page.reload();
      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      await open();
      await expect(
        dialog().getByRole('button', { name: '编辑候选 跳板机', exact: true }),
      ).toBeVisible({ timeout: 180_000 });
      await expect(
        dialog().getByRole('button', { name: '编辑候选 制品仓库', exact: true }),
      ).toBeVisible();
      const prepared = await page.evaluate(() => window.desktop.localLedgerImport.state());
      expect(prepared.job?.id).toBe(session.job?.id);
      expect(prepared.job?.candidates).toHaveLength(2);
      expect(JSON.stringify(prepared)).not.toContain('fixture-');
      await dialog().getByRole('button', { name: '批量映射环境' }).click();
      const mapping = page.getByRole('dialog', { name: '批量映射环境' });
      await selectChoice(mapping.getByLabel('来源环境 生产', { exact: true }), { label: '生产' });
      if (await mapping.getByRole('button', { name: '应用映射' }).isEnabled())
        await mapping.getByRole('button', { name: '应用映射' }).click();
      else await page.keyboard.press('Escape');
      const repoRow = dialog().getByRole('button', { name: '编辑候选 制品仓库', exact: true });
      await repoRow.click({ position: { x: 3, y: 3 } });
      await expect(dialog().getByRole('heading', { name: '制品仓库', exact: true })).toBeVisible();
      await expect(repoRow).toHaveAttribute('aria-current', 'true');
      await dialog().getByRole('button', { name: '编辑候选 跳板机', exact: true }).press('Enter');
      await dialog().getByText('编辑候选字段与附属资料', { exact: true }).click();
      await expect(dialog().getByLabel('候选地址／IP', { exact: true })).toHaveValue('192.0.2.10');
      await expect(dialog().getByLabel('账号 1 用户名', { exact: true })).toHaveValue('000123');
      await expect(dialog().getByLabel('账号 1 密码（加密保存）', { exact: true })).toHaveAttribute(
        'type',
        'password',
      );
      await dialog().getByRole('button', { name: '确认本条并看下一条' }).click();
      await expect(dialog().getByRole('heading', { name: '制品仓库', exact: true })).toBeVisible();
      await dialog().getByText('编辑候选字段与附属资料', { exact: true }).click();
      await dialog().getByLabel('地址 1 URL', { exact: true }).fill('javascript:alert(1)');
      await dialog().getByRole('button', { name: '确认并查看汇总' }).click();
      await expect(
        dialog()
          .getByRole('alert')
          .filter({ hasText: /地址仅支持 HTTP|完整的 HTTP/ }),
      ).toBeVisible();
      const rollback = await page.evaluate(() => window.desktop.snapshot());
      expect(rollback.resources).toHaveLength(0);
      expect(rollback.accounts).toHaveLength(0);
      expect(rollback.accessEntries).toHaveLength(0);
      await dialog()
        .getByLabel('地址 1 URL', { exact: true })
        .fill('192.0.2.101:8080/docs/login.html');
      await dialog().getByRole('button', { name: '确认并查看汇总' }).click();
      await expect(
        dialog().getByRole('button', { name: '确认保存所选台账', exact: true }),
      ).toBeEnabled();
      await page.screenshot({ path: info.outputPath('file-import-light.png') });
      await page.setViewportSize({ width: 850, height: 680 });
      await page.emulateMedia({ colorScheme: 'dark', contrast: 'more', reducedMotion: 'reduce' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(page.locator('html')).toHaveAttribute('data-high-contrast', 'true');
      await expect(page.locator('html')).toHaveAttribute('data-reduce-transparency', 'true');
      await expect(page.locator('html')).toHaveAttribute('data-reduce-motion', 'true');
      expect(
        await dialog().evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      ).toBe(true);
      await page.screenshot({ path: info.outputPath('file-import-dark-narrow.png') });
      await dialog().getByRole('button', { name: '确认保存所选台账', exact: true }).click();
      await expect(
        dialog().getByText('已新增 2 条台账，所选内容全部保存。', { exact: true }),
      ).toBeVisible();
      const saved = await page.evaluate(async () => {
        const snapshot = await window.desktop.snapshot();
        const account = snapshot.accounts.find((item) => item.username === '000123')!;
        return {
          snapshot,
          password: await window.desktop.readSecret(account.id, 'password'),
          state: await window.desktop.localLedgerImport.state(),
        };
      });
      expect(saved.snapshot.resources).toHaveLength(1);
      expect(saved.snapshot.accessEntries).toHaveLength(1);
      expect(saved.snapshot.accessEntries[0].addresses[0].url).toBe(
        'http://192.0.2.101:8080/docs/login.html',
      );
      expect(saved.snapshot.resources[0].environmentId).toBe(environmentId);
      expect(saved.snapshot.accessEntries[0].environmentId).toBe(environmentId);
      expect(saved.password).toBe('fixture-ssh!23');
      expect(JSON.stringify(saved.snapshot)).not.toContain(saved.password);
      expect(saved.state.job?.sourceCount).toBe(0);
      expect(saved.state.job?.passwordSources).toEqual([]);
      await dialog().getByRole('button', { name: '完成', exact: true }).click();
      await expect(page.getByRole('button', { name: '文件导入', exact: true })).toBeFocused();
      expect(errors).toEqual([]);
    },
  );

  isolatedTest('模型标出明确迁移的地址差异，用户确认前旧值仍可读取', async () => {
    isolatedTest.setTimeout(360_000);
    const id = await page.evaluate(async (env) => {
      const s = await window.desktop.snapshot();
      return (
        await window.desktop.mutate({
          type: 'access.save',
          systemId: s.systems[0].id,
          environmentId: env,
          name: '合成文档门户',
          notes: '已有交接说明',
          addresses: [{ label: '访问地址', url: 'https://old.example.invalid' }],
        })
      ).createdId!;
    }, environmentId);
    await fs.writeFile(
      source,
      '类型,名称,地址,备注\n访问入口,合成文档门户,https://new.example.invalid,旧地址停用，入口迁移到新地址。\n',
    );
    await page.reload();
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await page.getByRole('button', { name: '文件导入', exact: true }).click();
    const dialog = page.getByRole('main', { name: '文件导入 · 校对后保存' });
    await dialog.getByRole('button', { name: '启动 Ollama', exact: true }).click();
    await dialog.getByRole('button', { name: '选择文件', exact: true }).click();
    await dialog.getByRole('button', { name: '开始本地分析', exact: true }).click();
    await expect(
      dialog.getByRole('button', { name: '编辑候选 合成文档门户', exact: true }),
    ).toBeVisible({ timeout: 240_000 });
    const job = await page.evaluate(
      async () => (await window.desktop.localLedgerImport.state()).job!,
    );
    const c = job.candidates[0];
    expect(c.kind).toBe('access');
    expect(c.advice?.targetId, JSON.stringify(c.advice)).toBe(id);
    expect(c.advice?.fields).toContain('url:' + c.addresses[0].id);
    expect(
      (await page.evaluate(() => window.desktop.snapshot())).accessEntries[0].addresses[0].url,
    ).toBe('https://old.example.invalid');
    await dialog.getByRole('button', { name: '更新已有', exact: true }).click();
    await expect(dialog.getByLabel('替换 访问地址', { exact: true })).toBeChecked();
    for (const box of await dialog.getByRole('checkbox', { name: '替换 说明', exact: true }).all())
      await box.uncheck();
    await dialog.getByRole('button', { name: '确认并查看汇总' }).click();
    await dialog.getByRole('button', { name: '确认保存所选台账', exact: true }).click();
    await expect(dialog.getByText(/已新增 0 条、更新 1 条/)).toBeVisible();
    const saved = (await page.evaluate(() => window.desktop.snapshot())).accessEntries;
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      id,
      environmentId,
      notes: '已有交接说明',
      addresses: [{ url: 'https://new.example.invalid' }],
    });
  });
});
