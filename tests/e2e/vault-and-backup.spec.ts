import { fillDate } from './antd-controls';
import { openLedgerRecord, openSystemAction, openSystemLedger } from './ledger-actions';
import { electron } from './launch';
import { test, expect, type ElectronApplication } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { Store } from '../../electron/store';
import { emptyContent } from '../../src/domain';

async function launchIsolated(prefix: string) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  let app = await electron.launch({ args: ['.'], env });
  const page = await app.firstWindow();
  return {
    directory,
    env,
    get app() {
      return app;
    },
    page,
    async relaunch() {
      await app.close().catch(() => {});
      app = await electron.launch({ args: ['.'], env });
      return { app, page: await app.firstWindow() };
    },
    async close() {
      await app.close().catch(() => {});
      await fs.rm(directory, { recursive: true, force: true });
    },
  };
}

function readZip(output: string) {
  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    yauzl.open(output, { lazyEntries: true }, (error, zip) => {
      if (error || !zip) return reject(error);
      const files = new Map<string, Buffer>();
      zip.on('error', reject);
      zip.on('end', () => resolve(files));
      zip.on('entry', (entry: yauzl.Entry) =>
        zip.openReadStream(entry, (error, stream) => {
          if (error || !stream) return reject(error);
          const chunks: Buffer[] = [];
          stream.on('data', (bytes) => chunks.push(bytes));
          stream.on('error', reject);
          stream.on('end', () => {
            files.set(entry.fileName, Buffer.concat(chunks));
            zip.readEntry();
          });
        }),
      );
      zip.readEntry();
    });
  });
}

