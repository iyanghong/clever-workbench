import { expectSelectValue, selectChoice } from './antd-controls';
import { openSystemAction, openSystemLedger } from './ledger-actions';
import { electron } from './launch';
import { sharedDesktopTests } from './shared-desktop';
import { test as isolatedTest, expect, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const sharedTest = sharedDesktopTests('workbench-shell');

async function resetShellState(page: Page) {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1380, height: 880 });
  await page.evaluate(async () => {
    await window.desktop.mutate({
      type: 'settings',
      theme: 'system',
      reduceTransparency: false,
      highContrast: false,
      reduceMotion: false,
    });
    await window.desktop.saveDraft(null);
  });
}

sharedTest.describe('共享工作台壳', () => {
  sharedTest.beforeEach(async ({ page }) => {
    await resetShellState(page);
  });

sharedTest(
  '工作台常用入口、快捷记录与快速新建九项弹窗和上下文继承 @smoke',
  async ({ app, page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await expect(page.getByRole('heading', { name: '我的工作台', exact: true })).toBeVisible({
        timeout: 3000,
      });
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await expect(page.getByRole('button', { name: '快速新建', exact: true })).toBeEnabled();

      await page.evaluate(async () => {
        const systemId = (
          await window.desktop.mutate({ type: 'system.save', name: '工作台订单平台' })
        ).createdId!;
        const environmentId = (
          await window.desktop.mutate({ type: 'environment.save', systemId, name: '生产' })
        ).createdId!;
        await window.desktop.mutate({
          type: 'account.save',
          environmentId,
          name: '工作台超管',
          username: 'admin',
        });
        await window.desktop.mutate({ type: 'system.save', name: 'Ant 财务平台' });
      });

      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await page
        .locator('.home-favorites')
        .getByRole('button', { name: '选择', exact: true })
        .click();
      for (const label of [
        '常用 长期系统 工作台订单平台',
        '常用 工作台订单平台 / 生产 工作台超管',
        '常用 本地工具 ZIP 文本归档',
      ]) {
        const checkbox = page.getByLabel(label, { exact: true });
        await checkbox.check();
        await expect(checkbox).toBeChecked();
      }
      await page.getByRole('button', { name: '完成选择', exact: true }).click();
      await page.getByRole('button', { name: '上移常用 工作台超管', exact: true }).click();
      await expect
        .poll(async () => {
          const labels = await page
            .locator('.favorite-open')
            .evaluateAll((items) => items.map((el) => el.getAttribute('aria-label') ?? ''));
          const accountIndex = labels.indexOf('打开常用账号 工作台超管');
          const systemIndex = labels.indexOf('打开常用系统 工作台订单平台');
          return (
            accountIndex >= 0 &&
            systemIndex > accountIndex &&
            labels.includes('打开常用工具 ZIP 文本归档')
          );
        })
        .toBe(true);

      await page.getByRole('button', { name: '复制用户名 工作台超管', exact: true }).click();
      await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('admin');

      await page.getByLabel('快速新增任务', { exact: true }).fill('检查生产连接');
      await page.getByLabel('快速新增任务', { exact: true }).press('Enter');
      await expect
        .poll(async () =>
          (await page.evaluate(() => window.desktop.snapshot())).tasks.some(
            (t) => t.title === '检查生产连接',
          ),
        )
        .toBe(true);
      await page.getByRole('button', { name: '完成 检查生产连接', exact: true }).click();
      await expect(page.getByRole('button', { name: '完成 检查生产连接', exact: true })).toHaveCount(
        0,
      );

      await page.getByRole('button', { name: '写一份方案', exact: true }).click();
      await page.getByLabel('文档标题').fill('连接排障手册');
      await page.getByRole('textbox', { name: '工作内容' }).fill('先看连接池使用率。');
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await expect(
        page.getByRole('button', { name: '打开文档 连接排障手册', exact: true }),
      ).toBeVisible();

      await page.getByRole('button', { name: '打开常用账号 工作台超管', exact: true }).click();
      await page.getByRole('button', { name: '快速新建', exact: true }).click();
      await page.getByRole('button', { name: '新文档', exact: true }).click();
      await expect(page.getByRole('button', { name: '回到关联对象', exact: true })).toContainText(
        '工作台订单平台 / 生产',
      );

      // Quick-create 9-item dialog layout, narrow dark scroll, keyboard return & shortcut close.
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.emulateMedia({ colorScheme: 'light' });
      const trigger = page.getByRole('button', { name: '快速新建', exact: true });
      await trigger.click();
      const dialog = page.getByRole('dialog', { name: '快速新建', exact: true });
      const work = dialog.getByRole('region', { name: '工作记录', exact: true });
      const ledger = dialog.getByRole('region', { name: '台账资料', exact: true });
      await expect(work).toBeVisible();
      await expect(ledger).toBeVisible();
      await expect(work.getByRole('button')).toHaveText([
        /新任务.*标题即可/,
        /新文档.*直接开始记录/,
      ]);
      await expect(ledger.getByRole('button')).toHaveText([
        /新系统/,
        /新访问入口/,
        /新账号/,
        /新服务器/,
        /新资源/,
        /新环境/,
        /新服务/,
      ]);
      await expect(dialog.getByRole('button')).toHaveCount(10);
      // Both bounds must come from the same frame of the opening animation.
      const boundsByGroup = await work.or(ledger).evaluateAll((groups) =>
        Object.fromEntries(
          groups.map((group) => {
            const { top, bottom, height } = group.getBoundingClientRect();
            return [group.querySelector('h3')!.textContent, { top, bottom, height }];
          }),
        ),
      );
      expect(boundsByGroup['工作记录'].height).toBeGreaterThan(0);
      expect(boundsByGroup['台账资料'].height).toBeGreaterThan(0);
      expect(boundsByGroup['工作记录'].bottom).toBeLessThanOrEqual(boundsByGroup['台账资料'].top);

      await page.setViewportSize({ width: 880, height: 620 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      const service = ledger.getByRole('button', { name: '新服务', exact: true });
      await service.focus();
      await expect(service).toBeInViewport();
      const closeQuick = dialog.getByRole('button', { name: '关闭快速新建', exact: true });
      await expect(closeQuick).toBeInViewport();
      expect(
        await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1),
      ).toBe(true);
      const bounds = await dialog.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.y).toBeGreaterThanOrEqual(0);
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(620);
      await page.screenshot({
        animations: 'disabled',
        path: info.outputPath('create-groups-dark-narrow.png'),
      });
      await page.keyboard.press('Enter');
      const form = page.getByRole('dialog', { name: '新服务', exact: true });
      await expect(form.getByLabel('快速新建服务名称')).toBeFocused();
      await form.getByRole('button', { name: '其他类型', exact: true }).click();
      await expect(work).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await page.keyboard.press('ControlOrMeta+n');
      await expect(dialog).toBeVisible();
      await closeQuick.click();
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();

      // Unified quick-create context inheritance chain + AntD Select discard guard + task draft preservation.
      await page.setViewportSize({ width: 1380, height: 880 });
      await page.emulateMedia({ colorScheme: 'light' });
      const choose = async (name: string) => {
        await trigger.click();
        await page.getByRole('button', { name, exact: true }).click();
      };
      await choose('新系统');
      await page.getByLabel('快速新建系统名称', { exact: true }).fill('统一入口平台');
      await page.getByRole('button', { name: '创建系统', exact: true }).click();
      await expect(page.getByRole('button', { name: '切换系统', exact: true })).toContainText(
        '统一入口平台',
      );
      const systemId = await page.evaluate(
        async () =>
          (await window.desktop.snapshot()).systems.find((s) => s.name === '统一入口平台')!.id,
      );

      // AntD Select keyboard open & discard confirmation flow in 新环境 dialog.
      await choose('新环境');
      const envDialog = page.getByRole('dialog', { name: '新环境', exact: true });
      const systemSelect = envDialog.getByLabel('新记录所属系统', { exact: true });
      await expectSelectValue(systemSelect, systemId);
      await systemSelect.focus();
      await systemSelect.press('ArrowDown');
      const popup = page.locator('.ant-select-dropdown').filter({ visible: true });
      await popup.getByText('Ant 财务平台', { exact: true }).click();
      await envDialog.getByRole('button', { name: '关闭新环境', exact: true }).click();
      const discard = page.getByRole('dialog', { name: '放弃未提交的资料？', exact: true });
      await expect(discard).toBeVisible();
      await discard.getByRole('button', { name: '继续填写', exact: true }).click();
      await expect(envDialog).toBeVisible();
      await envDialog.getByRole('button', { name: '关闭新环境', exact: true }).click();
      await page
        .getByRole('dialog', { name: '放弃未提交的资料？' })
        .getByRole('button', { name: '放弃录入', exact: true })
        .click();
      await expect(envDialog).toHaveCount(0);
      await expect(trigger).toBeFocused();

      await choose('新环境');
      await expectSelectValue(page.getByLabel('新记录所属系统'), systemId);
      await page.getByLabel('快速新建环境名称').fill('生产');
      await page.getByRole('button', { name: '创建环境', exact: true }).click();
      const environmentId = await page.evaluate(
        async (sid) =>
          (await window.desktop.snapshot()).environments.find(
            (e) => e.systemId === sid && e.name === '生产',
          )!.id,
        systemId,
      );
      await choose('新资源');
      await expectSelectValue(page.getByLabel('新记录所属环境'), environmentId);
      await page.getByLabel('快速新建资源名称').fill('主缓存');
      await page.getByRole('button', { name: '创建资源', exact: true }).click();
      const resourceId = await page.evaluate(
        async (eid) =>
          (await window.desktop.snapshot()).resources.find(
            (r) => r.environmentId === eid && r.name === '主缓存',
          )!.id,
        environmentId,
      );
      await choose('新账号');
      await expectSelectValue(page.getByLabel('新账号所属资源'), resourceId);
      await page.getByLabel('快速新建账号名称').fill('应用连接');
      await page.getByRole('button', { name: '创建账号', exact: true }).click();
      await expect(page.getByRole('heading', { name: '应用连接', exact: true })).toBeVisible();

      await page.evaluate(() =>
        window.desktop.saveDraft({
          title: '尚未提交的排障记录',
          projectId: null,
          markdown: '保留这个草稿正文',
          content: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '保留这个草稿正文' }] }],
          },
        }),
      );
      await choose('新任务');
      await page.getByLabel('快速新建任务标题').fill('排查主缓存');
      await page.getByRole('button', { name: '创建任务', exact: true }).click();
      await expect(page.getByLabel('任务标题', { exact: true })).toHaveValue('排查主缓存');
      const state = await page.evaluate(async () => {
        const snapshot = await window.desktop.snapshot();
        const task = snapshot.tasks.find((item) => item.title === '排查主缓存')!;
        return { task, draft: snapshot.draft };
      });
      expect(state.task).toMatchObject({ systemId, environmentId: null, resourceId: null });
      expect(state.draft?.markdown).toBe('保留这个草稿正文');
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await expect(page.getByLabel('快速新增任务')).toHaveValue('尚未提交的排障记录');
      expect(errors).toEqual([]);
    } finally {
      await resetShellState(page);
    }
  },
);

