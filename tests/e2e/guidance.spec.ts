import { test, expect, type ElectronApplication } from '@playwright/test';
import { electron } from './launch';
import { sharedDesktopTests } from './shared-desktop';
import {
  expectedFeatureGuide,
  expectedUpdateGuide,
  expectGuidanceDestination,
  verifyUnavailableOrNoTarget,
} from './guidance-content';
import { guidanceTarget } from '../../src/guidance/registry';
import type { ReleaseGuide } from '../../src/guidance/types';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const sharedTest = sharedDesktopTests('guidance-core');

const release = (
  version: string,
  summary: string,
  publication: 'pending' | 'published' = 'published',
  guideIds: string[] = ['full-backup'],
): ReleaseGuide => ({
  schemaVersion: 1,
  kind: 'release',
  version,
  tag: `v${version}`,
  sourceSha: 'a'.repeat(40),
  publication,
  operationChange: 'changed',
  summary,
  changes: [{ id: `change-${version}`, summary, guideIds }],
});

function versionEnv(directory: string): Record<string, string> {
  const env: Record<string, string> = {
    ...process.env,
    CLEVER_WORKBENCH_DATA_DIR: directory,
    CWB_TEST_KEEP_VERSION_GUIDANCE: '1',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function launchVersionApp(directory: string) {
  return electron.launch({ args: ['.'], env: versionEnv(directory) });
}

async function versions(app: ElectronApplication, releases: ReleaseGuide[], version?: string) {
  const page = await app.firstWindow();
  await page.getByRole('menuitem', { name: '工作台', exact: true }).waitFor();
  await app.evaluate(
    ({ app, ipcMain }, value) => {
      if (value.version) app.getVersion = () => value.version!;
      ipcMain.removeHandler('guidance-versions');
      ipcMain.handle('guidance-versions', () => ({
        currentVersion: app.getVersion(),
        releases: value.releases,
      }));
    },
    { releases, version },
  );
  await page.reload();
  return page;
}

sharedTest(
  '离线从设置、更新弹窗及各功能入口查阅指引，步骤、图片、Esc 焦返、草稿保护与安全导航可用',
  async ({ app, page }) => {
    const originalUpdate = await page.evaluate(() => window.desktop.updateSnapshot());
    await page.context().setOffline(true);
    try {
      // 1. Settings catalog: multi-step reading, step image verification, Esc focus return.
      const exportGuide = await expectedFeatureGuide(app, 'system-export');
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await page.getByRole('tab', { name: '使用指引', exact: true }).click();
      const openCatalog = page.getByRole('button', { name: '查看全部使用指引', exact: true });
      await openCatalog.click({ timeout: 5000 });
      const catalog = page.getByRole('dialog', { name: '使用指引', exact: true });
      await expect(catalog).toBeVisible();
      if (exportGuide) {
        await catalog.getByRole('button', { name: exportGuide.title, exact: true }).click();
        const guide = page.getByRole('dialog', { name: exportGuide.title, exact: true });
        await expect(
          guide.getByRole('heading', { name: exportGuide.steps[0].title, exact: true }),
        ).toBeVisible();
        await expect(
          guide.getByText(`第 1 步，共 ${exportGuide.steps.length} 步`, { exact: true }),
        ).toBeVisible();
        if (exportGuide.steps.length > 1) {
          await guide.getByRole('button', { name: '下一步', exact: true }).click();
          await expect(
            guide.getByRole('heading', { name: exportGuide.steps[1].title, exact: true }),
          ).toBeVisible();
          await guide.getByRole('button', { name: '上一步', exact: true }).click();
          await expect(
            guide.getByRole('heading', { name: exportGuide.steps[0].title, exact: true }),
          ).toBeVisible();
        }
        const imageIndex = exportGuide.steps.findIndex((step) => Boolean(step.image));
        if (imageIndex >= 0) {
          for (let i = 0; i < imageIndex; i++)
            await guide.getByRole('button', { name: '下一步', exact: true }).click();
          const alt = exportGuide.steps[imageIndex].image!.alt;
          await expect
            .poll(async () => {
              const image = guide.getByRole('img', { name: alt, exact: true });
              if (await image.count())
                return image.evaluate((element) => (element as HTMLImageElement).naturalWidth > 0);
              return guide.getByText(`图片暂不可用：${alt}`, { exact: true }).isVisible();
            })
            .toBe(true);
        }
        await page.keyboard.press('Escape');
        await expect(guide).toHaveCount(0);
        await expect(openCatalog).toBeFocused();
      } else {
        await page.keyboard.press('Escape');
        await expect(catalog).toHaveCount(0);
      }

      // 2. Settings About + brand update modal -> guidance handoff (also verifies unavailable fallback on non-macOS).
      const updateGuide = await expectedUpdateGuide(app);
      await page.getByRole('tab', { name: '关于与更新', exact: true }).click();
      await page.getByRole('button', { name: '应用更新使用指引', exact: true }).click();
      if (!(await verifyUnavailableOrNoTarget(page, updateGuide))) {
        const dialog = page.getByRole('dialog', { name: updateGuide!.title, exact: true });
        await expect(dialog).toBeVisible();
        await dialog.getByRole('button', { name: '前往功能', exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await expectGuidanceDestination(page, updateGuide!);
      }
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].webContents.send('update-state', {
          status: 'available',
          currentVersion: '0.1.0',
          release: {
            version: '0.2.0',
            notes: '验收示例',
            pageUrl: 'https://github.com/iyanghong/clever-workbench/releases/tag/v0.2.0',
            publishedAt: '',
            zip: { name: 'example.zip', size: 1, url: 'https://github.com/example.zip' },
            checksums: { name: 'SHA256SUMS', size: 1, url: 'https://github.com/SHA256SUMS' },
          },
        });
      });
      await page.getByRole('button', { name: '查看可用更新', exact: true }).click();
      const updateModal = page.getByRole('dialog', { name: '应用更新', exact: true });
      await updateModal.getByRole('button', { name: '应用更新使用指引', exact: true }).click();
      await expect(updateModal).toHaveCount(0);
      if (!(await verifyUnavailableOrNoTarget(page, updateGuide))) {
        const dialog = page.getByRole('dialog', { name: updateGuide!.title, exact: true });
        await expect(dialog).toBeVisible({ timeout: 4000 });
        await dialog.getByRole('button', { name: '前往功能', exact: true }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expectGuidanceDestination(page, updateGuide!);
      }

      // 3. Nearby feature entries: backup, knowledge/editor, ledger, and task draft shortcut guard.
      const backupGuide = await expectedFeatureGuide(app, 'full-backup');
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
      await page.getByRole('button', { name: '完整备份使用指引', exact: true }).click();
      if (!(await verifyUnavailableOrNoTarget(page, backupGuide))) {
        const dialog = page.getByRole('dialog', { name: backupGuide!.title, exact: true });
        await expect(
          dialog.getByRole('heading', { name: backupGuide!.steps[0].title, exact: true }),
        ).toBeVisible();
        await dialog.getByRole('button', { name: '前往功能', exact: true }).click();
        await expectGuidanceDestination(page, backupGuide!);
      }
      expect((await page.evaluate(() => window.desktop.vaultStatus())).backupConfigured).toBe(
        false,
      );

      const docsGuide = await expectedFeatureGuide(app, 'documents-and-editor');
      await page.getByRole('menuitem', { name: '知识库', exact: true }).click();
      await page.getByRole('button', { name: '知识库使用指引', exact: true }).click();
      if (docsGuide && docsGuide.placements.includes('documents')) {
        await catalog.getByRole('button', { name: docsGuide.title, exact: true }).click();
        if (!(await verifyUnavailableOrNoTarget(page, docsGuide))) {
          await page
            .getByRole('dialog', { name: docsGuide.title, exact: true })
            .getByRole('button', { name: '前往功能', exact: true })
            .click();
          await expectGuidanceDestination(page, docsGuide);
        }
      } else {
        await page.keyboard.press('Escape');
      }

      await page.evaluate(() =>
        window.desktop.mutate({ type: 'system.save', name: '指引示例系统' }),
      );
      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      const more = page.getByRole('button', { name: '当前系统更多操作', exact: true });
      await more.click();
      await page.getByRole('menuitem', { name: '导出资料使用指引', exact: true }).click();
      await expect(catalog).toBeVisible();
      if (exportGuide) {
        await catalog.getByRole('button', { name: exportGuide.title, exact: true }).click();
        await expect(
          page.getByRole('dialog', { name: exportGuide.title, exact: true }),
        ).toBeVisible();
      }
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(more).toBeFocused();
      await expect(page.getByRole('button', { name: '切换系统', exact: true })).toContainText(
        '指引示例系统',
      );

      // Platform-gated ledger category target jump (when available on current platform).
      const accountsGuide = await expectedFeatureGuide(app, 'accounts-secrets');
      if (accountsGuide && guidanceTarget(accountsGuide.entry.target)) {
        await page.getByRole('menuitem', { name: '设置', exact: true }).click();
        await page.getByRole('tab', { name: '使用指引', exact: true }).click();
        await openCatalog.click();
        await catalog.getByRole('button', { name: accountsGuide.title, exact: true }).click();
        await page
          .getByRole('dialog', { name: accountsGuide.title, exact: true })
          .getByRole('button', { name: '前往功能', exact: true })
          .click();
        await expect(
          page
            .getByRole('navigation', { name: '系统资料类型' })
            .getByRole('tab', { name: '账号', exact: true }),
        ).toHaveAttribute('aria-selected', 'true');
        await expect(page.getByRole('complementary', { name: '台账详情' })).toHaveCount(0);
      }

      // Reading guidance must not submit an underlying task draft on Cmd/Ctrl+Enter.
      const editorGuide = await expectedFeatureGuide(app, 'editor-formatting');
      await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
      await page.getByRole('button', { name: '新增任务', exact: true }).click();
      await page.getByLabel('任务标题').fill('只阅读不创建的草稿');
      await page.getByRole('button', { name: '工作任务使用指引', exact: true }).click();
      await expect(catalog).toBeVisible();
      if (editorGuide && editorGuide.placements.includes('tasks')) {
        await catalog.getByRole('button', { name: editorGuide.title, exact: true }).click();
        const dialog = page.getByRole('dialog', { name: editorGuide.title, exact: true });
        if (editorGuide.steps.length > 1)
          await dialog.getByRole('button', { name: '下一步', exact: true }).click();
      }
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^创建任务/ })).toBeVisible({ timeout: 3000 });
      expect((await page.evaluate(() => window.desktop.snapshot())).tasks).toHaveLength(0);
      await expect(page.getByLabel('任务标题')).toHaveValue('只阅读不创建的草稿');
      await page.getByLabel('任务标题').fill('');
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
    } finally {
      await page.context().setOffline(false);
      await app
        .evaluate(
          ({ BrowserWindow }, state) =>
            BrowserWindow.getAllWindows()[0].webContents.send('update-state', state),
          originalUpdate,
        )
        .catch(() => {});
    }
  },
);