test('主密码启用、保存秘密、重启按需解锁，解锁框明暗焦点与更改主密码重启生效', async ({}, testInfo) => {
  test.setTimeout(90_000);
  const session = await launchIsolated('workbench-vault-lifecycle-');
  try {
    let { app, page } = session;
    const accountId = await page.evaluate(async () => {
      const systemId = (await window.desktop.mutate({ type: 'system.save', name: '订单平台' }))
        .createdId!;
      const environmentId = (
        await window.desktop.mutate({ type: 'environment.save', systemId, name: '生产' })
      ).createdId!;
      return (
        await window.desktop.mutate({
          type: 'account.save',
          environmentId,
          name: '超管',
          username: 'admin',
        })
      ).createdId!;
    });

    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '凭据保护', exact: true }).click();
    const idleTime = page.getByRole('combobox', { name: '闲置后自动锁定' });
    await expect(idleTime).toHaveCount(0);
    await page.getByRole('button', { name: '启用主密码', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('至少 6 个字符');
    await page.getByLabel('主密码', { exact: true }).fill('test1');
    await page.getByLabel('确认主密码').fill('test1');
    await expect(page.getByRole('button', { name: '设置并解锁', exact: true })).toBeDisabled();
    await page.getByLabel('主密码', { exact: true }).fill('test12');
    await page.getByLabel('确认主密码').fill('test12');
    await page.getByRole('button', { name: '设置并解锁', exact: true }).click();
    await expect(page.getByText('15 分钟', { exact: true })).toBeVisible();
    await idleTime.click();
    await page.getByText('1 小时', { exact: true }).click();
    await expect
      .poll(() =>
        page.evaluate(async () => (await window.desktop.snapshot()).settings.vaultIdleMinutes),
      )
      .toBe(60);
    await page.getByRole('tabpanel', { name: '凭据保护' }).screenshot({
      path: testInfo.outputPath('vault-idle-setting.png'),
      animations: 'disabled',
    });

    await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
    await page.getByRole('button', { name: '设置备份密码', exact: true }).click();
    await page
      .getByRole('dialog', { name: '设置备份密码' })
      .getByRole('button', { name: '取消' })
      .click();
    expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(true);

    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await openLedgerRecord(page, '账号', undefined, true);
    await page.getByRole('button', { name: '添加密码', exact: true }).click({ timeout: 3000 });
    await page.getByLabel('秘密内容', { exact: true }).fill('fictional-redis-password');
    await page.getByRole('button', { name: '保存秘密', exact: true }).click();
    await expect(page.getByText('fictional-redis-password', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '查看密码', exact: true }).click();
    await expect(page.getByLabel('已显示的密码')).toHaveValue('fictional-redis-password');
    await page.getByRole('button', { name: '锁定秘密', exact: true }).click();
    await expect(page.getByLabel('已显示的密码')).toHaveCount(0);
    await expect(page.getByLabel('账号用户名', { exact: true })).toHaveValue('admin');
    await page.getByRole('button', { name: '查看密码', exact: true }).click();
    await page.getByLabel('主密码', { exact: true }).fill('wrong-master-password');
    await page.getByRole('button', { name: '解锁', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('主密码');
    await page.getByLabel('主密码', { exact: true }).fill('test12');
    await page.getByRole('button', { name: '解锁', exact: true }).click();
    await expect(page.getByLabel('已显示的密码')).toHaveValue('fictional-redis-password');

    // Restart: metadata remains readable while secrets stay locked on demand.
    ({ app, page } = await session.relaunch());
    expect(
      await page.evaluate(async () => (await window.desktop.snapshot()).settings.vaultIdleMinutes),
    ).toBe(60);
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await openLedgerRecord(page, '账号', undefined, true);
    await expect(page.getByLabel('账号用户名', { exact: true })).toHaveValue('admin');
    expect(await page.evaluate(() => window.desktop.vaultStatus())).toMatchObject({
      initialized: true,
      unlocked: false,
    });
    const direct = await page.evaluate(async (id) => {
      try {
        await window.desktop.readSecret(id, 'password');
        return 'unexpected access';
      } catch (error) {
        return String(error);
      }
    }, accountId);
    expect(direct).toContain('解锁');
    await page.getByRole('button', { name: '查看密码', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '解锁秘密' })).toBeVisible();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await expect(page.getByLabel('已显示的密码')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('vault-locked.png') });

    // Unlock dialog outer focus & keyboard reveal across dark and light high-contrast themes.
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await expect(page.getByRole('button', { name: '快速新建', exact: true })).toBeEnabled();
    for (const [theme, highContrast] of [
      ['dark', false],
      ['light', true],
    ] as const) {
      await app.evaluate(
        ({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 720),
        highContrast ? 820 : 1220,
      );
      await page.evaluate(
        ([theme, highContrast]) =>
          window.desktop.mutate({
            type: 'settings',
            theme,
            highContrast,
            reduceMotion: true,
          }),
        [theme, highContrast] as const,
      );
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const trigger = page.getByRole('button', { name: '解锁秘密', exact: true });
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: '解锁秘密' });
      const input = dialog.getByLabel('主密码', { exact: true });
      const enrollment = dialog.getByRole('checkbox', { name: '启用指纹或 Mac 登录密码解锁' });
      const canEnroll = await page.evaluate(() => window.desktop.canUseMacUnlock());
      if (canEnroll) await expect(enrollment).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toHaveCSS('outline-style', 'none');
      const field = dialog.locator('.ant-input-password');
      const activeBorder = await field.evaluate((el) => getComputedStyle(el).borderColor);
      await dialog.screenshot({
        path: testInfo.outputPath(`unlock-${theme}.png`),
        animations: 'disabled',
      });
      if (highContrast) {
        await page.emulateMedia({ forcedColors: 'active' });
        await expect(field).toHaveCSS('outline-style', 'solid');
        await expect(input).toHaveCSS('outline-style', 'none');
        await page.emulateMedia({ forcedColors: 'none' });
      }
      await page.keyboard.press('Tab');
      const reveal = dialog.getByRole('button', { name: '显示', exact: true });
      await expect(reveal).toBeFocused();
      await expect(reveal).toHaveCSS('outline-style', 'solid');
      await page.keyboard.press('Space');
      await expect(input).toHaveAttribute('type', 'text');
      await page.keyboard.press('Space');
      await expect(input).toHaveAttribute('type', 'password');
      await page.keyboard.press('Tab');
      if (canEnroll) {
        await expect(enrollment).toBeFocused();
        await page.keyboard.press('Tab');
      }
      await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused();
      await expect(field).not.toHaveCSS('border-color', activeBorder);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }

    // Master password rotation: cancel keeps old, validation checks mismatch/old/length, restart uses new.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1220, 720));
    await page.evaluate(async () => {
      await window.desktop.mutate({
        type: 'settings',
        theme: 'light',
        highContrast: false,
        reduceMotion: false,
      });
      await window.desktop.unlockVault('test12');
    });
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '凭据保护', exact: true }).click();
    await page.getByRole('button', { name: '更改主密码', exact: true }).click();
    await page.getByLabel('当前主密码', { exact: true }).fill('test12');
    await page.getByLabel('新主密码', { exact: true }).fill('next12');
    await page.getByLabel('确认新主密码', { exact: true }).fill('next12');
    await page.screenshot({ path: testInfo.outputPath('password-change.png') });
    await page.getByRole('button', { name: '取消', exact: true }).click();
    await page.evaluate(async () => {
      await window.desktop.lockVault();
      await window.desktop.unlockVault('test12');
    });
    await page.getByRole('button', { name: '更改主密码', exact: true }).click();
    await expect(page.getByLabel('当前主密码', { exact: true })).toHaveValue('');
    await page.getByLabel('当前主密码', { exact: true }).fill('wrong-password');
    await page.getByLabel('新主密码', { exact: true }).fill('next12');
    await page.getByLabel('确认新主密码', { exact: true }).fill('different-confirmation');
    await page.getByRole('button', { name: '保存新主密码', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('不一致');
    await page.getByLabel('确认新主密码', { exact: true }).fill('next12');
    await page.getByRole('button', { name: '保存新主密码', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('当前主密码错误');
    expect(await page.evaluate((id) => window.desktop.readSecret(id, 'password'), accountId)).toBe(
      'fictional-redis-password',
    );
    await page.getByLabel('当前主密码', { exact: true }).fill('test12');
    await page.getByLabel('新主密码', { exact: true }).fill('short');
    await page.getByLabel('确认新主密码', { exact: true }).fill('short');
    await page.getByRole('button', { name: '保存新主密码', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('6 到 1024');
    await page.getByLabel('新主密码', { exact: true }).fill('next12');
    await page.getByLabel('确认新主密码', { exact: true }).fill('next12');
    await page.getByRole('button', { name: '保存新主密码', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '主密码已更改' })).toBeVisible();
    expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(false);
    expect(
      await page.evaluate(() =>
        window.desktop.unlockVault('test12').then(
          () => 'unexpected',
          (cause) => String(cause),
        ),
      ),
    ).toContain('密码错误');

    ({ page } = await session.relaunch());
    await page.evaluate(() => window.desktop.unlockVault('next12'));
    expect(await page.evaluate((id) => window.desktop.readSecret(id, 'password'), accountId)).toBe(
      'fictional-redis-password',
    );
  } finally {
    await session.close();
  }
});

test('鼠标活动延续解锁，延长期限不会恢复已过期的会话，缩短期限与锁屏立即生效', async () => {
  const session = await launchIsolated('workbench-vault-idle-');
  try {
    const { app, page } = session;
    const start = Date.now();
    await page.clock.install({ time: start - 1000 });
    async function atMinute(minute: number, seconds = 0) {
      const time = start + minute * 60_000 + seconds * 1000;
      await app.evaluate((_, time) => {
        Date.now = () => time;
      }, time);
      await page.clock.pauseAt(time);
    }
    await expect(page.getByRole('button', { name: '快速新建', exact: true })).toBeEnabled();
    await atMinute(0);
    await page.evaluate(() => window.desktop.initializeVault('fictional-master-password'));
    await expect(page.getByRole('button', { name: '锁定秘密', exact: true })).toBeVisible();
    await atMinute(14);
    await page.mouse.move(120, 180);
    await atMinute(14, 7);
    await page.mouse.move(140, 180);
    await atMinute(14, 10);
    await atMinute(16);
    expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(true);
    await atMinute(29, 6);
    expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(true);
    await atMinute(29, 7);
    await page.evaluate(() => window.desktop.mutate({ type: 'settings', vaultIdleMinutes: 60 }));
    await expect(page.getByRole('button', { name: '解锁秘密', exact: true })).toBeVisible();
    await page.evaluate(() => window.desktop.unlockVault('fictional-master-password'));
    await expect(page.getByRole('button', { name: '锁定秘密', exact: true })).toBeVisible();
    await atMinute(35);
    await page.evaluate(() => window.desktop.mutate({ type: 'settings', vaultIdleMinutes: 5 }));
    await expect(page.getByRole('button', { name: '解锁秘密', exact: true })).toBeVisible();
    await page.evaluate(() => window.desktop.mutate({ type: 'settings', vaultIdleMinutes: 480 }));
    for (const event of ['suspend', 'lock-screen'] as const) {
      await page.evaluate(() => window.desktop.unlockVault('fictional-master-password'));
      await app.evaluate(({ powerMonitor }, event) => powerMonitor.emit(event), event);
      expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(false);
    }
  } finally {
    await session.close();
  }
});

test('秘密在可信侧复制、30 秒清理及锁屏撤销；账号和资源复制秘密须明确勾选', async () => {
  test.setTimeout(90_000);
  const session = await launchIsolated('workbench-secret-copy-clone-');
  try {
    const { app, page } = session;
    const accountId = await page.evaluate(async () => {
      const systemId = (await window.desktop.mutate({ type: 'system.save', name: '订单平台' }))
        .createdId!;
      const environmentId = (
        await window.desktop.mutate({ type: 'environment.save', systemId, name: '生产' })
      ).createdId!;
      const resourceId = (
        await window.desktop.mutate({
          type: 'resource.save',
          environmentId,
          kind: 'redis',
          name: '生产缓存',
        })
      ).createdId!;
      const account = (
        await window.desktop.mutate({
          type: 'account.save',
          environmentId,
          resourceId,
          name: '连接账号',
        })
      ).createdId!;
      await window.desktop.initializeVault('fictional-master-password');
      await window.desktop.saveSecret(account, 'password', 'fictional-clipboard-secret');
      return account;
    });

    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await openLedgerRecord(page, '账号', '连接账号', true);
    await page.getByRole('button', { name: '复制密码', exact: true }).click({ timeout: 3000 });
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toBe('fictional-clipboard-secret');
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()), {
        timeout: 35_000,
        intervals: [1000],
      })
      .toBe('');
    await page.getByRole('button', { name: '复制密码', exact: true }).click();
    await page.getByRole('button', { name: '查看密码', exact: true }).click();
    await expect(page.getByLabel('已显示的密码')).toBeVisible();
    await app.evaluate(async ({ clipboard, powerMonitor }) => {
      await clipboard.writeText('later ordinary text');
      powerMonitor.emit('lock-screen');
    });
    await expect(page.getByLabel('已显示的密码')).toHaveCount(0);
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('later ordinary text');
    expect(
      await page.evaluate(async (id) => {
        try {
          await window.desktop.copySecret(id, 'password');
          return 'unexpected';
        } catch (error) {
          return String(error);
        }
      }, accountId),
    ).toContain('解锁');
    await page.getByRole('button', { name: '复制密码', exact: true }).click();
    await page.getByRole('button', { name: '取消', exact: true }).click();
    expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('later ordinary text');

    // Vault is now locked: cloning secrets requires explicit opt-in and cancel creates no duplicate.
    await page.getByRole('button', { name: '复制账号', exact: true }).click();
    await expect(page.getByLabel('同时复制账号秘密')).not.toBeChecked();
    await page.getByLabel('同时复制账号秘密').check();
    await page.getByRole('button', { name: '创建副本', exact: true }).click();
    await page
      .getByRole('dialog', { name: '解锁秘密' })
      .getByRole('button', { name: '取消', exact: true })
      .click();
    expect(await page.evaluate(async () => (await window.desktop.snapshot()).accounts.length)).toBe(
      1,
    );
    await page.getByRole('button', { name: '创建副本', exact: true }).click();
    await page.getByLabel('主密码', { exact: true }).fill('fictional-master-password');
    await page.getByRole('button', { name: '解锁', exact: true }).click();
    await expect(page.getByLabel('账号用途', { exact: true })).toHaveValue('连接账号 副本');
    await page.getByRole('button', { name: '查看密码', exact: true }).click();
    await expect(page.getByLabel('已显示的密码')).toHaveValue('fictional-clipboard-secret');
    await openLedgerRecord(page, '数据库／中间件', '生产缓存', true);
    await page.getByRole('button', { name: '复制资源', exact: true }).click();
    await expect(page.getByLabel('同时复制资源账号和秘密')).not.toBeChecked();
    await page.getByLabel('同时复制资源账号和秘密').check();
    await page.getByRole('button', { name: '创建副本', exact: true }).click();
    await page
      .getByRole('complementary', { name: '台账详情' })
      .getByRole('button', { name: '编辑', exact: true })
      .click();
    await expect(page.getByLabel('资源名称', { exact: true })).toHaveValue('生产缓存 副本');
    const snapshot = await page.evaluate(() => window.desktop.snapshot());
    expect(snapshot.resources).toHaveLength(2);
    expect(snapshot.accounts).toHaveLength(4);
    expect(snapshot.accounts.every((item) => item.secretKinds.includes('password'))).toBe(true);
  } finally {
    await session.close();
  }
});