sharedTest(
  '台账弹窗校验与滚动关闭保护，以及任务回收站恢复和新建草稿保留',
  async ({ page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.getByRole('menuitem', { name: '台账', exact: true }).waitFor();
      const recoverySystemId = await page.evaluate(async () => {
        const projectId = (
          await window.desktop.mutate({
            type: 'project.create',
            name: '协作平台一期',
            color: '#007aff',
          })
        ).createdId!;
        const systemId = (
          await window.desktop.mutate({ type: 'system.save', name: '协作平台', projectId })
        ).createdId!;
        await window.desktop.mutate({
          type: 'environment.save',
          systemId,
          name: '研发（测试）内网',
        });
        return (await window.desktop.mutate({ type: 'system.save', name: '恢复验证平台' }))
          .createdId!;
      });

      await openSystemLedger(page, '协作平台');
      await openSystemAction(page, '系统信息');
      const system = page.getByRole('dialog', { name: '系统信息', exact: true });
      await expect(system.getByRole('button', { name: '关闭系统信息', exact: true })).toBeVisible();
      await expect
        .poll(() =>
          system
            .getByLabel('当前项目', { exact: true })
            .locator(
              'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " ")," ant-select ")][1]',
            )
            .evaluate((el) => el.getBoundingClientRect().height),
        )
        .toBeGreaterThanOrEqual(32);
      await system.getByLabel('系统说明', { exact: true }).fill('保持简单、快速查询。');
      await system.getByLabel('系统名称', { exact: true }).fill('');
      await system.getByRole('button', { name: '关闭系统信息', exact: true }).click();
      await expect(system).toBeVisible();
      await expect(system.getByRole('alert')).toBeVisible();
      await expect(system.getByLabel('系统名称', { exact: true })).toHaveValue('');
      await system.getByLabel('系统名称', { exact: true }).fill('协作平台');
      await system.getByRole('tab', { name: '环境管理', exact: true }).click();
      const environmentName = system.getByLabel('环境名称 研发（测试）内网', { exact: true });
      await expect(environmentName).toHaveValue('研发（测试）内网');
      for (const width of [1380, 540]) {
        await page.setViewportSize({ width, height: 800 });
        await page.emulateMedia({ colorScheme: width === 540 ? 'dark' : 'light' });
        expect(
          await environmentName.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
        expect(
          await system.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
      }
      await page.setViewportSize({ width: 1380, height: 800 });
      await page.emulateMedia({ colorScheme: 'light' });
      await system.getByRole('tab', { name: '项目档案', exact: true }).click();
      await expect(system.getByLabel('项目名称', { exact: true })).toBeVisible();
      await system.getByRole('button', { name: '关闭系统信息', exact: true }).click();
      await expect(system).toHaveCount(0);
      expect(
        await page.evaluate(
          async () =>
            (await window.desktop.snapshot()).systems.find((s) => s.name === '协作平台')!.notes,
        ),
      ).toBe('保持简单、快速查询。');

      await page.getByRole('button', { name: '批量录入', exact: true }).click();
      const paste = page.getByRole('dialog', { name: '批量录入 · 校对后新增', exact: true });
      await expect
        .poll(() =>
          paste
            .getByLabel('粘贴表格', { exact: true })
            .evaluate((el) => el.getBoundingClientRect().height),
        )
        .toBeGreaterThanOrEqual(150);
      await page.setViewportSize({ width: 880, height: 620 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      expect(await paste.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.screenshot({
        animations: 'disabled',
        path: info.outputPath('paste-dark-narrow.png'),
      });
      await page.emulateMedia({ colorScheme: 'light' });
      await paste
        .getByLabel('粘贴表格', { exact: true })
        .fill(
          '名称\tIP\n' +
            Array.from({ length: 20 }, (_, i) => `应用节点 ${i}\t192.0.2.${i + 1}`).join('\n'),
        );
      await paste.getByRole('button', { name: '读取文本', exact: true }).click();
      await paste.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      expect(await paste.evaluate((el) => el.scrollTop)).toBeGreaterThan(100);
      await paste.getByRole('button', { name: '关闭批量录入 · 校对后新增', exact: true }).click();
      await expect(paste.getByText('这些资料尚未提交，离开将丢弃本次录入内容。')).toBeVisible();
      await expect(paste.getByRole('button', { name: '继续校对', exact: true })).toBeInViewport();
      await expect(paste.getByRole('button', { name: '继续校对', exact: true })).toBeFocused();
      await paste.getByRole('button', { name: '放弃并离开', exact: true }).click();

      await page.getByRole('tab', { name: '运行维护', exact: true }).click();
      await page.getByRole('button', { name: '新增运行维护', exact: true }).click();
      const operation = page.getByRole('dialog', { name: '新增运维记录', exact: true });
      await expect(operation.getByRole('button', { name: '取消', exact: true })).toBeVisible();
      await operation.getByRole('button', { name: '关闭新增运维记录', exact: true }).click();
      await expect(operation).toHaveCount(0);

      await openSystemAction(page, '系统信息');
      await system.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      const closeSystem = system.getByRole('button', { name: '关闭系统信息', exact: true });
      expect(
        await closeSystem.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return (
            document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') ===
            el
          );
        }),
      ).toBe(true);
      expect(await system.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.keyboard.press('Escape');
      await expect(system).toHaveCount(0);
      await expect(page.getByRole('button', { name: '当前系统更多操作', exact: true })).toBeFocused();

      // Task capture, editor save, completion, trash delete & recovery to retrospective, draft persistence.
      await page.setViewportSize({ width: 1380, height: 880 });
      await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
      await expect(page.getByRole('heading', { name: '工作任务' })).toBeVisible();
      await selectChoice(page.getByLabel('系统范围', { exact: true }), recoverySystemId);
      const quick = page.getByLabel('快速新增任务');
      await quick.fill('修复登录超时');
      await quick.press('Enter');
      await expect(page.getByRole('button', { name: /修复登录超时.*恢复验证平台/ })).toBeVisible();
      await page.getByRole('button', { name: /修复登录超时.*恢复验证平台/ }).click();
      const editor = page.getByRole('textbox', { name: '工作内容' });
      await editor.fill('已定位问题，补充重试机制。');
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await page.getByRole('button', { name: /修复登录超时.*恢复验证平台/ }).click();
      await expect(editor).toContainText('补充重试机制');
      await page.getByRole('button', { name: '标记完成', exact: true }).click();
      await expect(page.getByRole('button', { name: '重新打开', exact: true })).toBeVisible();
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await page.getByRole('menuitem', { name: '工作任务', exact: false }).first().click();
      await selectChoice(page.getByLabel('系统范围', { exact: true }), recoverySystemId);
      await page
        .getByRole('radio', { name: /^全部/ })
        .locator('..')
        .click();
      await page.getByRole('button', { name: /修复登录超时.*恢复验证平台/ }).click();
      await page.getByLabel('删除任务', { exact: true }).click();
      await page.getByRole('menuitem', { name: '回收站', exact: true }).click();
      await page.getByLabel('恢复 修复登录超时', { exact: true }).click();
      await page.getByRole('menuitem', { name: '工作回顾', exact: true }).click();
      await expect(page.getByRole('heading', { name: '工作回顾' })).toBeVisible();
      await expect(page.locator('.timeline-row').filter({ hasText: '修复登录超时' })).toBeVisible();

      await page.getByRole('menuitem', { name: '工作任务', exact: false }).first().click();
      await page.getByRole('button', { name: '新增任务', exact: true }).click();
      await page.getByLabel('任务标题', { exact: true }).fill('待整理的工作');
      await page.getByRole('textbox', { name: '工作内容' }).fill('下次继续整理');
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await page.getByRole('button', { name: '新增任务', exact: true }).click();
      await expect(page.getByLabel('任务标题', { exact: true })).toHaveValue('待整理的工作');
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      expect(errors).toEqual([]);
    } finally {
      await resetShellState(page);
    }
  },
);

sharedTest(
  '主题与辅助偏好生效，最小窗口导航位置稳定且全站九个模块在深浅主题下无溢出',
  async ({ page }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.evaluate(async () => {
        const api = window.desktop,
          content = {
            type: 'doc',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: '记录排查过程与处理结论。' }] },
            ],
          };
        const systemId = (await api.mutate({ type: 'system.save', name: '全站外观平台' }))
          .createdId!;
        const tagIds: string[] = [];
        for (const [name, color] of [
          ['外观排障', 'red'],
          ['外观本周', 'blue'],
          ['外观验收', 'green'],
        ] as const)
          tagIds.push((await api.mutate({ type: 'task-tag.save', name, color })).createdId!);
        const now = Math.floor(Date.now() / 60000) * 60000;
        for (const [title, offset] of [
          ['检查生产数据库备份与恢复记录', -3600000],
          ['联调支付回调并核对订单状态', 3600000],
          ['整理系统升级方案及回滚步骤', 10 * 86400000],
        ] as const)
          await api.mutate({
            type: 'task.create',
            draft: {
              title,
              systemId,
              projectId: null,
              content,
              markdown: '记录排查过程与处理结论。',
              dueAt: { kind: 'time', value: now + offset },
              tagIds,
            },
          });
        const id = (await api.mutate({ type: 'document.create' })).createdId!;
        await api.mutate({
          ...(await api.document(id)),
          type: 'document.edit',
          title: '生产环境发布检查与回滚步骤',
          projectId: null,
          systemId: null,
          environmentId: null,
          resourceId: null,
          content,
          markdown: '记录排查过程与处理结论。',
        });
        await api.mutate({
          type: 'access.save',
          systemId,
          name: '构建与发布',
          addresses: [
            {
              label: '内部入口',
              url: 'https://build.example.test/a/long/path/to/release/production',
            },
          ],
        });
      });

      // Theme manual override vs system follow, accessibility switches, keyboard focus outline & nav.
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await page.getByRole('tab', { name: '外观', exact: true }).click();
      await page.getByRole('radio', { name: '浅色', exact: true }).locator('..').click();
      await expect(page.getByRole('radio', { name: '浅色', exact: true })).toBeChecked();
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await page.getByRole('radio', { name: '系统', exact: true }).locator('..').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await page.locator('.ant-segmented').getByText('深色', { exact: true }).click();
      await expect(page.getByRole('radio', { name: '深色', exact: true })).toBeChecked();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

      await page.getByRole('switch', { name: '减少透明度', exact: true }).check();
      await page.getByRole('switch', { name: '增强对比', exact: true }).check();
      await page.getByRole('switch', { name: '减少动态效果', exact: true }).check();
      await expect(page.locator('html')).toHaveAttribute('data-reduce-transparency', 'true');
      await expect(page.locator('html')).toHaveAttribute('data-high-contrast', 'true');
      await expect(page.locator('html')).toHaveAttribute('data-reduce-motion', 'true');
      expect(
        await page
          .locator('.sidebar')
          .evaluate((element) => getComputedStyle(element).backdropFilter),
      ).toBe('none');
      expect(
        await page
          .getByRole('button', { name: '快速新建', exact: true })
          .evaluate((element) => getComputedStyle(element).transitionDuration),
      ).toBe('0s');

      const newButton = page.getByRole('button', { name: '快速新建', exact: true });
      await newButton.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('dialog', { name: '快速新建', exact: true })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(newButton).toBeFocused();
      expect(await newButton.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe(
        'none',
      );
      await page.getByRole('menuitem', { name: '工作台', exact: true }).focus();
      await page.keyboard.press('Enter');
      await page.getByLabel('快速新增任务').focus();
      await page.keyboard.type('键盘完成工作');
      await page.keyboard.press('Enter');
      await expect
        .poll(async () =>
          (await page.evaluate(() => window.desktop.snapshot())).tasks.some(
            (t) => t.title === '键盘完成工作',
          ),
        )
        .toBe(true);

      // Minimum window 820x600 sidebar collapse & stable global toolbar bounds across navigation.
      await resetShellState(page);
      await openSystemLedger(page, '全站外观平台');
      await page.setViewportSize({ width: 820, height: 600 });
      const search = page.getByRole('button', { name: '全局搜索', exact: true });
      const create = page.getByRole('button', { name: '快速新建', exact: true });
      await expect(create).toBeEnabled();
      await expect(page.locator('.sidebar')).toHaveClass(/ant-layout-sider-collapsed/);
      await page
        .locator('.sidebar')
        .evaluate((element) =>
          Promise.all(
            element.getAnimations().map((animation) => animation.finished.catch(() => {})),
          ),
        );
      const searchBounds = await search.boundingBox();
      const createBounds = await create.boundingBox();
      for (const name of ['工作台', '工作任务', '知识库', '设置']) {
        const navigation = page.locator('.sidebar').getByRole('menuitem', { name, exact: true });
        await expect(navigation).toBeInViewport({ ratio: 1 });
        await navigation.click();
        await expect(navigation).toHaveAttribute('aria-current', 'page');
        await expect(create).toBeEnabled();
        await expect(search).toBeInViewport({ ratio: 1 });
        await expect(create).toBeInViewport({ ratio: 1 });
        expect(await search.boundingBox()).toEqual(searchBounds);
        expect(await create.boundingBox()).toEqual(createBounds);
      }

      // All 9 modules in light wide, dark wide, and dark minimum 820x600 window.
      for (const [theme, width, height] of [
        ['light', 1380, 880],
        ['dark', 1380, 880],
        ['dark', 820, 600],
      ] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate((next) => window.desktop.mutate({ type: 'settings', theme: next }), theme);
        await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
        for (const [name, selector] of [
          ['工作台', '.home-content'],
          ['工作任务', '.task-page'],
          ['台账', '.ledger-workspace'],
          ['知识库', '.documents-layout'],
          ['工具', '.tools-content'],
          ['工作回顾', '.review'],
          ['项目档案', '.archive-page'],
          ['回收站', '.task-page'],
          ['设置', '.settings-page'],
        ]) {
          const navigation = page.locator('.sidebar').getByRole('menuitem', { name, exact: true });
          await expect(navigation).toBeInViewport({ ratio: 1 });
          await navigation.click();
          await expect(page.locator(selector)).toBeVisible();
          if (name === '设置') {
            await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
            await expect(page.getByRole('switch', { name: '自动备份', exact: true })).toBeVisible();
          }
          if (name === '工作台') {
            await expect(
              page.locator('.home-task').filter({ hasText: '检查生产数据库备份与恢复记录' }),
            ).toBeVisible();
          }
          if (name === '台账') {
            await expect(
              page.getByRole('button', { name: '新增访问入口', exact: true }),
            ).toBeVisible();
          }
          if (name === '知识库') {
            const docFile = page
              .locator('.kb-tree .kb-file')
              .filter({ hasText: '生产环境发布检查与回滚步骤' });
            await expect(docFile).toBeVisible();
            await docFile.click();
            await expect(page.getByLabel('文档标题', { exact: true })).toHaveValue(
              '生产环境发布检查与回滚步骤',
            );
            const editor = page.getByRole('textbox', { name: '工作内容', exact: true });
            const textColor = await page
              .getByLabel('文档标题', { exact: true })
              .evaluate((element) => getComputedStyle(element).color);
            await expect(editor).toHaveCSS('color', textColor);
            if (theme === 'dark')
              await expect(page.locator('.vditor-ir')).not.toHaveCSS(
                'background-color',
                'rgb(255, 255, 255)',
              );
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
            true,
          );
        }

        await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
        await page
          .locator('.task-open')
          .filter({ hasText: '检查生产数据库备份与恢复记录' })
          .click();
        await page.locator('.task-properties .ant-collapse-header').click();
        await expect(page.getByLabel('预计完成日期', { exact: true })).toBeVisible();
        await page.locator('.task-properties .ant-collapse-header').click();
        await page.getByRole('button', { name: '关闭详情', exact: true }).click();

        await page.getByRole('menuitem', { name: '台账', exact: true }).click();
        await page.getByRole('button', { name: '新增访问入口', exact: true }).click();
        await expect(
          page.getByRole('button', { name: '关闭新增访问入口', exact: true }),
        ).toBeInViewport();
        await page.getByLabel('首个账号密码', { exact: true }).fill('fixture-appearance-secret');
        await page.keyboard.press('Escape');
        const discard = page.getByRole('dialog', { name: '放弃未提交的资料？', exact: true });
        await expect(discard).toBeVisible();
        await discard.getByRole('button', { name: '放弃录入', exact: true }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);

        await page.getByRole('menuitem', { name: '工具', exact: true }).click();
        await page
          .getByRole('article')
          .filter({ has: page.getByRole('heading', { name: 'ZIP 文本归档', exact: true }) })
          .getByRole('button', { name: 'ZIP 文本归档', exact: true })
          .click();
        await expect(page.getByRole('heading', { name: 'ZIP 文本归档', exact: true })).toBeVisible();
        await expect(page.getByLabel('待归档文件或目录', { exact: true })).toBeEnabled();

        await page.getByRole('button', { name: '快速新建', exact: true }).click();
        await expect(page.getByRole('dialog', { name: '快速新建', exact: true })).toBeVisible();
        await page.keyboard.press('Escape');
      }

      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await page.getByRole('tab', { name: '外观', exact: true }).click();
      await page.getByRole('radio', { name: '浅色', exact: true }).focus();
      await page.keyboard.press('ArrowRight');
      await expect(page.getByRole('radio', { name: '深色', exact: true })).toBeFocused();
      await page.getByRole('switch', { name: '增强对比', exact: true }).check();
      await page.getByRole('switch', { name: '减少动态效果', exact: true }).check();
      await expect(page.locator('.sidebar')).toHaveCSS('backdrop-filter', 'none');
      await page.screenshot({
        path: info.outputPath('accessible-820.png'),
        animations: 'disabled',
      });
      expect(errors).toEqual([]);
    } finally {
      await resetShellState(page);
    }
  },
);