sharedTest(
  '指引弹窗遵守浅深主题、增强对比、减少透明度、减少动态效果与窄窗口布局',
  async ({ app, page }, info) => {
    await page.context().setOffline(true);
    try {
      const appearanceGuide = await expectedFeatureGuide(app, 'appearance');
      const fullBackupGuide = await expectedFeatureGuide(app, 'full-backup');
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await page.getByRole('tab', { name: '外观', exact: true }).click();

      for (const theme of ['浅色', '深色'] as const) {
        await page.getByRole('radio', { name: theme, exact: true }).locator('..').click();
        await expect(page.locator('html')).toHaveAttribute(
          'data-theme',
          theme === '浅色' ? 'light' : 'dark',
        );
        const trigger = page.getByRole('button', { name: '外观使用指引', exact: true });
        await trigger.click();
        if (!(await verifyUnavailableOrNoTarget(page, appearanceGuide))) {
          const dialog = page.getByRole('dialog', { name: appearanceGuide!.title, exact: true });
          await expect(
            dialog.getByRole('button', { name: '前往功能', exact: true }),
          ).toBeInViewport();
          await page.keyboard.press('Escape');
          await expect(dialog).toHaveCount(0);
        }
        await expect(trigger).toBeFocused();
      }

      for (const name of ['减少透明度', '增强对比', '减少动态效果'])
        await page.getByRole('switch', { name, exact: true }).check();
      await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].setContentSize(800, 600),
      );
      for (const preference of ['reduce-transparency', 'high-contrast', 'reduce-motion'])
        await expect(page.locator('html')).toHaveAttribute(`data-${preference}`, 'true');

      await page.getByRole('tab', { name: '使用指引', exact: true }).click();
      await page.getByRole('button', { name: '查看全部使用指引', exact: true }).click();
      const targetGuide = fullBackupGuide ?? appearanceGuide;
      if (targetGuide) {
        await page
          .getByRole('dialog', { name: '使用指引', exact: true })
          .getByRole('button', { name: targetGuide.title, exact: true })
          .click();
        const dialog = page.getByRole('dialog', { name: targetGuide.title, exact: true });
        await expect(
          dialog.getByRole('button', { name: `关闭${targetGuide.title}`, exact: true }),
        ).toBeInViewport();
        await expect(
          dialog.getByRole('button', { name: '前往功能', exact: true }),
        ).toBeInViewport();
        expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await page.screenshot({ path: info.outputPath('guidance-dark-narrow.png') });
        if (!(await verifyUnavailableOrNoTarget(page, targetGuide))) {
          await dialog.getByRole('button', { name: '前往功能', exact: true }).click();
          await expectGuidanceDestination(page, targetGuide);
        }
      } else {
        await page.keyboard.press('Escape');
      }
    } finally {
      await page.context().setOffline(false);
      await app
        .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800))
        .catch(() => {});
      await page
        .evaluate(() =>
          window.desktop.mutate({
            type: 'settings',
            theme: 'system',
            highContrast: false,
            reduceMotion: false,
            reduceTransparency: false,
          }),
        )
        .catch(() => {});
    }
  },
);