test('侧栏秘密已锁定可启用和唤起 Mac 系统解锁，取消后可改用工作台主密码', async () => {
  test.skip(process.platform !== 'darwin', '系统解锁面板属于 macOS 本机能力');
  const session = await launchIsolated('cwb-mac-unlock-ui-');
  try {
    const { app, page } = session;
    const helper = await app.evaluate(({ app }) =>
      app.isPackaged
        ? process.resourcesPath + '/../Helpers/Clever Workbench Mac Unlock'
        : app.getAppPath() + '/dist-electron/cwb-mac-unlock',
    );
    const capability = execFileSync(helper, ['available']);
    expect([0, 1]).toContain(capability[0]);
    expect(await page.evaluate(() => window.desktop.canUseMacUnlock())).toBe(capability[0] === 1);

    // Only the native device-owner decision is simulated. All IPC, password checks,
    // enrollment writes and vault sessions still run in the application.
    await app.evaluate(() => {
      const cp = process.getBuiltinModule(
        'node:child_process',
      ) as typeof import('node:child_process');
      const { PassThrough } = process.getBuiltinModule(
        'node:stream',
      ) as typeof import('node:stream');
      const { randomBytes } = process.getBuiltinModule(
        'node:crypto',
      ) as typeof import('node:crypto');
      let material = Buffer.alloc(0);
      const envelope = randomBytes(64);
      let opens = 0;
      cp.execFile = new Proxy(cp.execFile, {
        apply(original, receiver, args) {
          const [filename, commands, , reply] = args;
          if (
            typeof filename !== 'string' ||
            !/\/(?:cwb-mac-unlock|Clever Workbench Mac Unlock)$/.test(filename)
          )
            return Reflect.apply(original, receiver, args);
          const pipe = new PassThrough();
          const chunks: Buffer[] = [];
          pipe.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
          pipe.on('end', () => {
            const input = Buffer.concat(chunks);
            switch (commands[0]) {
              case 'available':
                return reply(null, Buffer.from([1]));
              case 'seal':
                material = input;
                return reply(null, Buffer.from(envelope));
              case 'open':
                if (++opens === 1 || !input.equals(envelope))
                  return reply({ code: 2 }, Buffer.alloc(0));
                return reply(null, Buffer.from(material));
            }
          });
          return { stdin: pipe };
        },
      });
    });

    const password = 'fixture-master-touch-id';
    await expect(page.getByRole('button', { name: '快速新建', exact: true })).toBeEnabled();
    await page.evaluate(async (password) => {
      await window.desktop.initializeVault(password);
      await window.desktop.lockVault();
    }, password);
    const sidebar = page
      .getByRole('button', { name: '解锁秘密', exact: true })
      .filter({ hasText: '秘密已锁定' });
    const unlock = page.getByRole('dialog', { name: '解锁秘密' });
    await sidebar.click();
    await unlock.getByRole('checkbox', { name: '启用指纹或 Mac 登录密码解锁' }).check();
    await unlock.getByLabel('主密码', { exact: true }).fill(password);
    await unlock.getByRole('button', { name: '解锁并启用' }).click();
    await expect(unlock).toHaveCount(0);
    expect(await page.evaluate(() => window.desktop.vaultStatus())).toMatchObject({
      unlocked: true,
      macUnlockMode: 'system',
    });
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '凭据保护', exact: true }).click();
    const panel = page.getByRole('tabpanel', { name: '凭据保护' });
    await panel.getByRole('button', { name: '关闭 Mac 系统解锁' }).click();
    await panel.getByRole('button', { name: '立即锁定' }).click();
    await panel.getByRole('button', { name: '启用 Mac 系统解锁' }).click();
    const setup = page.getByRole('dialog', { name: '启用 Mac 系统解锁' });
    await expect(setup.getByLabel('当前主密码')).toBeFocused();
    await setup.getByLabel('当前主密码').fill('wrong-password');
    await setup.getByRole('button', { name: '继续系统验证' }).click();
    await expect(setup.getByRole('alert')).toContainText('主密码');
    await setup.getByLabel('当前主密码').fill(password);
    await setup.getByRole('button', { name: '继续系统验证' }).click();
    await expect(setup).toHaveCount(0);
    expect(await page.evaluate(() => window.desktop.vaultStatus())).toMatchObject({
      unlocked: false,
      macUnlockMode: 'system',
    });

    await sidebar.click();
    await expect(unlock.getByRole('status')).toContainText('已取消 Mac 系统验证');
    const input = unlock.getByLabel('主密码', { exact: true });
    await expect(input).toBeFocused();
    await input.fill(password);
    await input.press('Enter');
    await expect(panel.getByRole('button', { name: '立即锁定' })).toBeVisible();
    await panel.getByRole('button', { name: '立即锁定' }).click();
    await sidebar.click();
    await expect(panel.getByRole('button', { name: '立即锁定' })).toBeVisible();
    await expect(unlock).toHaveCount(0);
    await panel.getByRole('button', { name: '关闭 Mac 系统解锁' }).click();
    await expect(panel.getByRole('button', { name: '启用 Mac 系统解锁' })).toBeVisible();
    await panel.getByRole('button', { name: '立即锁定' }).click();
    await sidebar.click();
    await expect(input).toBeFocused();
    await expect(unlock.getByRole('button', { name: '使用 Mac 系统验证' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(unlock).toHaveCount(0);
  } finally {
    await session.close();
  }
});

test('打开或取消备份密码配置不访问钥匙串，准备保存期间取消不开启保护或生成备份材料', async () => {
  const session = await launchIsolated('workbench-keychain-cancel-');
  const { app, page } = session;
  try {
    await app.evaluate(({ safeStorage }) => {
      const originals = {
        isEncryptionAvailable: safeStorage.isEncryptionAvailable.bind(safeStorage),
        encryptString: safeStorage.encryptString.bind(safeStorage),
        decryptString: safeStorage.decryptString.bind(safeStorage),
      };
      (globalThis as any).restoreSafeStorage = () => {
        Object.assign(safeStorage, originals);
      };
      (globalThis as any).backupKeychainCalls = [];
      for (const method of ['isEncryptionAvailable', 'encryptString', 'decryptString'] as const) {
        safeStorage[method] = () => {
          (globalThis as any).backupKeychainCalls.push(method);
          throw Error('钥匙串当前不可用');
        };
      }
    });
    const calls = () => app.evaluate(() => (globalThis as any).backupKeychainCalls);
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
    await page.getByRole('button', { name: '设置备份密码', exact: true }).click();
    const setup = page.getByRole('dialog', { name: '设置备份密码', exact: true });
    await expect(setup).toBeVisible();
    expect(await calls()).toEqual([]);
    await setup.getByRole('button', { name: '取消', exact: true }).click();
    expect(await calls()).toEqual([]);
    await page.getByRole('button', { name: '设置备份密码', exact: true }).click();
    await setup.getByLabel('备份密码', { exact: true }).fill('fixture-backup-password');
    await setup.getByLabel('确认备份密码', { exact: true }).fill('fixture-backup-password');
    await setup.getByRole('button', { name: '保存并继续', exact: true }).click();
    await expect(setup.getByRole('alert')).toContainText('钥匙串当前不可用');
    await expect(setup.getByLabel('备份密码', { exact: true })).toHaveValue(
      'fixture-backup-password',
    );
    expect(await calls()).toEqual(['isEncryptionAvailable']);
    expect(await page.evaluate(() => window.desktop.vaultStatus())).toMatchObject({
      unlocked: false,
      backupConfigured: false,
    });
    await setup.getByRole('button', { name: '取消', exact: true }).click();

    await app.evaluate(() => (globalThis as any).restoreSafeStorage());
    await expect(page.getByRole('button', { name: '快速新建', exact: true })).toBeEnabled();
    for (const operation of ['initializeVault', 'configureBackup'] as const) {
      await page.evaluate((operation) => {
        const state = window as typeof window & { release?: () => void; result?: Promise<string> };
        window.desktop.onFlush(
          () =>
            new Promise<void>((resolve) => {
              state.release = resolve;
            }),
        );
        state.result = window.desktop[operation]('fixture-cancelled-password').then(
          () => 'unexpected',
          String,
        );
      }, operation);
      await expect.poll(() => page.evaluate(() => typeof (window as any).release)).toBe('function');
      await page.evaluate(async () => {
        await window.desktop.lockVault();
        (window as any).release();
        delete (window as any).release;
      });
      expect(await page.evaluate(() => (window as any).result)).toContain('取消');
      expect(await page.evaluate(() => window.desktop.vaultStatus())).toMatchObject({
        mode: 'system',
        initialized: false,
        backupConfigured: false,
      });
    }
  } finally {
    await page
      .evaluate(() => {
        (window as any).release?.();
        window.desktop.onFlush(async () => {});
      })
      .catch(() => {});
    await session.close();
  }
});

test('启动、浏览、主密码解锁与重启不访问系统钥匙串', async () => {
  test.skip(Boolean(process.env.CWB_TEST_EXECUTABLE), '此用例需在开发入口加载前监测系统加密调用');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-no-keychain-'));
  const bootstrap = path.join(directory, 'bootstrap.cjs');
  await fs.writeFile(
    bootstrap,
    `const { safeStorage } = require('electron');
globalThis.keychainCalls = [];
for (const method of ['isEncryptionAvailable', 'encryptString', 'decryptString']) {
  safeStorage[method] = () => {
    globalThis.keychainCalls.push(method);
    if (method === 'isEncryptionAvailable') return false;
    throw new Error('此流程不应访问系统钥匙串');
  };
}
require(${JSON.stringify(path.resolve('dist-electron/main.cjs'))});
`,
  );
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  let app: ElectronApplication | undefined;
  try {
    for (const restart of [false, true]) {
      app = await electron.launch({ args: [bootstrap], env });
      const page = await app.firstWindow();
      await expect(page.getByRole('button', { name: '快速新建', exact: true })).toBeEnabled();
      expect(await page.evaluate(() => window.desktop.vaultStatus())).toMatchObject({
        mode: restart ? 'password' : 'system',
        unlocked: false,
      });
      expect(await app.evaluate(() => (globalThis as any).keychainCalls)).toEqual([]);
      for (const name of ['台账', '工作任务', '知识库', '设置'])
        await page.getByRole('menuitem', { name, exact: true }).click();
      if (restart) {
        await page.evaluate(() => window.desktop.unlockVault('fixture-no-keychain-master'));
      } else {
        await page.getByRole('tab', { name: '凭据保护', exact: true }).click();
        await page.getByRole('button', { name: '启用主密码', exact: true }).click();
        await page.getByLabel('主密码', { exact: true }).fill('fixture-no-keychain-master');
        await page.getByLabel('确认主密码', { exact: true }).fill('fixture-no-keychain-master');
        await page.getByRole('button', { name: '设置并解锁', exact: true }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
      }
      await page.evaluate(() => window.desktop.lockVault());
      expect(await app.evaluate(() => (globalThis as any).keychainCalls)).toEqual([]);
      await app.close();
      app = undefined;
    }
  } finally {
    await app?.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('真实系统加密支持无主密码凭据、独立备份密码、重启读取与旧保护不可用时恢复', async () => {
  const session = await launchIsolated('workbench-native-protection-');
  const filename = path.join(session.directory, 'portable.cwb');
  try {
    let { app, page } = session;
    await expect
      .poll(() => page.evaluate(() => window.desktop.vaultStatus()))
      .toMatchObject({ mode: 'system', initialized: false });
    const accountId = await page.evaluate(async () => {
      const systemId = (await window.desktop.mutate({ type: 'system.save', name: '系统保护验证' }))
        .createdId!;
      const environmentId = (
        await window.desktop.mutate({ type: 'environment.save', systemId, name: '测试' })
      ).createdId!;
      const accountId = (
        await window.desktop.mutate({ type: 'account.save', environmentId, name: '连接' })
      ).createdId!;
      await window.desktop.saveSecret(accountId, 'password', 'fixture-native-system-secret');
      return accountId;
    });
    expect(await page.evaluate((id) => window.desktop.readSecret(id, 'password'), accountId)).toBe(
      'fixture-native-system-secret',
    );
    await app.evaluate(({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    }, filename);
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
    await page.getByRole('button', { name: '导出完整备份', exact: true }).click();
    const setup = page.getByRole('dialog', { name: '设置备份密码', exact: true });
    await expect(setup).toBeVisible();
    await setup.getByRole('button', { name: '取消', exact: true }).click();
    await expect
      .poll(() => page.evaluate(() => window.desktop.vaultStatus()))
      .toMatchObject({ backupConfigured: false });
    await page.getByRole('button', { name: '导出完整备份', exact: true }).click();
    await setup.getByLabel('备份密码', { exact: true }).fill('fixture-native-backup-password');
    await setup.getByLabel('确认备份密码', { exact: true }).fill('fixture-native-backup-password');
    await setup.getByRole('button', { name: '保存并继续', exact: true }).click();
    await expect
      .poll(async () => {
        try {
          return (await fs.readFile(filename)).subarray(0, 8).toString();
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw cause;
        }
      })
      .toBe('CWBK0002');
    await expect
      .poll(() => page.evaluate(() => window.desktop.vaultStatus()))
      .toMatchObject({ mode: 'system', initialized: false, backupConfigured: true });
    await page.getByRole('tab', { name: '凭据保护', exact: true }).click();
    await page.getByRole('button', { name: '启用主密码', exact: true }).click();
    await page.getByLabel('主密码', { exact: true }).fill('fixture-optional-master');
    await page.getByLabel('确认主密码', { exact: true }).fill('fixture-optional-master');
    await page.getByRole('button', { name: '设置并解锁', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByRole('button', { name: '关闭主密码', exact: true }).click();
    await page.getByLabel('当前主密码', { exact: true }).fill('wrong-password');
    await page.getByRole('button', { name: '验证并关闭主密码', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('密码错误');
    await page.getByLabel('当前主密码', { exact: true }).fill('fixture-optional-master');
    await page.getByRole('button', { name: '验证并关闭主密码', exact: true }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => window.desktop.vaultStatus()))
      .toMatchObject({ mode: 'system', backupConfigured: true });

    ({ app, page } = await session.relaunch());
    expect(await page.evaluate((id) => window.desktop.readSecret(id, 'password'), accountId)).toBe(
      'fixture-native-system-secret',
    );
    await page.evaluate(() => window.desktop.lockVault());
    await app.evaluate(({ safeStorage, dialog }, filePath) => {
      const decrypt = safeStorage.decryptString;
      (globalThis as any).restoreSystemDecrypt = () => {
        safeStorage.decryptString = decrypt;
      };
      safeStorage.decryptString = () => {
        throw new Error('模拟旧系统保护材料不可用');
      };
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
    }, filename);
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
    await page.getByRole('button', { name: '从备份恢复', exact: true }).click();
    await page.getByLabel('备份密码', { exact: true }).fill('fixture-native-backup-password');
    await page.getByRole('button', { name: '校验备份', exact: true }).click();
    await page.getByRole('button', { name: '恢复备份', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '恢复完成' })).toBeVisible();
    await app.evaluate(() => (globalThis as any).restoreSystemDecrypt());
    expect(await page.evaluate((id) => window.desktop.readSecret(id, 'password'), accountId)).toBe(
      'fixture-native-system-secret',
    );
  } finally {
    await session.close();
  }
});

test('首次导出要求独立备份密码、锁定可导出且预检不改资料，恢复重建页面并拒绝迟到图片', async () => {
  const session = await launchIsolated('workbench-backup-restore-');
  const { app, page, directory } = session;
  const filename = path.join(directory, 'portable.cwb');
  const picture = path.join(directory, 'late.png');
  try {
    await fs.writeFile(
      picture,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    await page.getByLabel('快速新增任务').fill('备份中的工作');
    await page.getByLabel('快速新增任务').press('Enter');
    await expect(
      page.getByRole('button', { name: '完成 备份中的工作', exact: true }),
    ).toBeVisible();
    await page.evaluate(async () => {
      await window.desktop.mutate({
        type: 'document.create',
        tags: ['恢复校验'],
        initial: { title: '独立同步', markdown: '目录重绑后的正文', content: { type: 'doc' } },
      });
    });
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath,
      })) as typeof dialog.showSaveDialog;
    }, filename);
    await page.getByRole('button', { name: '导出完整备份', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '设置备份密码', exact: true })).toBeVisible({
      timeout: 3000,
    });
    await page.getByLabel('备份密码', { exact: true }).fill('fictional-backup-master-password');
    await page.getByLabel('确认备份密码').fill('fictional-backup-master-password');
    await page.getByRole('button', { name: '保存并继续', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '备份已保存' })).toBeVisible();
    expect((await fs.readFile(filename)).subarray(0, 2).toString()).not.toBe('PK');

    // Export still succeeds while locked and preflight never mutates current data.
    await page.evaluate(() => window.desktop.lockVault());
    await page.getByRole('button', { name: '导出完整备份', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '备份已保存' })).toBeVisible();
    expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(false);
    await page.evaluate(() =>
      window.desktop.mutate({
        type: 'task.create',
        draft: {
          title: '预检前新记录',
          markdown: '',
          content: { type: 'doc', content: [{ type: 'paragraph' }] },
          projectId: null,
        },
      }),
    );
    await app.evaluate(
      ({ dialog }, { filename, picture }) => {
        dialog.showOpenDialog = (async (...args: any[]) => {
          const options = args.at(-1);
          if (options.filters?.[0]?.name === '图片')
            return new Promise((resolve) => {
              (globalThis as any).releaseImageChoice = () =>
                resolve({ canceled: false, filePaths: [picture] });
            });
          return { canceled: false, filePaths: [filename] };
        }) as typeof dialog.showOpenDialog;
      },
      { filename, picture },
    );
    await page.getByRole('button', { name: '从备份恢复', exact: true }).click();
    await page.getByLabel('备份密码', { exact: true }).fill('wrong-password');
    await page.getByRole('button', { name: '校验备份', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('密码');
    await page.getByLabel('备份密码', { exact: true }).fill('fictional-backup-master-password');
    await page.getByRole('button', { name: '校验备份', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '恢复这份备份', exact: true })).toContainText(
      '1 条任务',
    );
    expect((await page.evaluate(() => window.desktop.snapshot())).tasks).toHaveLength(2);
    expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(false);
    await page.getByRole('button', { name: '取消', exact: true }).click();
    expect((await page.evaluate(() => window.desktop.snapshot())).tasks).toHaveLength(2);

    // Restoring while unlocked locks secrets, rebuilds the page, and rejects pre-restore image selection.
    await page.evaluate(async () => {
      await window.desktop.initializeVault('fictional-restoration-password');
      (window as any).lateImage = window.desktop.chooseImages().then(
        () => 'unexpected success',
        (cause) => String(cause),
      );
    });
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).releaseImageChoice))
      .toBe('function');
    await page.getByRole('button', { name: '从备份恢复', exact: true }).click();
    await page.getByLabel('备份密码', { exact: true }).fill('fictional-backup-master-password');
    await page.getByRole('button', { name: '校验备份', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '恢复这份备份', exact: true })).toContainText(
      '1 条任务',
    );
    await page.getByRole('button', { name: '恢复备份', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '恢复完成' })).toBeVisible();
    expect(
      (await page.evaluate(() => window.desktop.snapshot())).tasks.map((task) => task.title),
    ).toEqual(['备份中的工作']);
    expect(await page.evaluate(() => window.desktop.vaultStatus())).toMatchObject({
      mode: 'password',
      unlocked: false,
    });
    await app.evaluate(() => {
      (globalThis as any).releaseImageChoice();
      delete (globalThis as any).releaseImageChoice;
    });
    expect(await page.evaluate(() => (window as any).lateImage)).toContain('资料已切换');
    const generation = (await fs.readFile(path.join(directory, 'data', 'CURRENT'), 'utf8')).trim();
    expect(
      await fs.readdir(path.join(directory, 'data', 'vaults', generation, 'assets')),
    ).toHaveLength(0);
    await page.getByLabel('快速新增任务').fill('恢复后继续工作');
    await page.getByLabel('快速新增任务').press('Enter');
    await expect
      .poll(async () => (await page.evaluate(() => window.desktop.snapshot())).tasks.length)
      .toBe(2);
    const banner = page.getByLabel('知识库恢复提示');
    await expect(banner).toContainText('同步原文件');
    await banner.getByRole('button', { name: '重新绑定本地目录' }).click();
    await app.evaluate(
      ({ dialog }, folder) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [folder],
        })) as typeof dialog.showOpenDialog;
      },
      path.join(directory, 'data', 'Knowledge'),
    );
    await page.locator('.knowledge-page').getByRole('button', { name: '重新绑定本地目录' }).click();
    await expect(banner).toBeHidden();
    await page.locator('.knowledge-page').getByText('独立同步', { exact: true }).first().click();
    await expect(page.locator('.knowledge-page')).toContainText('目录重绑后的正文');
    expect((await page.evaluate(() => window.desktop.snapshot())).documents[0].tags).toEqual([
      '恢复校验',
    ]);
  } finally {
    await app
      .evaluate(() => {
        (globalThis as any).releaseImageChoice?.();
      })
      .catch(() => {});
    await session.close();
  }
});