sharedTest(
  '全局搜索区分环境，可从结果按需解锁复制秘密并用键盘定位文档',
  async ({ app, page }, testInfo) => {
    await page.evaluate(async () => {
      const systemId = (
        await window.desktop.mutate({ type: 'system.save', name: '搜索订单平台' })
      ).createdId!;
      for (const name of ['生产', '测试']) {
        const environmentId = (
          await window.desktop.mutate({ type: 'environment.save', systemId, name })
        ).createdId!;
        const resourceId = (
          await window.desktop.mutate({
            type: 'resource.save',
            environmentId,
            kind: 'redis',
            name: '搜索缓存',
          })
        ).createdId!;
        const accountId = (
          await window.desktop.mutate({
            type: 'account.save',
            environmentId,
            resourceId,
            name: '搜索应用连接',
            username: name === '生产' ? 'app-prod' : 'app-test',
          })
        ).createdId!;
        if (name === '生产') {
          await window.desktop.initializeVault('fictional-master-password');
          await window.desktop.saveSecret(accountId, 'password', 'fictional-search-secret');
        }
      }
      const id = (await window.desktop.mutate({ type: 'document.create', context: { systemId } }))
        .createdId!;
      const document = await window.desktop.document(id);
      await window.desktop.mutate({
        ...document,
        type: 'document.edit',
        title: '缓存排障方案',
        markdown: 'Redis连接池耗尽-8471的处理步骤',
      });
      await window.desktop.lockVault();
    });

    await page.getByRole('button', { name: '全局搜索', exact: true }).click({ timeout: 3000 });
    await page.getByLabel('搜索工作台内容').fill('搜索订单平台 生产 Redis');
    await expect(page.getByRole('list', { name: '搜索结果' })).toContainText(
      '搜索订单平台 / 生产 / 搜索缓存',
    );
    await expect(page.getByRole('list', { name: '搜索结果' })).not.toContainText('app-test');
    await page.screenshot({ path: testInfo.outputPath('global-search.png') });

    await page.getByLabel('搜索工作台内容').fill('不存在的资料-9842');
    await page.getByLabel('搜索工作台内容').press('Enter');
    await expect(page.getByRole('dialog', { name: '搜索工作台', exact: true })).toBeVisible();
    await expect(
      page.getByText('没有找到匹配内容，试试系统名、环境或正文关键词。', { exact: true }),
    ).toBeVisible();

    await page.getByLabel('搜索工作台内容').fill('搜索订单平台 生产 Redis');
    await page.getByRole('button', { name: '复制用户名 搜索应用连接', exact: true }).click();
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('app-prod');

    await page.getByRole('button', { name: '复制密码 搜索应用连接', exact: true }).click();
    await page.getByLabel('主密码', { exact: true }).fill('fictional-master-password');
    await page.getByRole('button', { name: '解锁', exact: true }).click();
    await expect
      .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
      .toBe('fictional-search-secret');
    await expect(page.getByLabel('搜索工作台内容')).toHaveValue('搜索订单平台 生产 Redis');

    await page.getByRole('button', { name: '打开账号 搜索应用连接', exact: true }).click();
    await expect(page.locator('.workspace-inspector')).toContainText('app-prod');

    await page.keyboard.press('ControlOrMeta+k');
    await page.getByLabel('搜索工作台内容').fill('连接池耗尽-8471');
    await expect(
      page.getByRole('button', { name: '打开文档 缓存排障方案', exact: true }),
    ).toBeVisible();
    await page.getByLabel('搜索工作台内容').press('ArrowDown');
    await page.getByLabel('搜索工作台内容').press('Enter');
    await expect(page.getByLabel('文档标题')).toHaveValue('缓存排障方案');
  },
);
});