sharedTest(
  '指引导航安全边界：原生文件选择阻止打开，保存失败保留草稿可重试，取消等待不执行迟到导航',
  async ({ app, page }) => {
    const { DatabaseSync } = await import('node:sqlite');
    let database: InstanceType<typeof DatabaseSync> | undefined;
    try {
      // 1. Native file chooser blocks guidance until dismissed.
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await app.evaluate(({ dialog }) => {
        const original = dialog.showOpenDialog;
        (globalThis as any).guidanceRestoreDialog = () => {
          dialog.showOpenDialog = original;
        };
        dialog.showOpenDialog = (() =>
          new Promise((resolve) => {
            (globalThis as any).guidanceCancelDialog = () =>
              resolve({ canceled: true, filePaths: [] });
          })) as typeof dialog.showOpenDialog;
      });
      await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
      await page.getByRole('button', { name: '从备份恢复', exact: true }).click();
      await expect
        .poll(() => app.evaluate(() => typeof (globalThis as any).guidanceCancelDialog))
        .toBe('function');
      expect(await page.evaluate(() => window.desktop.guidanceAvailability())).toMatchObject({
        available: false,
      });
      await page.getByRole('button', { name: '搜索与新建使用指引', exact: true }).click();
      await expect(
        page.getByRole('status').filter({ hasText: '请等待当前保存、文件选择' }),
      ).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await app.evaluate(() => {
        (globalThis as any).guidanceCancelDialog();
        (globalThis as any).guidanceRestoreDialog();
      });
      await expect
        .poll(() => page.evaluate(() => window.desktop.guidanceAvailability()))
        .toMatchObject({ available: true });
      await page.getByRole('button', { name: '搜索与新建使用指引', exact: true }).click();
      await expect(page.getByRole('dialog', { name: '使用指引', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // 2. Save failure during "前往功能" preserves draft and allows retry once resolved.
      const editorGuide = await expectedFeatureGuide(app, 'editor-formatting');
      await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
      const dataDir = await app.evaluate(() => process.env.CLEVER_WORKBENCH_DATA_DIR!);
      const generation = (await fs.readFile(path.join(dataDir, 'data', 'CURRENT'), 'utf8')).trim();
      database = new DatabaseSync(
        path.join(dataDir, 'data', 'vaults', generation, 'database.sqlite'),
      );
      database.exec(
        "CREATE TRIGGER guidance_draft_failure BEFORE INSERT ON preferences WHEN NEW.key='draft' BEGIN SELECT RAISE(ABORT,'指引验收保存失败'); END",
      );
      await page.getByLabel('快速新增任务').fill('导航失败也要保留的任务草稿');
      await expect(page.getByRole('alert')).toContainText('指引验收保存失败');
      await page.getByRole('button', { name: '工作任务使用指引', exact: true }).click();
      const catalog = page.getByRole('dialog', { name: '使用指引', exact: true });
      if (editorGuide && editorGuide.placements.includes('tasks')) {
        await catalog.getByRole('button', { name: editorGuide.title, exact: true }).click();
        const guide = page.getByRole('dialog', { name: editorGuide.title, exact: true });
        await guide.getByRole('button', { name: '前往功能', exact: true }).click();
        await expect(guide.getByRole('alert')).toContainText('指引验收保存失败');
        await expect(page.getByLabel('快速新增任务')).toHaveValue('导航失败也要保留的任务草稿');
        await expect(
          page.getByRole('menuitem', { name: '工作任务', exact: true, includeHidden: true }),
        ).toHaveAttribute('aria-current', 'page');
        database.exec('DROP TRIGGER guidance_draft_failure');
        await guide.getByRole('button', { name: '前往功能', exact: true }).click();
        await expect(guide).toHaveCount(0);
        await expectGuidanceDestination(page, editorGuide);
        await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
        await expect(page.getByLabel('快速新增任务')).toHaveValue('导航失败也要保留的任务草稿');

        // 3. Closing guidance while navigation availability is pending cancels late navigation.
        await app.evaluate(({ ipcMain }) => {
          (globalThis as any).holdGuidanceNav = false;
          ipcMain.removeHandler('guidance-availability');
          ipcMain.handle('guidance-availability', () => {
            if ((globalThis as any).holdGuidanceNav) {
              (globalThis as any).holdGuidanceNav = false;
              return new Promise((resolve) => {
                (globalThis as any).releaseGuidanceAvailability = () =>
                  resolve({ available: true });
              });
            }
            return { available: true };
          });
        });
        await page.getByRole('button', { name: '工作任务使用指引', exact: true }).click();
        await catalog.getByRole('button', { name: editorGuide.title, exact: true }).click();
        await app.evaluate(() => {
          (globalThis as any).holdGuidanceNav = true;
        });
        await guide.getByRole('button', { name: '前往功能', exact: true }).click();
        await expect
          .poll(() => app.evaluate(() => typeof (globalThis as any).releaseGuidanceAvailability))
          .toBe('function');
        await page.keyboard.press('Escape');
        await expect(guide).toHaveCount(0);
        await app.evaluate(() => (globalThis as any).releaseGuidanceAvailability());
        await page.evaluate(() => window.desktop.guidanceAvailability());
        await page.getByLabel('快速新增任务').fill('关闭指引后继续工作', { timeout: 3000 });
        await expect(page.getByRole('menuitem', { name: '工作任务', exact: true })).toHaveAttribute(
          'aria-current',
          'page',
        );
      } else {
        await page.keyboard.press('Escape');
      }
    } finally {
      database?.exec('DROP TRIGGER IF EXISTS guidance_draft_failure');
      database?.close();
      await app
        .evaluate(() => {
          (globalThis as any).guidanceCancelDialog?.();
          (globalThis as any).guidanceRestoreDialog?.();
          (globalThis as any).holdGuidanceNav = false;
          (globalThis as any).releaseGuidanceAvailability?.();
        })
        .catch(() => {});
    }
  },
);

test('首次只显示当前绑定版本，重启不重复，支持手动重看、跨版本合并与历史缺项降级', async () => {
  test.setTimeout(90_000);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-version-guide-'));
  let app = await launchVersionApp(directory);
  try {
    const current = await app.evaluate(({ app }) => app.getVersion());
    const [major, minor, patch] = current.split('.').map(Number);
    const bump = (delta: number) => `${major}.${minor}.${patch + delta}`;

    // 1. First run shows only current bound version (never replays older versions).
    const initialRecords = [
      release('0.1.0', '不应回放的旧版变化'),
      release(current, '当前版本新增操作说明', 'pending'),
    ];
    let page = await versions(app, initialRecords);
    let prompt = page.getByRole('dialog', { name: '版本操作指引', exact: true });
    await expect(prompt).toBeVisible({ timeout: 6000 });
    await expect(prompt).toContainText('当前版本新增操作说明');
    await expect(prompt).not.toContainText('不应回放的旧版变化');
    await page.keyboard.press('Escape');
    await expect(prompt).toHaveCount(0);

    // 2. Restart does not repeat; manual history allows reviewing bound version.
    await app.close();
    app = await launchVersionApp(directory);
    page = await versions(app, initialRecords);
    prompt = page.getByRole('dialog', { name: '版本操作指引', exact: true });
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '使用指引', exact: true }).click();
    await page.getByRole('button', { name: '查看版本操作说明', exact: true }).click();
    const history = page.getByRole('dialog', { name: '版本操作说明', exact: true });
    await history.getByRole('button', { name: `查看 v${current} 操作说明`, exact: true }).click();
    await expect(prompt).toContainText('当前版本新增操作说明');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(1600);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);

    // 3. Cross-version upgrade merges feature changes, ignores failed pending tags, deduplicates downgrade/re-upgrade.
    const expected = await expectedFeatureGuide(app, 'full-backup');
    const [v1, v2, v3, v5, v6] = [bump(1), bump(2), bump(3), bump(5), bump(6)];
    page = await versions(
      app,
      [
        release(v1, '支持下载后稍后重启'),
        release(v3, '加入安装失败恢复入口'),
        release(v2, '失败标签不应出现', 'pending'),
        {
          ...release(v5, '常规修复', 'pending'),
          operationChange: 'none',
          noOperationReason: '修复内部行为，没有新增操作。',
          changes: [],
        },
      ],
      v5,
    );
    await expect(prompt).toBeVisible({ timeout: 6000 });
    if (expected) {
      await expect(
        prompt.getByRole('button', { name: `查看当前用法：${expected.title}`, exact: true }),
      ).toHaveCount(1);
    } else {
      await expect(
        prompt.getByText('此功能指引已移除或暂不可用，历史摘要仍可阅读。', { exact: true }),
      ).toHaveCount(1);
    }
    await expect(prompt).toContainText('支持下载后稍后重启');
    await expect(prompt).toContainText('加入安装失败恢复入口');
    await expect(prompt).not.toContainText('失败标签不应出现');
    await page.keyboard.press('Escape');
    await versions(app, [release(v2, '降级也不重复')], v2);
    await page.waitForTimeout(1500);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
    await versions(app, [release(v5, '再次升级也不重复')], v5);
    await page.waitForTimeout(1500);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);

    // 4. Explicit no-change launches quietly; missing current release & removed features degrade honestly in history.
    await versions(
      app,
      [
        {
          ...release(v6, '仅内部修复', 'pending'),
          operationChange: 'none',
          noOperationReason: '现有操作方式保持不变。',
          changes: [],
        },
      ],
      v6,
    );
    await page.waitForTimeout(1600);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '使用指引', exact: true }).click();
    await page.getByRole('button', { name: '查看版本操作说明', exact: true }).click();
    await page.getByRole('button', { name: `查看 v${v6} 操作说明`, exact: true }).click();
    await expect(prompt).toContainText('无新增操作：现有操作方式保持不变。');
    await page.keyboard.press('Escape');

    const removedHistory = release('0.1.0', '当时有效的功能说明', 'published', ['removed-feature']);
    removedHistory.changes = [
      { id: 'removed-feature', summary: '历史功能内容仍可追溯', guideIds: ['removed-feature'] },
    ];
    await versions(
      app,
      [removedHistory, release('0.1.1', '草稿或失败版本不应进入历史', 'pending')],
      v6,
    );
    await page.waitForTimeout(1600);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '使用指引', exact: true }).click();
    await page.getByRole('button', { name: '查看版本操作说明', exact: true }).click();
    await expect(history).toContainText('当前版本暂未提供完整操作说明');
    await expect(history).not.toContainText('草稿或失败版本不应进入历史');
    await history.getByRole('button', { name: '查看 v0.1.0 操作说明', exact: true }).click();
    await expect(prompt).toContainText('历史功能内容仍可追溯');
    await expect(prompt).toContainText('此功能指引已移除或暂不可用');
  } finally {
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('持续输入与中文组合、保存失败及新建资料期间版本提示不抢焦点且不弹出放弃确认', async () => {
  test.setTimeout(90_000);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-version-input-defer-'));
  const app = await launchVersionApp(directory);
  const { DatabaseSync } = await import('node:sqlite');
  let database: InstanceType<typeof DatabaseSync> | undefined;
  try {
    const installed = await app.evaluate(({ app }) => app.getVersion());
    const [major, minor, patch] = installed.split('.').map(Number);
    const [v1, v2, v3] = [1, 2, 3].map((d) => `${major}.${minor}.${patch + d}`);

    // 1. Continuous typing & Chinese IME composition.
    let page = await versions(app, [release(v1, '等待编辑完成后介绍变化', 'pending')], v1);
    const homeInput = page.getByLabel('快速新增任务');
    await homeInput.focus();
    await homeInput.dispatchEvent('compositionstart');
    for (let i = 0; i < 12; i++) {
      await homeInput.press('a');
      await page.waitForTimeout(150);
      await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
    }
    await homeInput.dispatchEvent('compositionend');
    await expect(page.getByRole('dialog', { name: '版本操作指引', exact: true })).toBeVisible({
      timeout: 5000,
    });
    await page.keyboard.press('Escape');
    await expect(homeInput).toHaveValue('aaaaaaaaaaaa');
    await expect(homeInput).toBeFocused();
    await homeInput.fill('');

    // 2. Auto-prompt waits for save failure recovery without losing draft or stealing focus.
    const generation = (await fs.readFile(path.join(directory, 'data', 'CURRENT'), 'utf8')).trim();
    database = new DatabaseSync(
      path.join(directory, 'data', 'vaults', generation, 'database.sqlite'),
    );
    database.exec(
      "CREATE TRIGGER version_draft_failure BEFORE INSERT ON preferences WHEN NEW.key='draft' BEGIN SELECT RAISE(ABORT,'版本指引验收保存失败'); END",
    );
    page = await versions(app, [release(v2, '保存成功后再显示', 'pending')], v2);
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    const taskInput = page.getByLabel('快速新增任务');
    await taskInput.fill('仍需保留的任务草稿');
    await expect(page.getByRole('alert')).toContainText('版本指引验收保存失败');
    await page.waitForTimeout(1600);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
    await expect(taskInput).toHaveValue('仍需保留的任务草稿');
    database.exec('DROP TRIGGER version_draft_failure');
    await taskInput.fill('修复后仍需保留的任务草稿');
    await expect(page.getByRole('dialog', { name: '版本操作指引', exact: true })).toBeVisible({
      timeout: 5000,
    });
    await page.keyboard.press('Escape');
    await expect(taskInput).toHaveValue('修复后仍需保留的任务草稿');
    await taskInput.fill('');

    // 3. Creating a new record while availability check resolves does not trigger discard confirmation.
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await app.evaluate(
      ({ app, ipcMain }, { version, record }) => {
        app.getVersion = () => version;
        ipcMain.removeHandler('guidance-versions');
        ipcMain.handle('guidance-versions', () => ({
          currentVersion: app.getVersion(),
          releases: [record],
        }));
        (globalThis as any).guidanceCheckCalls = 0;
        (globalThis as any).releaseGuidanceCheck = undefined;
        (globalThis as any).holdGuidanceCheck = true;
        ipcMain.removeHandler('guidance-availability');
        ipcMain.handle('guidance-availability', () => {
          (globalThis as any).guidanceCheckCalls++;
          if (!(globalThis as any).holdGuidanceCheck) return { available: true };
          return new Promise((resolve) => {
            (globalThis as any).releaseGuidanceCheck = () => {
              (globalThis as any).holdGuidanceCheck = false;
              resolve({ available: true });
            };
          });
        });
      },
      { version: v3, record: release(v3, '等新建资料完成后提示', 'pending') },
    );
    await page.reload();
    await expect
      .poll(() => app.evaluate(() => (globalThis as any).guidanceCheckCalls))
      .toBeGreaterThan(0);
    await page.getByRole('button', { name: '快速新建', exact: true }).click();
    await page
      .getByRole('dialog', { name: '快速新建', exact: true })
      .getByRole('button', { name: '新系统', exact: true })
      .click();
    const form = page.getByRole('dialog', { name: '新系统', exact: true });
    await form.getByLabel('快速新建系统名称').fill('尚未提交的系统');
    await app.evaluate(() => (globalThis as any).releaseGuidanceCheck());
    await page.waitForTimeout(300);
    await expect(form.getByLabel('快速新建系统名称')).toHaveValue('尚未提交的系统');
    await expect(page.getByRole('dialog', { name: '放弃未提交的资料？' })).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: '版本操作指引' })).toHaveCount(0);
    await form.getByRole('button', { name: '关闭新系统', exact: true }).click();
    await page
      .getByRole('dialog', { name: '放弃未提交的资料？' })
      .getByRole('button', { name: '放弃录入', exact: true })
      .click();
    await expect(page.getByRole('dialog', { name: '版本操作指引' })).toContainText(
      '等新建资料完成后提示',
      { timeout: 6000 },
    );
  } finally {
    database?.exec('DROP TRIGGER IF EXISTS version_draft_failure');
    database?.close();
    await app
      .evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().forEach((window) => window.destroy()),
      )
      .catch(() => {});
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('更新重启弹窗、原生文件选择、初始载入与后台繁忙期间版本提示避让并在就绪后显示', async () => {
  test.setTimeout(90_000);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-version-busy-defer-'));
  const app = await launchVersionApp(directory);
  try {
    const expected = await expectedUpdateGuide(app);
    const installedVersion = await app.evaluate(({ app }) => app.getVersion());
    const [major, minor, patch] = installedVersion.split('.').map(Number);
    const bump = (d: number) => `${major}.${minor}.${patch + d}`;
    const [v1, v2, v3, v4, targetVersion] = [bump(1), bump(2), bump(3), bump(4), bump(10)];
    let page = await app.firstWindow();

    // Dismiss bundled first-use prompt if present for the installed version.
    const bundled = await page.evaluate(() => window.desktop.guidanceVersions());
    if (
      bundled.releases.some(
        (item) => item.version === installedVersion && item.operationChange === 'changed',
      )
    ) {
      const firstUse = page.getByRole('dialog', { name: '版本操作指引', exact: true });
      await expect(firstUse).toBeVisible({ timeout: 6000 });
      await page.keyboard.press('Escape');
      await expect(firstUse).toHaveCount(0);
      await expect
        .poll(() => page.evaluate(() => window.desktop.guidanceState()))
        .toMatchObject({ shownThrough: installedVersion, persisted: true });
    }
    await expect
      .poll(async () => (await page.evaluate(() => window.desktop.updateSnapshot())).status, {
        timeout: 30000,
      })
      .not.toBe('checking');

    // 1. Update-restart prompt waits for active guide, and version prompt yields to update-restart prompt.
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '关于与更新', exact: true }).click();
    await page.getByRole('button', { name: '应用更新使用指引', exact: true }).click();
    const guide = page.getByRole('dialog', { name: expected?.title ?? '使用指引', exact: true });
    await expect(guide).toBeVisible();
    if (!expected) await expect(guide).toContainText('此指引暂不可用');
    await app.evaluate(
      ({ BrowserWindow }, { installedVersion, targetVersion }) =>
        BrowserWindow.getAllWindows()[0].webContents.send('update-state', {
          status: 'ready',
          currentVersion: installedVersion,
          preparedId: 'modal-fixture',
          release: {
            version: targetVersion,
            notes: '验收示例',
            pageUrl: '',
            publishedAt: '',
            zip: { name: 'example.zip', size: 1, url: '' },
            checksums: { name: 'SHA256SUMS', size: 1, url: '' },
          },
        }),
      { installedVersion, targetVersion },
    );
    await page.waitForTimeout(400);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(1);
    await expect(guide).toBeVisible();
    await page.keyboard.press('Escape');
    const restart = page.getByRole('dialog', { name: '更新已准备好', exact: true });
    await expect(restart).toBeVisible({ timeout: 4000 });
    await restart.getByRole('button', { name: '稍后重启', exact: true }).click();

    await app.evaluate(
      ({ ipcMain }, { v1, targetVersion }) => {
        (globalThis as any).guidanceUpdateReady = true;
        ipcMain.removeHandler('update-snapshot');
        ipcMain.handle('update-snapshot', () =>
          (globalThis as any).guidanceUpdateReady
            ? {
                status: 'ready',
                currentVersion: v1,
                preparedId: 'modal-fixture-2',
                release: {
                  version: targetVersion,
                  notes: '验收示例',
                  pageUrl: '',
                  publishedAt: '',
                  zip: { name: 'example.zip', size: 1, url: '' },
                  checksums: { name: 'SHA256SUMS', size: 1, url: '' },
                },
              }
            : { status: 'idle', currentVersion: v1 },
        );
      },
      { v1, targetVersion },
    );
    page = await versions(app, [release(v1, '关闭更新重启提示后查看', 'pending')], v1);
    await expect(restart).toBeVisible();
    await page.waitForTimeout(1600);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(1);
    await restart.getByRole('button', { name: '稍后重启', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '版本操作指引', exact: true })).toBeVisible({
      timeout: 5000,
    });
    await page.keyboard.press('Escape');
    await app.evaluate(() => {
      (globalThis as any).guidanceUpdateReady = false;
    });

    // 2. Native file chooser defers both automatic and manual version prompts.
    page = await versions(app, [release(v2, '原生文件选择结束后显示', 'pending')], v2);
    await app.evaluate(({ dialog }) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = (() =>
        new Promise((resolve) => {
          (globalThis as any).finishVersionFileChoice = () =>
            resolve({ canceled: true, filePaths: [] });
        })) as typeof dialog.showOpenDialog;
      (globalThis as any).restoreVersionFileChoice = () => {
        dialog.showOpenDialog = original;
      };
    });
    await page.evaluate(() => {
      void window.desktop.chooseImages().catch(() => {});
    });
    await expect
      .poll(() => app.evaluate(() => typeof (globalThis as any).finishVersionFileChoice))
      .toBe('function');
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '使用指引', exact: true }).click();
    await page.getByRole('button', { name: '查看版本操作说明', exact: true }).click();
    await page.waitForTimeout(1600);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
    await expect(
      page.getByRole('status').filter({ hasText: '请等待当前保存、文件选择' }),
    ).toBeVisible();
    await app.evaluate(() => {
      (globalThis as any).finishVersionFileChoice();
      (globalThis as any).restoreVersionFileChoice();
    });
    await expect(page.getByRole('dialog', { name: '版本操作指引', exact: true })).toBeVisible({
      timeout: 5000,
    });
    await page.keyboard.press('Escape');

    // 3. Initial snapshot loading defers prompt until data is ready.
    const snapshot = await page.evaluate(() => window.desktop.snapshot());
    await app.evaluate(({ ipcMain }, snapshot) => {
      const waiting: (() => void)[] = [];
      (globalThis as any).holdGuidanceSnapshot = true;
      (globalThis as any).finishGuidanceSnapshot = () => {
        (globalThis as any).holdGuidanceSnapshot = false;
        waiting.splice(0).forEach((resolve) => resolve());
      };
      ipcMain.removeHandler('snapshot');
      ipcMain.handle('snapshot', () => {
        if (!(globalThis as any).holdGuidanceSnapshot) return snapshot;
        return new Promise((resolve) => {
          waiting.push(() => resolve(snapshot));
        });
      });
    }, snapshot);
    page = await versions(app, [release(v3, '资料加载完成后再看说明', 'pending')], v3);
    await page.waitForTimeout(1800);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
    await app.evaluate(() => (globalThis as any).finishGuidanceSnapshot());
    await expect(page.getByRole('dialog', { name: '版本操作指引', exact: true })).toBeVisible({
      timeout: 4000,
    });
    await page.keyboard.press('Escape');

    // 4. Busy background operations do not repeatedly poll availability; prompt appears once idle.
    await app.evaluate(({ ipcMain }) => {
      (globalThis as any).guidanceBusyChecks = 0;
      (globalThis as any).guidanceBusy = true;
      ipcMain.removeHandler('guidance-availability');
      ipcMain.handle('guidance-availability', () => {
        (globalThis as any).guidanceBusyChecks++;
        return { available: !(globalThis as any).guidanceBusy };
      });
    });
    page = await versions(app, [release(v4, '繁忙结束后显示操作变化', 'pending')], v4);
    await page.waitForTimeout(2300);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
    expect(await app.evaluate(() => (globalThis as any).guidanceBusyChecks)).toBeLessThanOrEqual(2);
    await app.evaluate(({ BrowserWindow }) => {
      (globalThis as any).guidanceBusy = false;
      BrowserWindow.getAllWindows()[0].webContents.send('guidance-availability-changed');
    });
    await expect(page.getByRole('dialog', { name: '版本操作指引', exact: true })).toContainText(
      '繁忙结束后显示操作变化',
      { timeout: 5000 },
    );
  } finally {
    await app
      .evaluate(() => {
        (globalThis as any).finishVersionFileChoice?.();
        (globalThis as any).restoreVersionFileChoice?.();
        (globalThis as any).finishGuidanceSnapshot?.();
      })
      .catch(() => {});
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('真实恢复旧业务备份不回退设备提示记录，另一新设备恢复后仍按首次提示', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-version-restore-'));
  const other = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-version-device-'));
  let app = await launchVersionApp(directory);
  try {
    const installedVersion = await app.evaluate(({ app }) => app.getVersion());
    const [major, minor, patch] = installedVersion.split('.').map(Number);
    const scenarioVersion = `${major}.${minor}.${patch + 1}`;
    let page = await versions(app, []);
    const filename = path.join(directory, 'before-guidance.cwb');
    await app.evaluate(({ dialog }, filename) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath: filename,
      })) as typeof dialog.showSaveDialog;
    }, filename);
    await page.evaluate(async () => {
      await window.desktop.configureBackup('fictional-guidance-backup-password');
      await window.desktop.backup();
    });
    page = await versions(
      app,
      [release(scenarioVersion, '恢复前的版本说明', 'pending')],
      scenarioVersion,
    );
    const prompt = page.getByRole('dialog', { name: '版本操作指引', exact: true });
    await expect(prompt).toContainText('恢复前的版本说明', { timeout: 5000 });
    await page.keyboard.press('Escape');
    await expect
      .poll(() => page.evaluate(() => window.desktop.guidanceState()))
      .toMatchObject({ shownThrough: scenarioVersion, persisted: true });

    async function restore() {
      await app.evaluate(({ dialog }, filename) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [filename],
        })) as typeof dialog.showOpenDialog;
      }, filename);
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
      await page.getByRole('button', { name: '从备份恢复', exact: true }).click();
      await page.getByLabel('备份密码', { exact: true }).fill('fictional-guidance-backup-password');
      await page.getByRole('button', { name: '校验备份', exact: true }).click();
      await page.getByRole('button', { name: '恢复备份', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: '恢复完成' })).toBeVisible();
    }

    await restore();
    expect(await page.evaluate(() => window.desktop.guidanceState())).toMatchObject({
      shownThrough: scenarioVersion,
      persisted: true,
    });
    await page.reload();
    await page.waitForTimeout(1700);
    await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);

    await app.close();
    app = await launchVersionApp(other);
    page = await versions(app, []);
    const { shownThrough } = await page.evaluate(() => window.desktop.guidanceState());
    await restore();
    expect(await page.evaluate(() => window.desktop.guidanceState())).toMatchObject({
      shownThrough,
    });
    page = await versions(
      app,
      [release(scenarioVersion, '新设备首次说明', 'pending')],
      scenarioVersion,
    );
    await expect(page.getByRole('dialog', { name: '版本操作指引', exact: true })).toContainText(
      '新设备首次说明',
      { timeout: 5000 },
    );
  } finally {
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(other, { recursive: true, force: true });
  }
});