test('自动备份目录与策略持久化，失败重试保留副本，重启跨日备份且写入中关闭不弹阻止框', async () => {
  const session = await launchIsolated('workbench-automatic-backup-');
  const folder = path.join(session.directory, 'chosen-backups');
  await fs.mkdir(folder);
  try {
    let { app, page } = session;
    await page.evaluate(() => window.desktop.configureBackup('fictional-automatic-ui-password'));
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
    await page.getByRole('switch', { name: '自动备份' }).uncheck();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [folder],
      })) as typeof dialog.showOpenDialog;
    }, folder);
    await page.getByRole('button', { name: '更改目录', exact: true }).click();
    await expect(page.locator('.path-text')).toHaveText(folder);
    await page.evaluate(() => window.desktop.lockVault());
    await page.getByRole('button', { name: '立即备份', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '自动备份已完成' })).toBeVisible();
    expect(await fs.readdir(folder)).toHaveLength(1);
    const first = await page.evaluate(() => window.desktop.snapshot());

    await fs.rename(folder, `${folder}-saved`);
    await fs.writeFile(folder, 'simulate unusable destination');
    await page.getByRole('button', { name: '立即备份', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText('备份目录无法使用');
    expect((await page.evaluate(() => window.desktop.snapshot())).settings.lastBackupAt).toBe(
      first.settings.lastBackupAt,
    );
    expect(await fs.readdir(`${folder}-saved`)).toHaveLength(1);

    await fs.rm(folder);
    await fs.rename(`${folder}-saved`, folder);
    await page.getByRole('button', { name: '立即备份', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '自动备份已完成' })).toBeVisible();
    expect(await fs.readdir(folder)).toHaveLength(2);
    expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(false);
    await page.getByRole('switch', { name: '自动备份' }).check();
    await expect
      .poll(async () => (await page.evaluate(() => window.desktop.snapshot())).settings.autoBackup)
      .toBe(true);

    // Close, backdate lastBackupAt with a new task, then relaunch to verify cross-day automatic backup.
    await app.close();
    const store = new Store(path.join(session.directory, 'data'));
    store.set('lastBackupAt', Date.now() - 86400000);
    store.mutate({
      type: 'task.create',
      draft: { title: '等待启动备份', markdown: '', content: emptyContent(), projectId: null },
    });
    store.close();

    ({ app, page } = await session.relaunch());
    await expect.poll(async () => (await fs.readdir(folder)).length).toBe(3);
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
    await expect(page.locator('.path-text')).toHaveText(folder);
    await expect(page.getByRole('switch', { name: '自动备份' })).toBeChecked();
    const after = await page.evaluate(() => window.desktop.snapshot());
    expect(after.settings.lastBackupError).toBeNull();
    expect(after.settings.lastBackupAt).toBeGreaterThan(first.settings.lastBackupAt!);
    expect((await page.evaluate(() => window.desktop.vaultStatus())).unlocked).toBe(false);

    // Closing while a backup file is writing waits cleanly without showing a blocking dialog.
    await app.evaluate(({ dialog, BrowserWindow }) => {
      const files = process.getBuiltinModule('fs/promises') as typeof import('node:fs/promises');
      const rename = files.rename;
      (globalThis as any).closeMessages = [];
      dialog.showMessageBox = (async (_window: unknown, options: any) => {
        (globalThis as any).closeMessages.push(options.message);
        return { response: 0, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
      files.rename = async (source, destination) => {
        if (String(destination).endsWith('.cwb')) {
          await new Promise<void>((resolve) => {
            (globalThis as any).releaseBackup = resolve;
          });
        }
        return rename(source, destination);
      };
      BrowserWindow.getAllWindows()[0].on('close', () => {
        (globalThis as any).closeRequested = true;
      });
    });
    const backup = page.evaluate(() => window.desktop.retryBackup()).catch(() => {});
    await expect
      .poll(() => app.evaluate(() => Boolean((globalThis as any).releaseBackup)))
      .toBe(true);
    await app.evaluate(({ app }) => app.quit());
    await expect
      .poll(() => app.evaluate(() => Boolean((globalThis as any).closeRequested)))
      .toBe(true);
    const messages = await app.evaluate(() => (globalThis as any).closeMessages);
    await app.evaluate(() => (globalThis as any).releaseBackup());
    await backup;
    await app.close();
    expect(messages).toEqual([]);
  } finally {
    await session.app.evaluate(() => (globalThis as any).releaseBackup?.()).catch(() => {});
    await session.close();
  }
});

test('系统资料多格式导出含取消解锁边界，内容勾选、日期筛选及暗色窄窗键盘操作可用', async ({}, info) => {
  test.setTimeout(90_000);
  const session = await launchIsolated('workbench-system-export-');
  const { app, page } = session;
  const output = info.outputPath('system-export.zip');
  const outputDirectory = info.outputPath('exports');
  await fs.mkdir(outputDirectory, { recursive: true });
  try {
    // Part 1: locked vault + Markdown/Word/PDF zip export + cross-document links & secret gating.
    await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '订单平台' })).createdId!;
      await api.initializeVault('fictional-export-ui-password');
      await api.captureLedger({
        kind: 'server',
        systemId,
        environmentId: null,
        name: '应用节点',
        address: '192.0.2.10',
        fields: { 操作系统: 'Kylin Linux V10', CPU: '16 核', 内存: '32G', 硬盘: '500G' },
        username: 'deploy',
        password: 'fictional-server-export-password',
      });
      await api.saveSecret(
        (await api.snapshot()).accounts[0].id,
        'token',
        `workbench-asset://image/${'a'.repeat(64)}.png`,
      );
      const id = (await api.mutate({ type: 'document.create' })).createdId!;
      const image = await api.importImage(
        Uint8Array.from(
          atob(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
          ),
          (c) => c.charCodeAt(0),
        ),
        '现场.png',
        id,
      );
      await api.mutate({
        ...(await api.document(id)),
        type: 'document.edit',
        title: '排障说明',
        markdown: `## 处理步骤\n\n检查 **应用节点**。\n\n| 指标 | 状态 |\n| --- | --- |\n| 内存 | 正常 |\n\n![现场](${image.src})`,
      });
      await api.mutate({
        type: 'service.save',
        systemId,
        name: '引用手册的应用',
        documentIds: [id],
      });
      await api.mutate({
        type: 'task.create',
        draft: {
          title: '整理部署文档',
          projectId: null,
          systemId,
          content: { type: 'doc', content: [{ type: 'paragraph' }] },
          markdown: '完整任务正文',
        },
      });
      await api.lockVault();
    });
    await app.evaluate(({ dialog }, output) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath: output,
      })) as typeof dialog.showSaveDialog;
    }, output);
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await openSystemAction(page, '导出资料');
    const dialog = page.getByRole('dialog', { name: '导出系统资料', exact: true });
    await dialog.getByLabel('Word', { exact: true }).check();
    await dialog.getByLabel('PDF', { exact: true }).check();
    await dialog.getByLabel('包含Token', { exact: true }).check();
    await expect(dialog.getByLabel('包含密码', { exact: true })).toBeChecked();
    await dialog.getByRole('button', { name: '导出资料', exact: true }).click();
    await page
      .getByRole('dialog', { name: '解锁秘密', exact: true })
      .getByRole('button', { name: '取消', exact: true })
      .click();
    await expect(fs.stat(output)).rejects.toThrow();
    await dialog.getByRole('button', { name: '导出资料', exact: true }).click();
    await page.getByLabel('主密码', { exact: true }).fill('fictional-export-ui-password');
    await page.getByRole('button', { name: '解锁', exact: true }).click();
    await expect(dialog.getByRole('status')).toContainText('系统资料已导出', { timeout: 20000 });
    await dialog.screenshot({ path: info.outputPath('system-export-dialog.png') });
    const entries = await readZip(output);
    expect(entries.get('Markdown/系统总览.md')!.toString()).toContain(
      'fictional-server-export-password',
    );
    expect(entries.get('Markdown/系统总览.md')!.toString()).toContain(
      `workbench-asset://image/${'a'.repeat(64)}.png`,
    );
    expect([...entries.keys()].filter((name) => name.endsWith('.docx'))).toHaveLength(2);
    expect([...entries.keys()].filter((name) => name.endsWith('.pdf'))).toHaveLength(2);
    expect(entries.get('PDF/系统总览.pdf')!.subarray(0, 4).toString()).toBe('%PDF');
    const pdf = entries.get('PDF/系统总览.pdf')!;
    expect(pdf.toString('latin1')).toContain('/S /GoToR');
    expect(pdf.toString('latin1')).not.toContain('workbench-export.invalid');
    const targetHex = /\/UF <FEFF([0-9a-f]+)>/.exec(pdf.toString('latin1'))![1];
    const pdfTarget = Buffer.from(targetHex, 'hex').swap16().toString('utf16le');
    expect(entries.has(`PDF/${pdfTarget}`)).toBe(true);
    await fs.writeFile(info.outputPath('overview-links.pdf'), pdf);
    const wordPath = info.outputPath('overview-links.docx');
    await fs.writeFile(wordPath, entries.get('Word/系统总览.docx')!);
    const word = await readZip(wordPath);
    const relation = word.get('word/_rels/document.xml.rels')!.toString();
    const wordTarget = /Target="([^"]+\.docx)"/.exec(relation)![1];
    expect(entries.has(`Word/${decodeURIComponent(wordTarget)}`)).toBe(true);
    expect([...entries.keys()].some((name) => name.startsWith('Markdown/图片/'))).toBe(true);
    expect(JSON.stringify(await page.evaluate(() => window.desktop.snapshot()))).not.toContain(
      'fictional-server-export-password',
    );
    await dialog.getByRole('button', { name: '关闭导出系统资料', exact: true }).click();
    await expect(dialog).toHaveCount(0);

    // Part 2: content checkboxes, date range filter, single-file formats, narrow dark keyboard UX.
    await page.setViewportSize({ width: 1380, height: 900 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '筛选平台' })).createdId!;
      const id = (await api.mutate({ type: 'document.create', context: { systemId } })).createdId!;
      await api.mutate({
        ...(await api.document(id)),
        type: 'document.edit',
        title: '可选文档',
        markdown: '不选时不导出的文档正文',
      });
      const image = await api.importImage(
        Uint8Array.from(
          atob(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
          ),
          (c) => c.charCodeAt(0),
        ),
        '任务图片.png',
      );
      for (const [title, day] of [
        ['范围内任务', 20],
        ['范围外任务', 22],
      ] as const) {
        await api.mutate({
          type: 'task.create',
          draft: {
            title,
            systemId,
            projectId: null,
            startedAt: new Date(2025, 9, day, 23, 59).getTime(),
            content: { type: 'doc', content: [{ type: 'paragraph' }] },
            markdown: `${title}正文\n\n![现场](${image.src})`,
          },
        });
      }
    });
    await app.evaluate(({ dialog }, outputDirectory) => {
      dialog.showSaveDialog = (async (_window: unknown, options: Electron.SaveDialogOptions) => ({
        canceled: false,
        filePath: `${outputDirectory}/${options.defaultPath}`,
      })) as typeof dialog.showSaveDialog;
    }, outputDirectory);
    await openSystemLedger(page, '筛选平台');
    await openSystemAction(page, '导出资料');
    const submit = dialog.getByRole('button', { name: '导出资料', exact: true });
    await expect(dialog.getByLabel('导出文档', { exact: true })).toBeChecked();
    await expect(dialog.getByLabel('导出任务', { exact: true })).toBeChecked();
    await expect(dialog.getByLabel('开始日期', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('结束日期', { exact: true })).toHaveValue('');
    await dialog.getByLabel('导出文档', { exact: true }).focus();
    await page.keyboard.press('Space');
    await expect(dialog).toContainText('直接保存一个文件');
    await dialog.getByLabel('PDF', { exact: true }).check();
    await submit.click();
    await expect(dialog.getByRole('status')).toContainText('系统资料.pdf');
    expect(
      (await fs.readFile(path.join(outputDirectory, '筛选平台-系统资料.pdf')))
        .subarray(0, 4)
        .toString(),
    ).toBe('%PDF');
    await expect(dialog.getByLabel('Markdown', { exact: true })).not.toBeChecked();
    await dialog.getByLabel('Markdown', { exact: true }).check();
    await dialog.getByLabel('Markdown', { exact: true }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(dialog.getByLabel('Word', { exact: true })).toBeChecked();
    await dialog.getByLabel('Markdown', { exact: true }).check();
    await dialog.screenshot({ path: info.outputPath('export-options-light.png') });
    await submit.click();
    await expect(dialog.getByRole('status')).toContainText('共 1 个文件');
    const markdownPath = path.join(outputDirectory, '筛选平台-系统资料.md');
    let markdown = await fs.readFile(markdownPath, 'utf8');
    expect(markdown).toContain('范围内任务正文');
    expect(markdown).toContain('范围外任务正文');
    expect(markdown).not.toContain('不选时不导出的文档正文');
    expect(markdown).toContain('data:image/png;base64,');

    await fillDate(dialog.getByLabel('开始日期', { exact: true }), '2025-10-21');
    await fillDate(dialog.getByLabel('结束日期', { exact: true }), '2025-10-20');
    await expect(submit).toBeDisabled();
    await expect(dialog.getByRole('alert')).toContainText('开始日期不能晚于结束日期');
    await fillDate(dialog.getByLabel('开始日期', { exact: true }), '2025-10-20');
    await fillDate(dialog.getByLabel('结束日期', { exact: true }), '2025-10-21');
    await submit.click();
    await expect(dialog.getByRole('status')).toContainText('共 1 个文件');
    markdown = await fs.readFile(markdownPath, 'utf8');
    expect(markdown).toContain('范围内任务正文');
    expect(markdown).not.toContain('范围外任务正文');
    for (const [label, extension, signature] of [
      ['Word', 'docx', 'PK'],
      ['PDF', 'pdf', '%PDF'],
    ] as const) {
      await dialog.getByLabel(label, { exact: true }).check();
      await submit.click();
      await expect(dialog.getByRole('status')).toContainText(`系统资料.${extension}`, {
        timeout: 20000,
      });
      const file = path.join(outputDirectory, `筛选平台-系统资料.${extension}`);
      expect((await fs.readFile(file)).subarray(0, signature.length).toString()).toBe(signature);
      if (extension === 'docx') {
        const docxEntries = await readZip(file);
        expect(docxEntries.get('word/document.xml')!.toString()).toContain('范围内任务正文');
        expect(docxEntries.get('word/document.xml')!.toString()).not.toContain('范围外任务正文');
        expect([...docxEntries.keys()].some((name) => name.startsWith('word/media/'))).toBe(true);
      }
    }

    await dialog.getByLabel('Markdown', { exact: true }).check();
    await dialog.getByLabel('导出任务', { exact: true }).uncheck();
    await expect(dialog.getByLabel('开始日期', { exact: true })).toHaveCount(0);
    await submit.click();
    await expect(dialog.getByRole('status')).toContainText('系统资料.md');
    expect(await fs.readFile(markdownPath, 'utf8')).not.toContain('任务正文');
    await dialog.getByLabel('导出文档', { exact: true }).check();
    await submit.click();
    await expect(dialog.getByRole('status')).toContainText('系统资料.zip');
    const bundle = await readZip(path.join(outputDirectory, '筛选平台-系统资料.zip'));
    expect(bundle.size).toBe(3);
    expect([...bundle.keys()].filter((name) => name.startsWith('原文件/'))).toHaveLength(1);
    expect([...bundle.values()].map((bytes) => bytes.toString()).join('\n')).toContain(
      '不选时不导出的文档正文',
    );
    expect(bundle.get('Markdown/系统总览.md')!.toString()).not.toContain('任务正文');
    await dialog.getByLabel('Word', { exact: true }).check();
    await dialog.getByLabel('PDF', { exact: true }).check();
    await dialog.getByLabel('导出文档', { exact: true }).uncheck();
    await expect(dialog.getByRole('status')).toHaveCount(0);
    await expect(dialog.getByLabel('PDF', { exact: true })).toBeChecked();
    for (const label of ['Word', 'Markdown'])
      await expect(dialog.getByLabel(label, { exact: true })).not.toBeChecked();
    await submit.click();
    await expect(dialog.getByRole('status')).toContainText('系统资料.pdf');
    await dialog.getByLabel('导出文档', { exact: true }).check();
    for (const label of ['Markdown', 'Word', 'PDF'])
      await dialog.getByLabel(label, { exact: true }).uncheck();
    await expect(submit).toBeDisabled();
    await dialog.getByLabel('导出文档', { exact: true }).uncheck();
    await expect(dialog.getByLabel('Markdown', { exact: true })).toBeChecked();
    await expect(submit).toBeEnabled();
    await dialog.getByLabel('导出文档', { exact: true }).check();
    await dialog.getByLabel('Markdown', { exact: true }).check();
    await dialog.getByLabel('导出任务', { exact: true }).check();

    await page.setViewportSize({ width: 760, height: 600 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', contrast: 'more' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    for (const name of ['high-contrast', 'reduce-motion', 'reduce-transparency']) {
      await expect(page.locator('html')).toHaveAttribute(`data-${name}`, 'true');
    }
    await dialog.getByLabel('开始日期', { exact: true }).scrollIntoViewIfNeeded();
    await expect(dialog.getByLabel('开始日期', { exact: true })).toBeInViewport();
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await dialog.screenshot({ path: info.outputPath('export-options-dark-narrow.png') });
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: '当前系统更多操作', exact: true })).toBeFocused();
    await openSystemAction(page, '导出资料');
    await dialog.getByRole('button', { name: '关闭导出系统资料', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  } finally {
    await session.close();
  }
});