isolatedTest('常用入口顺序与外观和辅助偏好在应用重启后保留', async ({}, testInfo) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-shell-restart-'));
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  if (process.platform === 'darwin') env.CWB_TEST_MOCK_KEYCHAIN = '1';
  delete env.ELECTRON_RUN_AS_NODE;
  let app = await electron.launch({ args: ['.'], env });
  try {
    let page = await app.firstWindow();
    await expect(page.getByRole('heading', { name: '我的工作台', exact: true })).toBeVisible({
      timeout: 3000,
    });
    await page.evaluate(async () => {
      const systemId = (await window.desktop.mutate({ type: 'system.save', name: '订单平台' }))
        .createdId!;
      const environmentId = (
        await window.desktop.mutate({ type: 'environment.save', systemId, name: '生产' })
      ).createdId!;
      await window.desktop.mutate({
        type: 'account.save',
        environmentId,
        name: '超管',
        username: 'admin',
      });
    });
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await page.getByRole('button', { name: '选择常用对象', exact: true }).click();
    for (const label of [
      '常用 长期系统 订单平台',
      '常用 订单平台 / 生产 超管',
      '常用 本地工具 ZIP 文本归档',
    ]) {
      const checkbox = page.getByLabel(label, { exact: true });
      await checkbox.check();
      await expect(checkbox).toBeChecked();
    }
    await page.getByRole('button', { name: '完成选择', exact: true }).click();
    await page.getByRole('button', { name: '上移常用 超管', exact: true }).click();
    await expect(page.locator('.favorite-open').first()).toHaveAttribute(
      'aria-label',
      '打开常用账号 超管',
    );
    await page.getByRole('button', { name: '复制用户名 超管', exact: true }).click();
    await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('admin');

    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('radio', { name: '深色', exact: true }).locator('..').click();
    await page.getByRole('switch', { name: '减少透明度', exact: true }).check();
    await page.getByRole('switch', { name: '增强对比', exact: true }).check();
    await page.getByRole('switch', { name: '减少动态效果', exact: true }).check();
    await expect
      .poll(() => page.evaluate(async () => (await window.desktop.snapshot()).settings))
      .toMatchObject({
        theme: 'dark',
        reduceTransparency: true,
        highContrast: true,
        reduceMotion: true,
      });

    await app.close();
    app = await electron.launch({ args: ['.'], env });
    page = await app.firstWindow();
    await expect(page.getByRole('heading', { name: '我的工作台', exact: true })).toBeVisible();
    await expect(page.locator('.favorite-open').first()).toHaveAttribute(
      'aria-label',
      '打开常用账号 超管',
    );
    await expect(
      page.getByRole('button', { name: '打开常用工具 ZIP 文本归档', exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('home-workbench-restart.png') });
    await page.getByRole('button', { name: '打开常用账号 超管', exact: true }).click();
    await page.getByRole('button', { name: '快速新建', exact: true }).click();
    await page.getByRole('button', { name: '新文档', exact: true }).click();
    await expect(page.getByRole('button', { name: '回到关联对象', exact: true })).toContainText(
      '订单平台 / 生产',
    );

    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await expect(page.getByRole('radio', { name: '深色', exact: true })).toBeChecked();
    for (const name of ['减少透明度', '增强对比', '减少动态效果'])
      await expect(page.getByRole('switch', { name, exact: true })).toBeChecked();
  } finally {
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

isolatedTest('系统减少动态效果生效，原生可访问性变化更新全局材质', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-system-appearance-'));
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.locator('html')).toHaveAttribute('data-reduce-motion', 'true');
    await app.evaluate(({ nativeTheme }) => {
      Object.defineProperty(nativeTheme, 'prefersReducedTransparency', {
        configurable: true,
        value: true,
      });
      Object.defineProperty(nativeTheme, 'shouldUseHighContrastColors', {
        configurable: true,
        value: true,
      });
      nativeTheme.emit('updated');
    });
    await expect(page.locator('html')).toHaveAttribute('data-reduce-transparency', 'true');
    await expect(page.locator('html')).toHaveAttribute('data-high-contrast', 'true');
    expect(
      await page
        .locator('.sidebar')
        .evaluate((element) => getComputedStyle(element).backdropFilter),
    ).toBe('none');
    await app.evaluate(({ nativeTheme }) => {
      Object.defineProperty(nativeTheme, 'prefersReducedTransparency', {
        configurable: true,
        value: false,
      });
      Object.defineProperty(nativeTheme, 'shouldUseHighContrastColors', {
        configurable: true,
        value: false,
      });
      nativeTheme.emit('updated');
    });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const media = await page.evaluate(() => ({
      transparency: matchMedia('(prefers-reduced-transparency: reduce)').matches,
      contrast: matchMedia('(prefers-contrast: more)').matches,
    }));
    await expect(page.locator('html')).toHaveAttribute(
      'data-reduce-transparency',
      String(media.transparency || media.contrast),
    );
    await expect(page.locator('html')).toHaveAttribute(
      'data-high-contrast',
      String(media.contrast),
    );
    await expect(page.locator('html')).toHaveAttribute('data-reduce-motion', 'false');
  } finally {
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

isolatedTest(
  'pasted images survive immediate close, portable backup and restart',
  async ({}, testInfo) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clever-workbench-images-'));
    const environment: Record<string, string> = {
      ...process.env,
      CLEVER_WORKBENCH_DATA_DIR: directory,
    };
    delete environment.ELECTRON_RUN_AS_NODE;
    let application = await electron.launch({ args: ['.'], env: environment });
    try {
      let page = await application.firstWindow();
      await expect(page.getByLabel('快速新增任务')).toBeVisible();
      await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
      await page.getByLabel('快速新增任务').fill('检查截图持久化');
      await page.getByLabel('快速新增任务').press('Enter');
      await page.getByRole('button', { name: /检查截图持久化.*未关联系统/ }).click();
      const editor = page.getByRole('textbox', { name: '工作内容' });
      await editor.fill('这是一条包含本地截图的工作记录。');
      await editor.evaluate((element) => {
        const bytes = Uint8Array.from(
          atob(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
          ),
          (c) => c.charCodeAt(0),
        );
        const data = new DataTransfer();
        data.items.add(new File([bytes], '截图.png', { type: 'image/png' }));
        element.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        );
      });
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await expect(page.getByRole('complementary', { name: '任务详情' })).not.toBeVisible();
      await page.getByRole('button', { name: /检查截图持久化.*未关联系统/ }).click();
      await expect(editor.locator('img')).toBeVisible();
      expect(await editor.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(
        1,
      );
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
      const archive = path.join(directory, 'portable.cwb');
      await application.evaluate(({ dialog }, filename) => {
        (dialog as any).showSaveDialog = async () => ({ canceled: false, filePath: filename });
      }, archive);
      await page.getByRole('button', { name: '导出完整备份', exact: true }).click();
      await page.getByLabel('备份密码', { exact: true }).fill('fictional-image-backup-password');
      await page.getByLabel('确认备份密码').fill('fictional-image-backup-password');
      await page.getByRole('button', { name: '保存并继续', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: '备份已保存' })).toBeVisible();
      await page.getByRole('menuitem', { name: '工作任务', exact: false }).first().click();
      await page.getByLabel('快速新增任务').fill('备份后新增');
      await page.getByLabel('快速新增任务').press('Enter');
      await expect(page.getByRole('button', { name: /备份后新增.*未关联系统/ })).toBeVisible();
      await page.getByRole('menuitem', { name: '设置', exact: true }).click();
      await application.evaluate(({ dialog }, filename) => {
        (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [filename] });
      }, archive);
      await page.getByRole('tab', { name: '备份与恢复', exact: true }).click();
      await page.getByRole('button', { name: '从备份恢复', exact: true }).click();
      await page.getByLabel('备份密码', { exact: true }).fill('fictional-image-backup-password');
      await page.getByRole('button', { name: '校验备份', exact: true }).click();
      await expect(page.getByRole('dialog')).toContainText('1 张图片');
      await page.getByRole('button', { name: '恢复备份', exact: true }).click();
      await expect(page.getByRole('status').filter({ hasText: '恢复完成' })).toBeVisible();
      await page.getByRole('menuitem', { name: '工作任务', exact: false }).first().click();
      await expect(page.getByRole('button', { name: /备份后新增.*未关联系统/ })).toHaveCount(0);
      await page.getByRole('button', { name: /检查截图持久化.*未关联系统/ }).click();
      await expect(page.getByRole('textbox', { name: '工作内容' }).locator('img')).toBeVisible();

      await application.close();
      application = await electron.launch({ args: ['.'], env: environment });
      page = await application.firstWindow();
      await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
      await page.getByRole('button', { name: /检查截图持久化.*未关联系统/ }).click();
      await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('包含本地截图');
      await expect(page.getByRole('textbox', { name: '工作内容' }).locator('img')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('image-recovery.png') });
    } finally {
      await application.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);