test('未显示提示退出不被消费、正常关闭等待状态落盘，以及损坏或不可写设备记录安全降级', async () => {
  test.setTimeout(120_000);

  await test.step('未实际显示的提示退出后不被消费，再次启动展示并等待状态落盘后关闭', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-version-pending-'));
    let app = await launchVersionApp(directory);
    try {
      const current = await app.evaluate(({ app }) => app.getVersion());
      const records = [release(current, '实际显示后才记为已提示', 'pending')];
      let page = await versions(app, records);
      await page.evaluate(() => {
        const blocker = document.createElement('dialog');
        blocker.setAttribute('aria-label', '正在处理的原生弹窗');
        document.body.append(blocker);
        blocker.showModal();
      });
      await page.waitForTimeout(1500);
      await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
      expect(await page.evaluate(() => window.desktop.guidanceState())).toMatchObject({
        shownThrough: null,
      });

      await app.close();
      app = await launchVersionApp(directory);
      page = await versions(app, records);
      await app.evaluate(async () => {
        const files = process.getBuiltinModule('fs/promises') as typeof import('node:fs/promises');
        const original = files.rename;
        files.rename = (async (...args: Parameters<typeof original>) => {
          if (/[\\/]guidance[\\/]state\.json$/.test(String(args[1])))
            await new Promise<void>((resolve) => {
              (globalThis as any).finishGuidanceRename = resolve;
            });
          return original(...args);
        }) as typeof original;
        (globalThis as any).restoreGuidanceRename = () => {
          files.rename = original;
        };
      });
      await expect(page.getByRole('dialog', { name: '版本操作指引', exact: true })).toBeVisible({
        timeout: 5000,
      });
      await expect
        .poll(() => app.evaluate(() => typeof (globalThis as any).finishGuidanceRename))
        .toBe('function');
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
      await page.waitForTimeout(500);
      expect(page.isClosed()).toBe(false);
      await app.evaluate(() => {
        (globalThis as any).finishGuidanceRename();
        (globalThis as any).restoreGuidanceRename();
      });
      await expect.poll(() => page.isClosed()).toBe(true);
    } finally {
      await app
        .evaluate(() => {
          (globalThis as any).finishGuidanceRename?.();
          (globalThis as any).restoreGuidanceRename?.();
        })
        .catch(() => {});
      await app.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  for (const failure of ['corrupt', 'unwritable'] as const) {
    await test.step(
      failure === 'corrupt'
        ? '设备记录损坏只考虑当前版本并在修复后重启不重复'
        : '设备记录不可写如实提示且在当前进程去重',
      async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-version-state-'));
        if (failure === 'corrupt') {
          await fs.mkdir(path.join(directory, 'guidance'));
          await fs.writeFile(path.join(directory, 'guidance', 'state.json'), '{broken');
        } else {
          await fs.writeFile(path.join(directory, 'guidance'), '阻止测试记录目录写入');
        }
        let app = await launchVersionApp(directory);
        try {
          const current = await app.evaluate(({ app }) => app.getVersion());
          const records = [
            release('0.1.0', '旧变化不回放'),
            release(current, '只介绍当前版本', 'pending'),
          ];
          let page = await versions(app, records);
          const prompt = page.getByRole('dialog', { name: '版本操作指引', exact: true });
          await expect(prompt).toBeVisible({ timeout: 5000 });
          await expect(prompt).not.toContainText('旧变化不回放');
          if (failure === 'unwritable') {
            await expect(prompt).toContainText('重启后可能再次显示');
            await expect
              .poll(() => page.evaluate(() => window.desktop.guidanceState()))
              .toMatchObject({ shownThrough: current, persisted: false });
          }
          await page.keyboard.press('Escape');
          await page.reload();
          await page.waitForTimeout(1600);
          await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);

          await app.close();
          app = await launchVersionApp(directory);
          page = await versions(app, records);
          const restartedPrompt = page.getByRole('dialog', { name: '版本操作指引', exact: true });
          if (failure === 'unwritable') {
            await expect(restartedPrompt).toContainText('重启后可能再次显示', { timeout: 5000 });
          } else {
            await page.waitForTimeout(1600);
            await expect(page.locator('[data-workbench-dialog]')).toHaveCount(0);
          }
        } finally {
          await app.close();
          await fs.rm(directory, { recursive: true, force: true });
        }
      },
    );
  }
});