test('单篇文档在普通和专注模式等待图片导出，交接包预检跳过失联和超限文件并保留 Office 原件', async ({}, info) => {
  test.setTimeout(90_000);
  const session = await launchIsolated('workbench-doc-handover-export-');
  const { app, page, directory } = session;
  const output = info.outputPath('exports');
  await fs.mkdir(output, { recursive: true });
  const imagePath = path.join(directory, '现场.png');
  await fs.copyFile('build/icon.iconset/icon_128x128.png', imagePath);
  try {
    // Part 1: single-document export in normal & focus modes, waiting for image import & handling errors.
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    const dialogs = await app.evaluateHandle(
      ({ dialog }, { output, imagePath }) => {
        const state = { cancel: false, names: [] as string[], finishImage: () => {} };
        dialog.showOpenDialog = (() =>
          new Promise((resolve) => {
            state.finishImage = () => resolve({ canceled: false, filePaths: [imagePath] });
          })) as typeof dialog.showOpenDialog;
        dialog.showSaveDialog = (async (_window, options) => {
          state.names.push(String(options.defaultPath));
          return { canceled: state.cancel, filePath: `${output}/${options.defaultPath}` };
        }) as typeof dialog.showSaveDialog;
        return state;
      },
      { output, imagePath },
    );
    const otherId = await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '关联平台' })).createdId!;
      const id = (await api.mutate({ type: 'document.create', context: { systemId } })).createdId!;
      await api.mutate({
        ...(await api.document(id)),
        type: 'document.edit',
        title: '系统运行手册',
        markdown: '另一篇文档独有的内容',
      });
      return id;
    });
    await page.getByRole('menuitem', { name: '知识库', exact: true }).click();
    await page.getByRole('button', { name: '新建笔记', exact: true }).click();
    await page.getByLabel('文档标题').fill('巡检/记录');
    await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
    const source = page.getByLabel('Markdown 源码内容');
    await source.fill(
      '## 复核结果\n\n 已完成复核。\n  /demo/path\n\n| 项目 | 状态 |\n| --- | --- |\n| 接口 | 正常 |\n\n```sh\ncheck-status\n```',
    );
    await source.press('ControlOrMeta+End');
    await page.getByRole('button', { name: '插入图片', exact: true }).click();
    const trigger = page.getByRole('button', { name: '导出文档', exact: true });
    try {
      await trigger.click();
      await page.getByRole('menuitem', { name: 'Markdown', exact: true }).click();
      await expect(page.getByRole('button', { name: /正在导出/ })).toBeVisible();
      expect(await dialogs.evaluate((state) => state.names)).toEqual([]);
    } finally {
      await dialogs.evaluate((state) => state.finishImage());
    }
    await expect(page.getByText('已导出 Markdown 文件', { exact: true })).toBeVisible();
    const markdownPath = path.join(output, '巡检_记录.md');
    const markdown = await fs.readFile(markdownPath, 'utf8');
    for (const text of [
      '# 巡检/记录',
      '## 复核结果',
      '| 接口 | 正常 |',
      'check-status',
      'data:image/png;base64,',
    ])
      expect(markdown).toContain(text);
    expect(markdown).not.toMatch(/workbench-asset:|另一篇文档独有的内容|关联平台/);

    await page.getByRole('button', { name: '专注编辑', exact: true }).click();
    await page.setViewportSize({ width: 820, height: 640 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', contrast: 'more' });
    await trigger.focus();
    await page.keyboard.press('ArrowDown');
    const pdfItem = page.getByRole('menuitem', { name: 'PDF', exact: true });
    await expect(pdfItem).toBeFocused();
    await expect(pdfItem).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(pdfItem).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('menuitem', { name: 'Word', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByText('已导出 Word 文件', { exact: true })).toBeVisible();
    const word = await readZip(path.join(output, '巡检_记录.docx'));
    const xml = word.get('word/document.xml')!.toString();
    for (const text of ['巡检/记录', '复核结果', 'check-status', '<w:tbl>', '<w:drawing>'])
      expect(xml).toContain(text);
    expect([...word.keys()].some((name) => name.startsWith('word/media/'))).toBe(true);
    expect(xml).not.toContain('另一篇文档独有的内容');
    await trigger.click();
    await pdfItem.click();
    await expect(page.getByText('已导出 PDF 文件', { exact: true })).toBeVisible();
    const pdf = await fs.readFile(path.join(output, '巡检_记录.pdf'));
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(pdf.toString('latin1')).toContain('/Subtype /Image');

    await dialogs.evaluate((state) => {
      state.cancel = true;
    });
    expect(
      await page.evaluate((id) => window.desktop.exportDocument(id, 'markdown'), otherId),
    ).toBeNull();
    expect(await fs.readdir(output)).toHaveLength(3);
    await dialogs.evaluate((state) => {
      state.cancel = false;
    });
    const originalSource = await source.inputValue();
    const missingImage = `![缺图](workbench-asset://image/${'0'.repeat(64)}.png)`;
    await source.fill(missingImage);
    try {
      await trigger.click();
      await page.getByRole('menuitem', { name: 'Markdown', exact: true }).click();
      await expect(page.getByRole('alert').filter({ hasText: '正文图片文件缺失' })).toBeVisible();
      expect(await dialogs.evaluate((state) => state.names)).toHaveLength(4);
      expect(await fs.readFile(markdownPath, 'utf8')).toBe(markdown);
      await expect(source).toHaveValue(missingImage);
    } finally {
      await source.fill(originalSource);
    }
    await page.getByRole('button', { name: '退出专注', exact: true }).click();
    await page.getByRole('button', { name: '返回目录' }).click();
    await page.getByRole('button', { name: '文档 系统运行手册', exact: true }).click();
    await trigger.click();
    await page.getByRole('menuitem', { name: 'Markdown', exact: true }).click();
    await expect
      .poll(() => fs.readFile(path.join(output, '系统运行手册.md'), 'utf8').catch(() => ''))
      .toContain('另一篇文档独有的内容');
    expect(await fs.readFile(markdownPath, 'utf8')).toBe(markdown);
    await page.getByRole('button', { name: '返回目录' }).click();
    await page.getByRole('button', { name: '文档 巡检/记录', exact: true }).click();
    const rich = page.getByRole('textbox', { name: '工作内容' });
    await expect(rich).toContainText('/demo/path');
    const picture = rich.getByRole('img', { name: '现场.png', exact: true });
    await expect(picture).toHaveJSProperty('naturalWidth', 128);
    await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
    await expect(source).toHaveValue(originalSource);
    await page.getByRole('button', { name: '即时排版', exact: true }).click();
    await expect(picture).toBeVisible();

    // Part 2: handover package preflight skips missing/oversized files and retains Office originals.
    await page.setViewportSize({ width: 1380, height: 900 });
    await page.emulateMedia({
      colorScheme: 'light',
      reducedMotion: 'no-preference',
      contrast: 'no-preference',
    });
    const existingDocIds = await page.evaluate(async () =>
      (await window.desktop.snapshot()).documents.map((d) => d.id),
    );
    const folder = path.join(directory, 'data', 'Knowledge');
    const bytes = await fs.readFile('tests/fixtures/knowledge/slides.pptx');
    await fs.writeFile(path.join(folder, '交接演示.pptx'), bytes);
    await fs.writeFile(path.join(folder, '找不到的步骤.txt'), '丢失的原件');
    const oversized = Buffer.alloc(10_000_001, 0x61);
    oversized.write('![截图](./assets/现场.png)\n');
    await fs.writeFile(path.join(folder, '超限笔记.md'), oversized);
    await page.evaluate(async (existing) => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '交接系统' })).createdId!;
      await api.knowledge.execute({ type: 'refresh' });
      const records = (await api.snapshot()).documents.filter((d) => !existing.includes(d.id));
      await api.mutate({
        type: 'service.save',
        systemId,
        name: '前台',
        documentIds: records.map((d) => d.id),
      });
    }, existingDocIds);
    await fs.unlink(path.join(folder, '找不到的步骤.txt'));
    await page.evaluate(() => window.desktop.knowledge.execute({ type: 'refresh' }));
    const target = info.outputPath('skip.zip');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath,
      })) as typeof dialog.showSaveDialog;
    }, target);
    await openSystemLedger(page, '交接系统');
    await openSystemAction(page, '导出资料');
    const modal = page.getByRole('dialog', { name: '导出系统资料' });
    const review = page.getByRole('dialog', { name: '检查交接文件' });
    await modal.getByRole('button', { name: '导出资料', exact: true }).click();
    await expect(review).toContainText('找不到的步骤.txt');
    await expect(review).toContainText('失联');
    await expect(review).toContainText('超限笔记.md');
    await expect(review).toContainText('无法核对相对路径图片');
    await review.getByRole('button', { name: '返回检查' }).hover();
    await page.screenshot({ path: info.outputPath('export-preflight.png') });
    await review.getByRole('button', { name: '返回检查' }).click();
    await expect(fs.stat(target)).rejects.toThrow();
    await modal.getByRole('button', { name: '导出资料', exact: true }).click();
    await review.getByRole('button', { name: '跳过并导出' }).click();
    await expect(modal.getByRole('status')).toContainText('系统资料已导出');
    const bundle = await readZip(target);
    expect([...bundle].find(([name]) => name.endsWith('交接演示.pptx'))?.[1]).toEqual(bytes);
    expect(bundle.get('Markdown/系统总览.md')!.toString()).toContain('已跳过');
    expect([...bundle.keys()].some((name) => name.endsWith('.txt'))).toBe(false);
    expect([...bundle.keys()].some((name) => name.endsWith('超限笔记.md'))).toBe(false);
    expect(bundle.get('Markdown/系统总览.md')!.toString()).toContain('无法核对相对路径图片');
  } finally {
    await session.close();
  }
});
