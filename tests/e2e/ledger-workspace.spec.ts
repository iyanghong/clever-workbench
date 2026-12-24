import { selectChoice, expectSelectValue, fillDate } from './antd-controls';
import { openLedgerRecord, openSystemAction, openSystemLedger } from './ledger-actions';
import { test as isolatedTest, expect, type Page } from '@playwright/test';
import { electron } from './launch';
import { sharedDesktopTests } from './shared-desktop';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const test = sharedDesktopTests('ledger-workspace');

const DEFAULT_VIEWPORT = { width: 1380, height: 880 };

async function restoreDefaultDisplay(page: Page, resetSettings = false) {
  await page.setViewportSize(DEFAULT_VIEWPORT).catch(() => {});
  await page
    .emulateMedia({
      colorScheme: 'light',
      contrast: 'no-preference',
      reducedMotion: 'no-preference',
    })
    .catch(() => {});
  if (resetSettings) {
    await page
      .evaluate(() =>
        window.desktop.mutate({
          type: 'settings',
          theme: 'system',
          highContrast: false,
          reduceTransparency: false,
          reduceMotion: false,
        }),
      )
      .catch(() => {});
  }
}

async function openFreshSystemLedger(page: Page, systemName: string) {
  await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
  await openSystemLedger(page, systemName);
}

async function openCreateSystemDialog(page: Page) {
  const emptyButton = page.getByRole('button', { name: '新增系统', exact: true }).first();
  const switcher = page.getByRole('button', { name: '切换系统', exact: true });
  await expect(emptyButton.or(switcher).first()).toBeVisible();
  if (await emptyButton.isVisible()) {
    await emptyButton.click();
    return;
  }
  await switcher.click();
  await page
    .getByRole('dialog', { name: '切换系统', exact: true })
    .getByRole('button', { name: '新增系统', exact: true })
    .click();
}

test('核心台账 CRUD：系统跨项目沿革、服务多环境节点、资源跨环境复制与账号汇总编辑 @smoke', async ({
  page,
}) => {
  await page.setViewportSize(DEFAULT_VIEWPORT);
  try {
    // 1. 系统跨项目保留沿革，任务只保留系统归属
    const projectIds = await page.evaluate(async () => {
      const api = window.desktop;
      const a = (await api.mutate({ type: 'project.create', name: '园区一期', color: '#007aff' }))
          .createdId!,
        b = (await api.mutate({ type: 'project.create', name: '园区二期', color: '#34a271' }))
          .createdId!;
      return { a, b };
    });
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await openCreateSystemDialog(page);
    await page.getByLabel('快速新建系统名称').fill('园区平台');
    await page.getByRole('button', { name: '创建系统', exact: true }).click();
    await openSystemAction(page, '系统信息');
    await selectChoice(page.getByLabel('当前项目', { exact: true }), projectIds.a);
    await page
      .getByRole('dialog', { name: '系统信息' })
      .getByRole('button', { name: '完成', exact: true })
      .click();
    await page.getByRole('button', { name: '快速新建', exact: true }).click();
    await page.getByRole('button', { name: '新任务', exact: true }).click();
    await page.getByLabel('快速新建任务标题').fill('检查生产缓存');
    await page.getByRole('button', { name: '创建任务', exact: true }).click();
    await expect(page.getByLabel('所属项目', { exact: true })).toHaveCount(0);
    await expect(
      page
        .getByLabel('关联系统', { exact: true })
        .locator(
          'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " ")," ant-select ")][1]',
        ),
    ).toContainText('园区平台');
    await openSystemLedger(page, '园区平台');
    await openSystemAction(page, '系统信息');
    await selectChoice(page.getByLabel('当前项目', { exact: true }), projectIds.b);
    await page.getByLabel('系统名称', { exact: true }).fill('智慧园区平台');
    await page
      .getByRole('dialog', { name: '系统信息' })
      .getByRole('button', { name: '完成', exact: true })
      .click();
    const afterProjectSwitch = await page.evaluate(() => window.desktop.snapshot());
    const parkSystem = afterProjectSwitch.systems.find((s) => s.name === '智慧园区平台')!;
    expect(
      afterProjectSwitch.systemProjects
        .filter((l) => l.systemId === parkSystem.id)
        .map((l) => l.projectId),
    ).toEqual([projectIds.a, projectIds.b]);
    expect(afterProjectSwitch.tasks.find((t) => t.title === '检查生产缓存')).toMatchObject({
      systemId: parkSystem.id,
      projectId: null,
    });
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    await page.locator('.task-open').filter({ hasText: '检查生产缓存' }).click();
    await expect(
      page
        .getByLabel('关联系统')
        .locator(
          'xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " ")," ant-select ")][1]',
        ),
    ).toContainText('智慧园区平台');

    // 2. 服务仓库只维护一份，多个环境的独立部署节点可编辑
    const deployIds = await page.evaluate(async () => {
      const api = window.desktop,
        systemId = (await api.mutate({ type: 'system.save', name: '订单部署平台' })).createdId!;
      const testing = (await api.mutate({ type: 'environment.save', systemId, name: '测试' }))
          .createdId!,
        production = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
          .createdId!;
      return { systemId, testing, production };
    });
    await openFreshSystemLedger(page, '订单部署平台');
    await page.getByRole('tab', { name: '应用部署', exact: true }).click();
    await page.getByRole('button', { name: '新增应用部署', exact: true }).click();
    await page.getByLabel('快速新建服务名称').fill('订单服务');
    await page.getByRole('button', { name: '创建服务', exact: true }).click();
    await page
      .getByRole('complementary', { name: '台账详情' })
      .getByRole('button', { name: '编辑', exact: true })
      .click();
    await page.getByLabel('代码仓库', { exact: true }).fill('git@example.test:orders.git');
    await page.getByRole('button', { name: '完成编辑', exact: true }).click();
    for (const [environment, name, address, port] of [
      [deployIds.testing, '测试节点', 'orders.test.internal', '8080'],
      [deployIds.production, '生产节点', 'orders.prod.internal', '8443'],
    ]) {
      await page.getByRole('button', { name: '新增节点', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '新增部署节点' });
      await dialog.getByLabel('节点名称').fill(name);
      await selectChoice(dialog.getByLabel('部署环境'), environment);
      await dialog.getByLabel('独立地址（留空展示服务器地址）').fill(address);
      await dialog.getByLabel('端口', { exact: true }).fill(port);
      await dialog.getByRole('button', { name: '保存节点', exact: true }).click();
    }
    await page.getByRole('button', { name: '编辑节点', exact: true }).first().click();
    const nodeEditor = page.getByRole('dialog', { name: '编辑部署节点' });
    await nodeEditor.getByLabel('端口', { exact: true }).fill('8081');
    await nodeEditor.getByRole('button', { name: '完成', exact: true }).click();
    await page.getByRole('button', { name: '返回清单', exact: true }).click();
    await selectChoice(page.getByLabel('台账环境筛选'), deployIds.testing);
    await openLedgerRecord(page, '应用部署', '订单服务');
    await expect(page.locator('.workspace-node')).toContainText('orders.test.internal');
    await expect(page.locator('.workspace-node')).not.toContainText('orders.prod.internal');
    const afterDeploy = await page.evaluate(() => window.desktop.snapshot());
    const orderService = afterDeploy.services.find(
      (s) => s.systemId === deployIds.systemId && s.name === '订单服务',
    )!;
    expect(orderService.repository).toBe('git@example.test:orders.git');
    const serviceNodes = afterDeploy.deploymentNodes.filter((n) => n.serviceId === orderService.id);
    expect(serviceNodes).toHaveLength(2);
    expect(serviceNodes.some((n) => n.port === '8081')).toBe(true);

    // 3. 资源普通字段编辑与跨环境复制互不影响
    const cacheIds = await page.evaluate(async () => {
      const api = window.desktop,
        systemId = (await api.mutate({ type: 'system.save', name: '缓存复制平台' })).createdId!;
      const a = (await api.mutate({ type: 'environment.save', systemId, name: '生产' })).createdId!,
        b = (await api.mutate({ type: 'environment.save', systemId, name: '测试' })).createdId!;
      await api.mutate({
        type: 'resource.save',
        systemId,
        environmentId: a,
        kind: 'redis',
        name: '订单缓存',
        address: '192.0.2.2',
      });
      return { systemId, a, b };
    });
    await openFreshSystemLedger(page, '缓存复制平台');
    await openLedgerRecord(page, '数据库／中间件', '订单缓存', true);
    await page.getByLabel('连接 1 端口', { exact: true }).fill('6379');
    await page.getByRole('button', { name: '复制资源', exact: true }).click();
    const copyDialog = page.getByRole('dialog');
    await selectChoice(copyDialog.getByLabel('副本目标环境', { exact: true }), cacheIds.b);
    await copyDialog.getByRole('button', { name: '创建副本', exact: true }).click();
    await expect(page.getByRole('heading', { name: '订单缓存 副本', exact: true })).toBeVisible();
    await page
      .getByRole('complementary', { name: '台账详情' })
      .getByRole('button', { name: '编辑', exact: true })
      .click();
    await page.getByLabel('连接 1 地址', { exact: true }).fill('192.0.2.3');
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    const afterCacheCopy = await page.evaluate(() => window.desktop.snapshot());
    const cacheResources = afterCacheCopy.resources.filter((r) => r.systemId === cacheIds.systemId);
    expect(cacheResources.find((r) => r.name === '订单缓存')?.address).toBe('192.0.2.2');
    expect(cacheResources.find((r) => r.name === '订单缓存 副本')).toMatchObject({
      environmentId: cacheIds.b,
      address: '192.0.2.3',
      port: '6379',
    });

    // 4. 账号汇总保留环境和资源归属，普通资料与空用户名可编辑
    const accountSystemId = await page.evaluate(async () => {
      const api = window.desktop,
        systemId = (await api.mutate({ type: 'system.save', name: '账号汇总平台' })).createdId!,
        environmentId = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
          .createdId!,
        resourceId = (
          await api.mutate({
            type: 'resource.save',
            systemId,
            environmentId,
            kind: 'redis',
            name: '缓存',
          })
        ).createdId!;
      await api.mutate({ type: 'account.save', environmentId, name: '超管', username: 'admin' });
      await api.mutate({ type: 'account.save', environmentId, resourceId, name: '应用连接' });
      return systemId;
    });
    await openFreshSystemLedger(page, '账号汇总平台');
    await openLedgerRecord(page, '账号', '应用连接', true);
    await expect(page.getByLabel('账号用户名', { exact: true })).toHaveValue('');
    await page.getByLabel('账号用户名', { exact: true }).fill('application');
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await openLedgerRecord(page, '账号', '超管', true);
    await expect(page.getByLabel('账号用户名', { exact: true })).toHaveValue('admin');
    const afterAccounts = await page.evaluate(() => window.desktop.snapshot());
    const systemAccounts = afterAccounts.accounts.filter((a) => a.systemId === accountSystemId);
    expect(systemAccounts.find((a) => a.name === '应用连接')?.username).toBe('application');
    expect(systemAccounts).toHaveLength(2);
  } finally {
    await restoreDefaultDisplay(page);
  }
});

test('只读台账工作区、同名环境校验、共享范围复用与任务系统范围筛选', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  const onError = (e: Error) => errors.push(e.message);
  page.on('pageerror', onError);
  try {
    // Match a small CI desktop, where task details cover the list controls.
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.getByRole('menuitem', { name: '台账', exact: true }).waitFor();
    const seed = await page.evaluate(async () => {
      const api = window.desktop,
        systemId = (await api.mutate({ type: 'system.save', name: '协作范围平台' })).createdId!;
      const prod = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
        .createdId!;
      const testing = (await api.mutate({ type: 'environment.save', systemId, name: '测试' }))
        .createdId!;
      const server = (
        await api.mutate({
          type: 'resource.save',
          systemId,
          environmentId: null,
          kind: 'server',
          name: '应用节点 01',
          address: '192.0.2.11',
          fields: { CPU: '16 核', 内存: '32 GB', 操作系统: 'Kylin Linux V10' },
        })
      ).createdId!;
      await api.mutate({
        type: 'account.save',
        resourceId: server,
        environmentId: null,
        name: '运维',
        username: 'deploy',
      });
      const service = (await api.mutate({ type: 'service.save', systemId, name: '协作 API' }))
        .createdId!;
      await api.mutate({
        type: 'node.save',
        value: {
          serviceId: service,
          environmentId: prod,
          name: '主节点',
          serverId: server,
          address: '',
          port: '8080',
          notes: '',
          mode: 'fixed',
          count: '',
        },
      });
      const task = (
        await api.mutate({
          type: 'task.create',
          draft: {
            title: '检查新台账界面',
            systemId,
            projectId: null,
            markdown: '',
            content: { type: 'doc', content: [{ type: 'paragraph' }] },
          },
        })
      ).createdId!;
      const filterA = (await api.mutate({ type: 'system.save', name: '任务筛选甲' })).createdId!;
      const filterB = (await api.mutate({ type: 'system.save', name: '任务筛选乙' })).createdId!;
      for (const [title, owner] of [
        ['甲系统专属任务', filterA],
        ['乙系统专属任务', filterB],
        ['未关联范围任务', null],
      ] as const) {
        await api.mutate({
          type: 'task.create',
          draft: {
            title,
            systemId: owner,
            projectId: null,
            markdown: '',
            content: { type: 'doc', content: [{ type: 'paragraph' }] },
          },
        });
      }
      return { systemId, prod, testing, server, task, filterA, filterB };
    });

    await openFreshSystemLedger(page, '协作范围平台');
    await openSystemAction(page, '系统信息');
    const info = page.getByRole('dialog', { name: '系统信息' });
    await info.getByRole('tab', { name: '环境管理', exact: true }).click();
    await info.getByLabel('环境名称 生产', { exact: true }).fill('测试');
    await info.getByRole('button', { name: '完成', exact: true }).click();
    await expect(info).toBeVisible();
    await expect(info.getByRole('alert')).toContainText('同名');
    await info.getByLabel('环境名称 生产', { exact: true }).fill('生产');
    await info.getByRole('button', { name: '完成', exact: true }).click();
    await page.getByRole('tab', { name: '服务器', exact: true }).click();
    await page.getByRole('button', { name: /应用节点 01.*系统通用/ }).click();
    const detail = page.getByRole('complementary', { name: '台账详情' });
    await expect(detail.getByText('deploy', { exact: true })).toBeVisible();
    await expect(detail.locator('input')).toHaveCount(0);
    await detail.getByRole('button', { name: '编辑', exact: true }).click();
    await page.getByLabel('生产', { exact: true }).check();
    await page.getByLabel('测试', { exact: true }).check();
    await page.getByLabel('地点与网络标签').fill('内网');
    await detail.getByRole('button', { name: '完成编辑', exact: true }).click();
    await expect
      .poll(async () =>
        page.evaluate(
          async (id) =>
            (await window.desktop.snapshot()).scopes.find((s) => s.ownerId === id)?.environmentIds
              .length,
          seed.server,
        ),
      )
      .toBe(2);
    await detail.getByRole('button', { name: '返回清单', exact: true }).click();
    await selectChoice(page.getByLabel('台账环境筛选'), seed.testing);
    await expect(
      page.locator('.workspace-list td:first-child').getByRole('button', { name: /应用节点 01/ }),
    ).toBeVisible();
    await page.getByRole('tab', { name: '应用部署', exact: true }).click();
    await page.getByRole('button', { name: /协作 API.*系统通用/ }).click();
    await page.getByRole('button', { name: '新增节点', exact: true }).click();
    await expectSelectValue(page.getByLabel('部署环境', { exact: true }), seed.testing);
    await page.getByLabel('节点名称', { exact: true }).fill('测试节点');
    await page.getByRole('button', { name: '保存节点', exact: true }).click();
    await detail.getByRole('button', { name: '返回清单', exact: true }).click();
    await selectChoice(page.getByLabel('台账环境筛选'), 'all');
    await page.getByRole('button', { name: /协作 API.*系统通用/ }).click();
    await expect(page.getByText('地址来自服务器', { exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('ledger-workspace.png') });

    // 任务页系统范围切换（具体系统 / 未关联 / 全部）、非拖拽热区、紧凑布局、开始时间与批量归属
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    await expect(page.getByLabel('所属项目')).toHaveCount(0);
    const scope = page.getByLabel('系统范围', { exact: true });
    await expect(page.getByText('甲系统专属任务', { exact: true })).toBeVisible();
    await expect(page.getByText('乙系统专属任务', { exact: true })).toBeVisible();
    // DOM selection bypasses Electron's native hit testing, so verify the mouse
    // target is excluded from a draggable title bar as well as checking filtering.
    const draggable = await scope.evaluate((element) => {
      for (let node: Element | null = element; node; node = node.parentElement) {
        const region = getComputedStyle(node).getPropertyValue('app-region');
        if (region === 'no-drag') return false;
        if (region === 'drag') return true;
      }
      return false;
    });
    expect(draggable, '系统选择控件必须接收原生鼠标点击，不能成为窗口拖动区域').toBe(false);
    await selectChoice(scope, seed.filterA);
    await expectSelectValue(scope, seed.filterA);
    await expect(page.getByText('甲系统专属任务', { exact: true })).toBeVisible();
    await expect(page.getByText('乙系统专属任务', { exact: true })).toHaveCount(0);
    await selectChoice(scope, seed.filterB);
    await expectSelectValue(scope, seed.filterB);
    await expect(page.getByText('乙系统专属任务', { exact: true })).toBeVisible();
    await expect(page.getByText('甲系统专属任务', { exact: true })).toHaveCount(0);
    await selectChoice(scope, 'none');
    await expectSelectValue(scope, 'none');
    await expect(page.getByText('未关联范围任务', { exact: true })).toBeVisible();
    await expect(page.getByText('乙系统专属任务', { exact: true })).toHaveCount(0);
    await selectChoice(scope, 'all');
    await expect(page.getByText('甲系统专属任务', { exact: true })).toBeVisible();
    await expect(page.getByText('乙系统专属任务', { exact: true })).toBeVisible();

    await selectChoice(scope, seed.systemId);
    await page.getByRole('radio', { name: '紧凑', exact: true }).locator('..').click();
    await expect(page.locator('.task-list')).toHaveClass(/compact-tasks/);
    await expect
      .poll(() =>
        page
          .locator('.task-row')
          .first()
          .evaluate((e) => e.getBoundingClientRect().height),
      )
      .toBe(44);
    await page.locator('.task-open').filter({ hasText: '检查新台账界面' }).click();
    await page.getByLabel('修改开始时间').click();
    const start = new Date();
    start.setDate(start.getDate() - 2);
    const local = new Date(start.getTime() - start.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
    await fillDate(page.getByLabel('开始时间', { exact: true }), local);
    await page.getByRole('button', { name: '应用时间', exact: true }).click();
    const updated = await page.evaluate(async (id) => window.desktop.task(id), seed.task);
    expect(updated.startedAt).toBe(new Date(local).getTime());
    expect(updated.createdAt).toBeGreaterThan(updated.startedAt);
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();
    await page.getByRole('radio', { name: '正常', exact: true }).locator('..').click();
    await expect(page.locator('.task-list')).not.toHaveClass(/compact-tasks/);
    // Keep details closed when using the list's batch actions on a small desktop.
    await page.getByRole('button', { name: '批量关联系统', exact: true }).click();
    await page.getByLabel('选择任务 检查新台账界面', { exact: true }).check();
    await selectChoice(page.getByLabel('批量关联系统', { exact: true }), '');
    await page.getByRole('button', { name: '应用到所选任务', exact: true }).click();
    await expect(page.locator('.task-row')).toHaveCount(0);
    await selectChoice(scope, 'none');
    await expect(page.locator('.task-row').filter({ hasText: '检查新台账界面' })).toHaveCount(1);
    await page.getByRole('menuitem', { name: '工作回顾', exact: true }).click();
    await page.getByRole('radio', { name: '系统回顾', exact: true }).locator('..').click();
    await expect(page.getByLabel('回顾系统')).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    page.off('pageerror', onError);
    await restoreDefaultDisplay(page);
  }
});

test('访问入口与服务器在全部和通用范围调整后编辑账号不丢输入，快速新建服务器适配深浅主题与窄窗口', async ({
  page,
}, info) => {
  try {
    await page.setViewportSize({ width: 1000, height: 760 });
    for (const kind of ['access', 'server'] as const) {
      for (const scope of ['all', 'common'] as const) {
        const systemName = `范围回写-${kind}-${scope}`;
        const { production, accountId } = await page.evaluate(
          async ({ kind, systemName }) => {
            const api = window.desktop,
              systemId = (await api.mutate({ type: 'system.save', name: systemName })).createdId!,
              production = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
                .createdId!;
            const { snapshot } = await api.captureLedger({
              kind,
              systemId,
              environmentId: null,
              name: '待调整记录',
              username: 'before',
            });
            await api.captureLedger({
              kind,
              systemId,
              environmentId: null,
              name: '其他通用记录',
              username: 'fallback',
            });
            const account = snapshot.accounts.find(
              (a) => a.systemId === systemId && a.username === 'before',
            )!;
            return { production, accountId: account.id };
          },
          { kind, systemName },
        );
        await openFreshSystemLedger(page, systemName);
        const label = kind === 'access' ? '访问入口' : '服务器';
        await page.getByRole('tab', { name: label, exact: true }).click();
        await selectChoice(page.getByLabel('台账环境筛选'), scope);
        await openLedgerRecord(page, label, '待调整记录', true);
        await page.getByRole('checkbox', { name: '生产', exact: true }).check();
        await page.getByRole('button', { name: '完成编辑', exact: true }).click();
        await page.getByRole('button', { name: '编辑账号', exact: true }).click();
        await page.getByLabel('账号用户名', { exact: true }).fill('after-unsaved');
        await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
        await page.getByRole('menuitem', { name: '台账', exact: true }).click();
        await selectChoice(page.getByLabel('台账环境筛选'), 'all');
        await openLedgerRecord(page, '账号', '默认账号', true);
        await expect(page.getByLabel('账号用户名', { exact: true })).toHaveValue('after-unsaved');
        const account = (await page.evaluate(() => window.desktop.snapshot())).accounts.find(
          (a) => a.id === accountId,
        );
        expect(account).toMatchObject({ username: 'after-unsaved', environmentId: production });
        await openLedgerRecord(page, label, '待调整记录', true);
        await page.getByRole('checkbox', { name: '生产', exact: true }).uncheck();
        await page.getByRole('button', { name: '完成编辑', exact: true }).click();
        await expect
          .poll(
            async () =>
              (await page.evaluate(() => window.desktop.snapshot())).accounts.find(
                (a) => a.id === accountId,
              )?.environmentId,
          )
          .toBeNull();
        await page.getByRole('button', { name: '返回清单', exact: true }).click();
        await selectChoice(page.getByLabel('台账环境筛选'), 'common');
        await expect(page.locator('.workspace-list')).toContainText('其他通用记录');
      }
    }

    // 快速新建服务器在深浅主题及窄窗口中可填写连接信息，仍支持只填名称
    const quickSystemId = await page.evaluate(
      async () => (await window.desktop.mutate({ type: 'system.save', name: '快速新建连接验证' }))
        .createdId!,
    );
    await openFreshSystemLedger(page, '快速新建连接验证');
    const trigger = page.getByRole('button', { name: '快速新建', exact: true });
    const dialog = page.getByRole('dialog', { name: '新服务器', exact: true });
    for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize(
        theme === 'light' ? { width: 1280, height: 800 } : { width: 820, height: 600 },
      );
      await page.emulateMedia({ colorScheme: theme });
      await page.evaluate(
        (accessible) =>
          window.desktop.mutate({
            type: 'settings',
            theme: 'system',
            highContrast: accessible,
            reduceTransparency: accessible,
            reduceMotion: accessible,
          }),
        theme === 'dark',
      );
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await trigger.click();
      await page.getByRole('button', { name: '新服务器', exact: true }).click();
      await expect(page.getByLabel('服务器名称', { exact: true })).toBeFocused();
      const port = page.getByLabel('服务器端口', { exact: true });
      await expect(port).toHaveValue('');
      await expect(port).toBeInViewport();
      await port.focus();
      await page.keyboard.press('Tab');
      await expect(page.getByLabel('首个账号用户名', { exact: true })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(page.getByLabel('首个账号密码', { exact: true })).toBeFocused();
      await expect(page.getByLabel('首个账号密码', { exact: true })).toBeInViewport();
      expect(
        await dialog.evaluate((element) => element.scrollWidth - element.clientWidth),
      ).toBeLessThanOrEqual(1);
      await page.screenshot({
        animations: 'disabled',
        path: info.outputPath(`server-capture-${theme}.png`),
      });
      await page.getByText('操作系统与硬件配置（可选）', { exact: true }).click();
      await page.getByRole('button', { name: '创建服务器', exact: true }).scrollIntoViewIfNeeded();
      await expect(page.getByRole('button', { name: '创建服务器', exact: true })).toBeInViewport();
      if (theme === 'light')
        await dialog.getByRole('button', { name: '关闭新服务器', exact: true }).click();
      else await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
    }
    await trigger.click();
    await page.getByRole('button', { name: '新服务器', exact: true }).click();
    await page.getByLabel('服务器名称', { exact: true }).fill('待补充连接的节点');
    await page.getByRole('button', { name: '创建服务器', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const state = await page.evaluate(() => window.desktop.snapshot());
    expect(state.resources.find((r) => r.systemId === quickSystemId)).toMatchObject({
      name: '待补充连接的节点',
      port: '',
    });
    expect(state.accounts.filter((a) => a.systemId === quickSystemId)).toHaveLength(0);
  } finally {
    await restoreDefaultDisplay(page, true);
  }
});

test('宽窄窗口台账摘要详情布局、筛选滚动恢复、运维文档联动与七类图标按钮', async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  try {
    await page.emulateMedia({ colorScheme: 'light' });

    // 1. 宽屏摘要与详情宽度比例、切条与 1080px 双栏保留
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.getByRole('menuitem', { name: '台账', exact: true }).waitFor();
    await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '布局验证系统' })).createdId!;
      for (let i = 1; i <= 2; i++) {
        await api.mutate({
          type: 'resource.save',
          systemId,
          environmentId: null,
          kind: 'server',
          name: `应用节点 0${i}`,
          address: `192.0.2.${i}`,
          fields: { 用途: '订单服务' },
        });
      }
    });
    await openFreshSystemLedger(page, '布局验证系统');
    await page.getByRole('tab', { name: '服务器', exact: true }).click();
    await expect(page.getByRole('columnheader', { name: '说明', exact: true })).toBeVisible();
    await page.getByRole('button', { name: /应用节点 01.*系统通用/ }).click();
    const detail = page.getByRole('complementary', { name: '台账详情' });
    const results = page.locator('.workspace-results');
    await expect(detail.getByRole('heading', { name: '应用节点 01', exact: true })).toBeVisible();
    await expect
      .poll(async () => {
        const [left, right] = await Promise.all([results.boundingBox(), detail.boundingBox()]);
        return right!.width / left!.width;
      })
      .toBeGreaterThan(1.6);
    await expect(page.getByRole('columnheader', { name: '说明', exact: true })).toHaveCount(0);
    const search = await page.getByLabel('搜索台账清单').boundingBox();
    const detailBox = await detail.boundingBox();
    expect(search!.x + search!.width).toBeLessThanOrEqual(detailBox!.x);
    await results.getByRole('button', { name: /应用节点 02.*系统通用/ }).click();
    await expect(detail.getByRole('heading', { name: '应用节点 02', exact: true })).toBeVisible();
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('ledger-wide-light.png'),
    });
    // The content area still fits a summary and detail at this desktop width.
    await page.setViewportSize({ width: 1080, height: 760 });
    await expect(results).toBeVisible();
    await expect(detail).toBeVisible();
    expect((await detail.boundingBox())!.width).toBeGreaterThan(500);

    // 2. 摘要搜索保留详情、范围筛选关闭详情，窄窗口返回恢复清单条件和滚动位置
    await page.setViewportSize({ width: 1440, height: 760 });
    const production = await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '连续浏览系统' })).createdId!;
      const environmentId = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
        .createdId!;
      for (let i = 1; i <= 36; i++) {
        const id = (
          await api.mutate({
            type: 'resource.save',
            systemId,
            environmentId,
            kind: 'server',
            name: `应用节点 ${String(i).padStart(2, '0')}${i === 20 ? ' · 负责订单与支付的核心服务节点'.repeat(4) : ''}`,
            address: `node-${i}.${'long-address-'.repeat(10)}example.invalid`,
            fields: i === 20 ? { CPU: '16 核' } : { 用途: '订单服务' },
            notes: i === 20 ? '长期维护记录'.repeat(80) : '',
          })
        ).createdId!;
        await api.mutate({
          type: 'scope.save',
          kind: 'resource',
          ownerId: id,
          scope: { environmentIds: [environmentId], tags: ['内网'] },
        });
      }
      return environmentId;
    });
    await openFreshSystemLedger(page, '连续浏览系统');
    await page.getByRole('tab', { name: '服务器', exact: true }).click();
    await selectChoice(page.getByLabel('台账环境筛选'), production);
    await selectChoice(page.getByLabel('台账标签筛选'), '内网');
    await page.getByLabel('搜索台账清单').fill('应用节点');
    const scrollList = page.locator('.workspace-list');
    const target = scrollList.getByRole('button', { name: /应用节点 20.*生产/ });
    await target.scrollIntoViewIfNeeded();
    const position = await scrollList.evaluate((element) => element.scrollTop);
    expect(position).toBeGreaterThan(200);
    await target.click();
    await expect(detail.getByRole('heading', { name: /^应用节点 20/ })).toBeVisible();
    const selectedSummary = page
      .getByRole('list', { name: '台账摘要清单' })
      .getByRole('listitem')
      .filter({ hasText: '应用节点 20' });
    expect((await selectedSummary.boundingBox())!.height).toBeLessThan(300);
    await scrollList.getByRole('button', { name: /应用节点 36.*生产/ }).scrollIntoViewIfNeeded();
    await page.setViewportSize({ width: 960, height: 760 });
    await expect(page.getByRole('region', { name: '台账清单' })).toBeHidden();
    await expect(detail.getByRole('button', { name: '编辑', exact: true })).toBeInViewport();
    expect(
      await detail.evaluate((element) => element.scrollWidth - element.clientWidth),
    ).toBeLessThanOrEqual(1);
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('ledger-narrow-light.png'),
    });
    await detail.getByRole('button', { name: '返回清单', exact: true }).click();
    await expect(page.getByLabel('搜索台账清单')).toHaveValue('应用节点');
    await expectSelectValue(page.getByLabel('台账环境筛选'), production);
    await expectSelectValue(page.getByLabel('台账标签筛选'), '内网');
    await expect.poll(() => scrollList.evaluate((element) => element.scrollTop)).toBe(position);
    await page.setViewportSize({ width: 1440, height: 760 });
    await target.click();
    await page.getByLabel('搜索台账清单').fill('不存在的节点');
    await expect(detail.getByRole('heading', { name: /^应用节点 20/ })).toBeVisible();
    await expect(page.getByText('这里还没有符合条件的记录', { exact: true })).toBeVisible();
    await page.getByLabel('搜索台账清单').fill('应用节点');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('ledger-wide-dark.png'),
    });
    await page.setViewportSize({ width: 960, height: 760 });
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('ledger-narrow-dark.png'),
    });
    await page.setViewportSize({ width: 1440, height: 760 });
    await selectChoice(page.getByLabel('台账环境筛选'), 'common');
    await expect(detail).toHaveCount(0);
    await expect(page.getByText('这里还没有符合条件的记录', { exact: true })).toBeVisible();
    await page.emulateMedia({ colorScheme: 'light' });

    // 3. 运维多维筛选在摘要与返回清单间保持有效，编辑后可沿步骤和分类进入文档
    await page.setViewportSize({ width: 1440, height: 900 });
    const opIds = await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '运维验收系统' })).createdId!;
      const prod = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
        .createdId!;
      const testing = (await api.mutate({ type: 'environment.save', systemId, name: '测试' }))
        .createdId!;
      const documentId = (
        await api.mutate({
          type: 'document.create',
          context: { systemId, environmentId: prod },
        })
      ).createdId!;
      await api.mutate({
        ...(await api.document(documentId)),
        type: 'document.edit',
        title: '生产备份步骤',
        markdown: '备份后核对校验结果。',
      });
      const operations = [
        { name: '每日数据库备份', kind: 'backup', status: 'active', environmentId: prod },
        { name: '旧数据库备份', kind: 'backup', status: 'inactive', environmentId: prod },
        { name: '测试数据同步', kind: 'job', status: 'unverified', environmentId: testing },
        { name: '系统通用清理', kind: 'job', status: 'active', environmentId: null },
      ] as const;
      for (const value of operations) {
        const id = (
          await api.mutate({
            type: 'operation.save',
            value: {
              ...value,
              systemId,
              resourceId: null,
              serviceId: null,
              documentId: value.name === '每日数据库备份' ? documentId : null,
              frequency: '每日 02:00',
              notes: '确认执行结果后记录异常。',
            },
          })
        ).createdId!;
        if (value.environmentId === prod)
          await api.mutate({
            type: 'scope.save',
            kind: 'operation',
            ownerId: id,
            scope: { environmentIds: [prod], tags: ['内网'] },
          });
      }
      return { systemId, production: prod, testing };
    });
    await openFreshSystemLedger(page, '运维验收系统');
    await page.getByRole('tab', { name: '运行维护', exact: true }).click();
    const listRegion = page.getByRole('region', { name: '台账清单' });
    await expect(listRegion.getByRole('row')).toHaveCount(5);
    await selectChoice(page.getByLabel('台账环境筛选'), opIds.production);
    await expect(listRegion.getByRole('row')).toHaveCount(4);
    await expect(listRegion).toContainText('系统通用清理');
    await selectChoice(page.getByLabel('台账标签筛选'), '内网');
    await selectChoice(page.getByLabel('运维类型筛选'), 'backup');
    await selectChoice(page.getByLabel('运维状态筛选'), 'active');
    await expect(listRegion.getByRole('row')).toHaveCount(2);
    await listRegion.getByRole('button', { name: /每日数据库备份.*生产/ }).click();
    await expect(listRegion.getByRole('listitem')).toHaveCount(1);
    await expect(detail.getByRole('heading', { name: '每日数据库备份', exact: true })).toBeVisible();
    await detail.getByRole('button', { name: '编辑', exact: true }).click();
    await detail.getByLabel('频率', { exact: true }).fill('每日 03:30');
    await selectChoice(page.getByLabel('运维状态筛选'), 'inactive');
    await expect(detail).toHaveCount(0);
    await expect(listRegion.getByRole('row')).toHaveCount(2);
    await expect(listRegion).toContainText('旧数据库备份');
    await expect(listRegion).not.toContainText('每日数据库备份');
    await selectChoice(page.getByLabel('运维状态筛选'), 'active');
    await listRegion.getByRole('button', { name: /每日数据库备份.*生产/ }).click();
    await expect(detail).toContainText('每日 03:30');
    await page.screenshot({ animations: 'disabled', path: info.outputPath('operations-wide.png') });
    await page.setViewportSize({ width: 960, height: 760 });
    await expect(listRegion).toBeHidden();
    await detail.getByRole('button', { name: '返回清单', exact: true }).click();
    await expectSelectValue(page.getByLabel('台账环境筛选'), opIds.production);
    await expectSelectValue(page.getByLabel('台账标签筛选'), '内网');
    await expectSelectValue(page.getByLabel('运维类型筛选'), 'backup');
    await expectSelectValue(page.getByLabel('运维状态筛选'), 'active');
    await selectChoice(page.getByLabel('台账标签筛选'), 'all');
    await selectChoice(page.getByLabel('台账环境筛选'), opIds.testing);
    await selectChoice(page.getByLabel('运维类型筛选'), 'job');
    await selectChoice(page.getByLabel('运维状态筛选'), 'unverified');
    await expect(listRegion.getByRole('row')).toHaveCount(2);
    await expect(listRegion).toContainText('测试数据同步');
    await expect(listRegion).not.toContainText('系统通用清理');
    await selectChoice(page.getByLabel('运维状态筛选'), 'inactive');
    await expect(page.getByText('这里还没有符合条件的记录', { exact: true })).toBeVisible();
    await selectChoice(page.getByLabel('台账环境筛选'), opIds.production);
    await selectChoice(page.getByLabel('运维类型筛选'), 'backup');
    await selectChoice(page.getByLabel('运维状态筛选'), 'active');
    await listRegion.getByRole('button', { name: /每日数据库备份.*生产/ }).click();
    await detail.getByRole('button', { name: '阅读步骤文档', exact: true }).click();
    await expect(page.getByLabel('文档标题')).toHaveValue('生产备份步骤');
    await page.getByRole('textbox', { name: '工作内容' }).fill('补充备份恢复校验并保留结果。');
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await page
      .getByRole('navigation', { name: '系统资料类型' })
      .getByRole('tab', { name: '文档', exact: true })
      .click();
    await listRegion.getByRole('button', { name: /生产备份步骤.*生产/ }).click();
    await expect(page.getByLabel('文档标题')).toHaveValue('生产备份步骤');
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('补充备份恢复校验');
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await page.getByRole('button', { name: '新增文档', exact: true }).click();
    await expect(page.getByLabel('文档标题')).toHaveValue('');
    await page.getByRole('button', { name: '文档属性', exact: true }).click();
    await expectSelectValue(page.getByLabel('关联系统', { exact: true }), opIds.systemId);
    await page.getByLabel('文档标题').fill('新增生产运维记录');
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await expect(listRegion.getByRole('button', { name: /新增生产运维记录.*生产/ })).toBeVisible();
    await page.screenshot({
      animations: 'disabled',
      path: info.outputPath('documents-narrow.png'),
    });

    // 4. 七类页签的行内复制与详情均使用无文字图标按钮
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '图标布局系统' })).createdId!;
      const environmentId = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
        .createdId!;
      const accessId = (
        await api.mutate({
          type: 'access.save',
          systemId,
          environmentId,
          name: '生产入口',
          addresses: [{ label: '主地址', url: 'https://example.invalid' }],
        })
      ).createdId!;
      await api.mutate({
        type: 'account.save',
        accessId,
        environmentId,
        name: '运维账号',
        username: 'operator',
      });
      await api.mutate({
        type: 'resource.save',
        systemId,
        environmentId,
        kind: 'server',
        name: '生产服务器',
        address: '192.0.2.10',
      });
      await api.mutate({
        type: 'resource.save',
        systemId,
        environmentId,
        kind: 'redis',
        name: '生产缓存',
        address: '192.0.2.20',
      });
      await api.mutate({ type: 'service.save', systemId, name: '生产应用' });
      await api.mutate({
        type: 'operation.save',
        value: {
          systemId,
          environmentId,
          resourceId: null,
          serviceId: null,
          documentId: null,
          kind: 'job',
          status: 'active',
          name: '每日巡检',
          frequency: '每日 09:00',
          notes: '',
        },
      });
      await api.mutate({ type: 'document.create', context: { systemId, environmentId } });
    });
    await openFreshSystemLedger(page, '图标布局系统');
    for (const label of [
      '访问入口',
      '账号',
      '服务器',
      '数据库／中间件',
      '应用部署',
      '运行维护',
      '文档',
    ]) {
      await page
        .getByRole('navigation', { name: '系统资料类型' })
        .getByRole('tab', { name: label, exact: true })
        .click();
      if (label !== '文档') {
        const copy = page
          .getByRole('button', { name: label === '账号' ? /复制整行 / : /复制资料 / })
          .first();
        await expect(copy).toHaveClass(/icon-button/);
        await expect(copy).toHaveText('');
      }
      const open = page.getByRole('button', { name: /查看详情 / }).first();
      await expect(open).toHaveClass(/icon-button/);
      await expect(open).toHaveText('');
      await open.click();
      if (label === '文档') {
        await expect(page.locator('.document-editor')).toBeVisible();
        continue;
      }
      await expect(page.getByRole('complementary', { name: '台账详情' })).toBeVisible();
      await page.getByRole('button', { name: '返回清单', exact: true }).click();
    }
  } finally {
    await restoreDefaultDisplay(page);
  }
});

test('系统动作收纳后支持键盘导航、保存后聚焦与切换器窄屏交互', async ({ page }, info) => {
  try {
    await page.setViewportSize({ width: 1380, height: 850 });
    await page.evaluate(async () => {
      await window.desktop.mutate({ type: 'system.save', name: '动作菜单订单台' });
      await window.desktop.mutate({ type: 'system.save', name: '动作菜单报表台' });
    });
    await openFreshSystemLedger(page, '动作菜单订单台');
    const switcher = page.getByRole('button', { name: '切换系统', exact: true });
    const more = page.getByRole('button', { name: '当前系统更多操作', exact: true });
    await expect(more).toBeVisible({ timeout: 2000 });
    await expect(page.getByRole('button', { name: '新增系统', exact: true })).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: '系统信息', exact: true })).toHaveCount(0);
    await more.focus();
    await page.keyboard.press('ArrowDown');
    const menu = page.getByRole('menu', { name: '当前系统操作', exact: true });
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await expect(menu.getByRole('menuitem', { name: '系统信息', exact: true })).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitem', { name: '导出资料', exact: true })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(more).toBeFocused();
    await more.press('ArrowDown');
    await page.keyboard.press('End');
    await expect(
      menu.getByRole('menuitem', { name: '系统与环境使用指引', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('Home');
    await expect(menu.getByRole('menuitem', { name: '系统信息', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(menu).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^向工作台 Agent 询问系统 / })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(
      page.getByRole('button', { name: '禁止 Agent 读取与索引', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('Tab');
    const favorite = page.getByRole('button', { name: '设为常用系统', exact: true });
    await expect(favorite).toBeFocused();
    await favorite.click();
    await expect(page.getByRole('button', { name: '移出常用系统', exact: true })).toBeVisible();
    await more.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    const system = page.getByRole('dialog', { name: '系统信息', exact: true });
    await expect(system).toBeVisible();
    await page.getByLabel('系统名称', { exact: true }).fill('动作菜单订单台 · 已保存');
    await page.keyboard.press('Escape');
    await expect(system).toHaveCount(0);
    await expect(more).toBeFocused();
    await expect(switcher).toContainText('动作菜单订单台 · 已保存');
    await more.press('ArrowUp');
    await expect(
      menu.getByRole('menuitem', { name: '系统与环境使用指引', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(
      menu.getByRole('menuitem', { name: '导出资料使用指引', exact: true }),
    ).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(menu.getByRole('menuitem', { name: '导出资料', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    const exporter = page.getByRole('dialog', { name: '导出系统资料', exact: true });
    await expect(exporter).toContainText('动作菜单订单台 · 已保存');
    await page.keyboard.press('Escape');
    await expect(exporter).toHaveCount(0);
    await expect(more).toBeFocused();
    await switcher.focus();
    await page.keyboard.press('Enter');
    const picker = page.getByRole('dialog', { name: '切换系统', exact: true });
    await expect(switcher).toHaveAttribute('aria-expanded', 'true');
    await expect(picker.getByLabel('搜索系统')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(switcher).toBeFocused();
    await switcher.click();
    await picker.getByRole('button', { name: '新增系统', exact: true }).click();
    const creation = page.getByRole('dialog', { name: '新增系统', exact: true });
    await expect(picker).toHaveCount(0);
    await expect(creation).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(creation).toHaveCount(0);
    await expect(switcher).toBeFocused();
    await switcher.click();
    await picker.getByRole('button', { name: '新增系统', exact: true }).click();
    await creation.getByLabel('快速新建系统名称').fill('新建动作监控台');
    await creation.getByRole('button', { name: '创建系统', exact: true }).click();
    await expect(switcher).toContainText('新建动作监控台');
    await expect(switcher).toBeFocused();
    await switcher.click();
    await picker.getByLabel('搜索系统').fill('动作菜单报表');
    await picker.getByRole('button', { name: '动作菜单报表台', exact: true }).click();
    await expect(switcher).toContainText('动作菜单报表台');
    await expect(switcher).toBeFocused();
    await more.click();
    await page.screenshot({
      path: info.outputPath('system-menu-light.png'),
      animations: 'disabled',
    });
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 880, height: 620 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await more.click();
    await expect(menu).toBeInViewport();
    await page.screenshot({
      path: info.outputPath('system-menu-dark-narrow.png'),
      animations: 'disabled',
    });
    await page.keyboard.press('Escape');
    await switcher.click();
    await expect(picker.getByRole('button', { name: '新增系统', exact: true })).toBeInViewport();
    await page.screenshot({
      path: info.outputPath('system-picker-dark-narrow.png'),
      animations: 'disabled',
    });
    await page.keyboard.press('Escape');
  } finally {
    await restoreDefaultDisplay(page);
  }
});

// --- Isolated tests requiring app restart, vault master password locking, or IPC/window mocks ---

isolatedTest(
  '系统通用入口同屏录入地址与密码，服务器端口校验、硬件配置与账号重启后持久保留',
  async ({}, testInfo) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-system-ledger-ui-'));
    const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
    delete env.ELECTRON_RUN_AS_NODE;
    let app = await electron.launch({ args: ['.'], env });
    try {
      let page = await app.firstWindow();
      await page.evaluate(() => window.desktop.mutate({ type: 'system.save', name: '订单平台' }));
      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      await page.getByRole('tab', { name: '访问入口', exact: true }).click();
      await page.getByRole('button', { name: '新增访问入口', exact: true }).click();
      await page.getByLabel('入口名称', { exact: true }).fill('Jenkins');
      await page.getByLabel('登录地址', { exact: true }).fill('https://build.example.test');
      await page.getByLabel('首个账号用户名', { exact: true }).fill('operator');
      await page.getByLabel('首个账号密码', { exact: true }).fill('fictional-jenkins-secret');
      await page.getByRole('button', { name: '创建访问入口', exact: true }).click();
      await expect(page.getByRole('dialog', { name: '新增访问入口' })).toHaveCount(0);
      await expect(
        page
          .getByRole('complementary', { name: '台账详情' })
          .getByText('operator', { exact: true }),
      ).toBeVisible();
      await page.getByRole('button', { name: '设为常用访问入口', exact: true }).click();
      await page.getByRole('tab', { name: '服务器', exact: true }).click();
      await page.getByRole('button', { name: '新增服务器', exact: true }).click();
      await page.getByLabel('服务器名称', { exact: true }).fill('应用节点 1');
      await page.getByLabel('服务器 IP', { exact: true }).fill('192.0.2.10');
      await page.getByLabel('服务器端口', { exact: true }).fill('65536');
      await page.getByLabel('首个账号用户名', { exact: true }).fill('root');
      await page.getByLabel('首个账号密码', { exact: true }).fill('fictional-server-secret');
      await expect(page.getByLabel('首个账号密码', { exact: true })).toHaveAttribute(
        'type',
        'password',
      );
      await page.getByLabel('服务器用途', { exact: true }).fill('订单应用与定时任务');
      await page.getByRole('button', { name: '创建服务器', exact: true }).click();
      await expect(page.getByRole('dialog', { name: '新增服务器' }).getByRole('alert')).toContainText(
        '端口应为 1 到 65535',
      );
      await expect(page.getByLabel('首个账号用户名', { exact: true })).toHaveValue('root');
      await expect(page.getByLabel('首个账号密码', { exact: true })).toHaveValue(
        'fictional-server-secret',
      );
      expect((await page.evaluate(() => window.desktop.snapshot())).resources).toHaveLength(0);
      await page.getByLabel('服务器端口', { exact: true }).fill('2222');
      await page.getByText('操作系统与硬件配置（可选）', { exact: true }).click();
      await page.getByLabel('服务器操作系统', { exact: true }).fill('Kylin Linux V10');
      await page.getByLabel('服务器CPU', { exact: true }).fill('Intel Core Processor / 16 核');
      await page.getByLabel('服务器内存', { exact: true }).fill('32G');
      await page.getByLabel('服务器硬盘', { exact: true }).fill('500G');
      await page.getByRole('button', { name: '创建服务器', exact: true }).click();
      await expect(
        page.locator('.workspace-inspector p').filter({ hasText: '订单应用与定时任务' }),
      ).toBeVisible();
      await page.getByText('基本信息与配置', { exact: true }).click();
      await expect(
        page.getByRole('complementary', { name: '台账详情' }).getByText('2222', { exact: true }),
      ).toBeVisible();
      await page
        .getByRole('complementary', { name: '台账详情' })
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      await expect(page.getByLabel('资源端口', { exact: true })).toHaveValue('2222');
      await page.getByRole('button', { name: '完成编辑', exact: true }).click();
      for (const role of ['运维', '只读']) {
        await openLedgerRecord(page, '服务器', '应用节点 1');
        await page
          .getByRole('complementary', { name: '台账详情' })
          .getByRole('button', { name: '新增账号', exact: true })
          .click();
        await page.getByLabel('快速新建账号名称').fill(role);
        await page.getByRole('button', { name: '创建账号', exact: true }).click();
      }
      await page
        .getByRole('complementary', { name: '台账详情' })
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      await page.getByLabel('账号用户名', { exact: true }).fill('reader');
      await page.screenshot({ path: testInfo.outputPath('system-servers.png') });
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await expect(
        page.getByRole('button', { name: '打开常用访问入口 Jenkins', exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: '打开 Jenkins 主地址', exact: true }),
      ).toBeVisible();
      await app.close();
      app = await electron.launch({ args: ['.'], env });
      page = await app.firstWindow();
      const state = await page.evaluate(() => window.desktop.snapshot());
      expect(state.environments).toHaveLength(0);
      expect(state.accessEntries).toHaveLength(1);
      expect(state.resources[0]).toMatchObject({
        environmentId: null,
        address: '192.0.2.10',
        port: '2222',
        fields: {
          用途: '订单应用与定时任务',
          操作系统: 'Kylin Linux V10',
          CPU: 'Intel Core Processor / 16 核',
          内存: '32G',
          硬盘: '500G',
        },
      });
      expect(state.accounts.filter((a) => a.resourceId === state.resources[0].id)).toHaveLength(3);
      const account = state.accounts.find(
        (a) => a.resourceId === state.resources[0].id && a.username === 'root',
      )!;
      expect(account.secretKinds).toEqual(['password']);
      expect(
        await page.evaluate((id) => window.desktop.readSecret(id, 'password'), account.id),
      ).toBe('fictional-server-secret');
      expect(JSON.stringify(state)).not.toContain('fictional-server-secret');
    } finally {
      await app.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

isolatedTest(
  '台账新建首节点与共用文档、退出拦截、多连接解锁与解除引用及提交失败保留输入',
  async ({}, info) => {
    isolatedTest.setTimeout(90_000);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-ledger-details-'));
    const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await electron.launch({ args: ['.'], env });
    const page = await app.firstWindow();
    try {
      // 1. 应用首节点与共用文档同屏保存，窄窗口可滚动，退出拦截未提交的运维资料
      const deploySeed = await page.evaluate(async () => {
        const api = window.desktop,
          systemId = (await api.mutate({ type: 'system.save', name: '应用资料' })).createdId!;
        const environmentId = (
          await api.mutate({ type: 'environment.save', systemId, name: '生产' })
        ).createdId!;
        const documentId = (await api.mutate({ type: 'document.create' })).createdId!;
        const doc = await api.document(documentId);
        await api.mutate({ ...doc, type: 'document.edit', title: '共享手册', markdown: '一份正文' });
        return { systemId, environmentId, documentId };
      });
      await page.setViewportSize({ width: 820, height: 650 });
      await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', contrast: 'more' });
      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      await page.getByRole('tab', { name: '应用部署', exact: true }).click();
      await page.getByRole('button', { name: '新增应用部署', exact: true }).click();
      const deployForm = page.getByRole('dialog', { name: '新增应用部署', exact: true });
      await deployForm.getByLabel('快速新建服务名称').fill('订单应用');
      await deployForm.getByLabel('代码仓库', { exact: true }).fill('https://example.test/orders.git');
      await deployForm.getByLabel('同时记录部署').check();
      await deployForm.getByLabel('节点名称', { exact: true }).fill('生产节点');
      await selectChoice(deployForm.getByLabel('部署环境'), deploySeed.environmentId);
      await deployForm.getByText('部署与排障资料（可选）', { exact: true }).click();
      await deployForm.getByLabel('部署方式', { exact: true }).fill('Docker');
      await deployForm.getByLabel('版本', { exact: true }).fill('2026.10');
      await deployForm.getByLabel('日志位置', { exact: true }).fill('/srv/orders/logs');
      await deployForm.getByLabel('共享手册（通用）', { exact: true }).first().check();
      await deployForm.getByText('操作文档（可选）', { exact: true }).click();
      await deployForm.getByLabel('共享手册（通用）', { exact: true }).nth(1).check();
      expect(
        await deployForm.evaluate((e) => e.scrollWidth - e.clientWidth),
      ).toBeLessThanOrEqual(1);
      await deployForm.getByRole('button', { name: '创建服务', exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath('deployment-dark-narrow.png') });
      await deployForm.getByRole('button', { name: '创建服务', exact: true }).click();
      await expect(deployForm).toHaveCount(0);
      const deployState = await page.evaluate(() => window.desktop.snapshot());
      expect(
        deployState.services.find((s) => s.systemId === deploySeed.systemId)?.documentIds,
      ).toEqual([deploySeed.documentId]);
      expect(
        deployState.deploymentNodes.find((n) => n.name === '生产节点'),
      ).toMatchObject({
        name: '生产节点',
        environmentId: deploySeed.environmentId,
        documentIds: [deploySeed.documentId],
        fields: { 部署方式: 'Docker', 版本: '2026.10', 日志位置: '/srv/orders/logs' },
      });
      await page.getByRole('tab', { name: '运行维护', exact: true }).click();
      await page.getByRole('button', { name: '新增运行维护', exact: true }).click();
      const operation = page.getByRole('dialog', { name: '新增运维记录', exact: true });
      await operation.getByLabel('名称', { exact: true }).fill('尚未提交的备份');
      await selectChoice(operation.getByLabel('运维类型', { exact: true }), 'backup');
      await operation.getByText('作业／备份资料（可选）', { exact: true }).click();
      await operation.getByLabel('保留周期', { exact: true }).fill('30 天');
      await operation.getByLabel('最近恢复验证时间', { exact: true }).fill('2026-10-22');
      await page.keyboard.press('Escape');
      const confirm = page.getByRole('dialog', { name: '放弃未提交的资料？', exact: true });
      await expect(confirm).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(confirm).toHaveCount(0);
      await expect(operation.getByLabel('保留周期', { exact: true })).toHaveValue('30 天');
      const closeMessage = await app.evaluate(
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
      expect(closeMessage).toContain('新增资料尚未提交');
      await expect(confirm).toBeVisible();
      await confirm.getByRole('button', { name: '继续填写', exact: true }).click();
      await operation.getByRole('button', { name: '创建运维记录', exact: true }).click();
      await expect(operation).toHaveCount(0);
      expect(
        (await page.evaluate(() => window.desktop.snapshot())).operations.find(
          (o) => o.systemId === deploySeed.systemId,
        )?.fields,
      ).toMatchObject({ 保留周期: '30 天', 最近恢复验证时间: '2026-10-22' });

      // 2. 数据库新增可录多连接与账号，锁定 flush 保护，常用地址、配置与解除服务器引用可持续编辑
      await page.setViewportSize({ width: 1280, height: 850 });
      await page.emulateMedia({
        colorScheme: 'light',
        reducedMotion: 'no-preference',
        contrast: 'no-preference',
      });
      const dbSeed = await page.evaluate(async () => {
        const api = window.desktop;
        const systemId = (await api.mutate({ type: 'system.save', name: '完整资料' })).createdId!;
        const serverId = (
          await api.mutate({
            type: 'resource.save',
            systemId,
            environmentId: null,
            kind: 'server',
            name: '数据库主机',
            address: '192.0.2.30',
            port: '22',
          })
        ).createdId!;
        await api.initializeVault('fictional-details-ui-master');
        return { systemId, serverId };
      });
      await openFreshSystemLedger(page, '完整资料');
      await page.getByRole('tab', { name: '数据库／中间件', exact: true }).click();
      await page.getByRole('button', { name: '新增数据库／中间件', exact: true }).click();
      const dbForm = page.getByRole('dialog', { name: '新增数据库／中间件', exact: true });
      await dbForm.getByLabel('快速新建资源名称').fill('业务数据库');
      await selectChoice(dbForm.getByLabel('新资源类型'), 'database');
      await dbForm.getByLabel('资源类型', { exact: true }).fill('PostgreSQL');
      await dbForm.getByLabel('资源版本', { exact: true }).fill('16');
      await dbForm.getByRole('button', { name: '添加连接', exact: true }).click();
      await dbForm.getByLabel('连接 1 名称').fill('业务连接');
      await selectChoice(dbForm.getByLabel('连接 1 服务器'), dbSeed.serverId);
      await expect(dbForm.getByLabel('连接 1 地址')).toHaveAttribute('placeholder', '192.0.2.30');
      await dbForm.getByLabel('连接 1 端口').fill('5432');
      await dbForm.getByRole('button', { name: '添加连接', exact: true }).click();
      await dbForm.getByLabel('连接 2 名称').fill('管理连接');
      await dbForm.getByLabel('连接 2 地址').fill('admin.example.test');
      await dbForm.getByLabel('连接 2 端口').fill('9000');
      await dbForm.getByLabel('常用连接', { exact: true }).nth(1).check();
      await dbForm.getByText('配置资料（可选）', { exact: true }).click();
      await dbForm.getByLabel('数据库库名', { exact: true }).fill('orders,reports');
      await dbForm.getByLabel('首个账号用户名').fill('reader');
      await dbForm.getByLabel('首个账号密码').fill('fictional-db-secret');
      await page.evaluate(() => window.desktop.lockVault());
      await dbForm.getByRole('button', { name: '创建资源', exact: true }).click();
      const unlock = page.getByRole('dialog', { name: '解锁秘密', exact: true });
      await expect(unlock).toBeVisible();
      await expect(dbForm.getByLabel('首个账号用户名')).toBeDisabled();
      const flushError = await app.evaluate(
        ({ BrowserWindow, ipcMain }) =>
          new Promise<string | null>((resolve) => {
            const token = 'capture-await-unlock';
            const handler = (_event: unknown, received: string, error: string | null) => {
              if (received !== token) return;
              ipcMain.removeListener('flushed', handler);
              resolve(error);
            };
            ipcMain.on('flushed', handler);
            BrowserWindow.getAllWindows()[0].webContents.send('flush', token);
          }),
      );
      expect(flushError).toContain('正在保存新增资料');
      await expect(
        page.getByRole('dialog', { name: '放弃未提交的资料？', exact: true }),
      ).toHaveCount(0);
      await unlock.getByRole('button', { name: '取消', exact: true }).click();
      await expect(dbForm.getByLabel('首个账号密码')).toHaveValue('fictional-db-secret');
      await dbForm.getByRole('button', { name: '创建资源', exact: true }).click();
      await unlock.getByLabel('主密码', { exact: true }).fill('fictional-details-ui-master');
      await unlock.getByRole('button', { name: '解锁', exact: true }).click();
      await expect(dbForm).toHaveCount(0);
      const detail = page.getByRole('complementary', { name: '台账详情' });
      await expect(detail.getByText('管理连接（常用）', { exact: true })).toBeVisible();
      const saved = await page.evaluate(() => window.desktop.snapshot());
      const resource = saved.resources.find((r) => r.name === '业务数据库')!;
      expect(resource).toMatchObject({
        address: 'admin.example.test',
        port: '9000',
        fields: { 类型: 'PostgreSQL', 版本: '16', 库名: 'orders,reports' },
      });
      expect(resource.connections).toHaveLength(2);
      const account = saved.accounts.find((a) => a.resourceId === resource.id)!;
      expect(
        await page.evaluate((id) => window.desktop.readSecret(id, 'password'), account.id),
      ).toBe('fictional-db-secret');
      await detail.getByRole('button', { name: '编辑', exact: true }).click();
      await selectChoice(page.getByLabel('连接 1 服务器'), '');
      await expect(page.getByLabel('连接 1 地址')).toHaveValue('192.0.2.30');
      await page.getByRole('button', { name: '完成编辑', exact: true }).click();
      await page.screenshot({ path: info.outputPath('database-connections.png') });
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      const afterUnlink = await page.evaluate(() => window.desktop.snapshot());
      expect(afterUnlink.resources.find((r) => r.id === resource.id)?.connections?.[0]).toMatchObject(
        {
          serverId: null,
          address: '192.0.2.30',
        },
      );

      // 3. 新建提交期间禁用编辑，延迟失败后保留原输入并允许继续填写（最后覆盖 mutate IPC）
      const submitSystemId = await page.evaluate(
        async () => (await window.desktop.mutate({ type: 'system.save', name: '提交验证' }))
          .createdId!,
      );
      await openFreshSystemLedger(page, '提交验证');
      await page.getByRole('tab', { name: '应用部署', exact: true }).click();
      await page.getByRole('button', { name: '新增应用部署', exact: true }).click();
      const submitForm = page.getByRole('dialog', { name: '新增应用部署', exact: true });
      await submitForm.getByLabel('快速新建服务名称').fill('未提交应用');
      await submitForm.getByLabel('用途／说明').fill('原说明');
      await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('mutate');
        ipcMain.handle(
          'mutate',
          () =>
            new Promise((_resolve, reject) => {
              (globalThis as any).releaseLedgerSave = () => reject(new Error('模拟保存失败'));
            }),
        );
      });
      await submitForm.getByRole('button', { name: '创建服务', exact: true }).click();
      await expect
        .poll(() => app.evaluate(() => typeof (globalThis as any).releaseLedgerSave))
        .toBe('function');
      await expect(submitForm.getByLabel('用途／说明')).toBeDisabled();
      await expect(submitForm.getByLabel('快速新建服务名称')).toBeDisabled();
      await app.evaluate(() => (globalThis as any).releaseLedgerSave());
      await expect(submitForm.getByRole('alert')).toContainText('模拟保存失败');
      await expect(submitForm.getByLabel('用途／说明')).toBeEnabled();
      await expect(submitForm.getByLabel('用途／说明')).toHaveValue('原说明');
      await submitForm.getByLabel('用途／说明').fill('失败后继续编辑');
      expect(
        (await page.evaluate(() => window.desktop.snapshot())).services.filter(
          (s) => s.systemId === submitSystemId,
        ),
      ).toHaveLength(0);
      await submitForm.getByRole('button', { name: '取消', exact: true }).click();
      await page.getByRole('button', { name: '放弃录入', exact: true }).click();
    } finally {
      await page
        .evaluate(() =>
          document
            .querySelectorAll<HTMLElement>('[data-new-record]')
            .forEach((f) => (f.dataset.dirty = 'false')),
        )
        .catch(() => {});
      await app
        .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()))
        .catch(() => {});
      await app.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

isolatedTest(
  '台账资料单条、多选、附账号、常用账号优先、多地址跨系统复制与保存失败剪贴板保护',
  async ({}, info) => {
    isolatedTest.setTimeout(90_000);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-ledger-copy-'));
    const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: root };
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await electron.launch({ args: ['.'], env });
    try {
      const page = await app.firstWindow();
      // This case exercises list and inspector together; narrow navigation is tested separately.
      await page.setViewportSize({ width: 1380, height: 850 });
      await page.getByRole('menuitem', { name: '台账', exact: true }).waitFor();

      // 1. 单条、多选、附账号与编辑保存失败不覆盖剪贴板
      const ids = await page.evaluate(async () => {
        const a = window.desktop;
        const systemId = (await a.mutate({ type: 'system.save', name: '协作平台' })).createdId!;
        const prod = (await a.mutate({ type: 'environment.save', systemId, name: '生产' }))
          .createdId!;
        const testing = (await a.mutate({ type: 'environment.save', systemId, name: '测试' }))
          .createdId!;
        const server = (
          await a.mutate({
            type: 'resource.save',
            systemId,
            environmentId: null,
            kind: 'server',
            name: '应用节点 01',
            address: '192.0.2.11',
            fields: { CPU: '16 核', 内存: '32 GB', 操作系统: 'Kylin V10', 用途: '订单服务' },
          })
        ).createdId!;
        await a.mutate({
          type: 'resource.save',
          systemId,
          environmentId: null,
          kind: 'server',
          name: '应用节点 02',
          address: '192.0.2.12',
        });
        const service = (
          await a.mutate({
            type: 'service.save',
            systemId,
            name: '订单 API',
            repository: 'git@example.invalid:orders.git',
          })
        ).createdId!;
        for (const [name, environmentId] of [
          ['生产节点', prod],
          ['测试节点', testing],
        ])
          await a.mutate({
            type: 'node.save',
            value: {
              name,
              serviceId: service,
              environmentId,
              serverId: server,
              address: '',
              port: '8080',
              mode: 'fixed',
              count: '',
              notes: '',
            },
          });
        const account = (
          await a.mutate({
            type: 'account.save',
            resourceId: server,
            environmentId: null,
            name: '运维',
            username: 'operator',
          })
        ).createdId!;
        await a.initializeVault('fixture-master');
        await a.saveSecret(account, 'password', 'fixture-copy-password');
        await a.lockVault();
        return { prod, server };
      });
      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      await page.getByRole('tab', { name: '服务器', exact: true }).click();
      await expect(page.getByLabel('选择当前资料结果', { exact: true })).toBeVisible();
      await expect(page.getByText('已选 0 项', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: '复制所选资料', exact: true })).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: '所选资料包含账号…', exact: true }),
      ).toHaveCount(0);
      await app.evaluate(({ clipboard }) => clipboard.writeText('before-default-account-copy'));
      await page.getByRole('button', { name: '复制资料 应用节点 01', exact: true }).click();
      const defaultUnlock = page.getByRole('dialog', { name: '解锁秘密', exact: true });
      await defaultUnlock.getByRole('button', { name: '取消', exact: true }).click();
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(
        'before-default-account-copy',
      );
      await page.getByRole('button', { name: '复制资料 应用节点 01', exact: true }).click();
      await defaultUnlock.getByLabel('主密码', { exact: true }).fill('fixture-master');
      await defaultUnlock.getByRole('button', { name: '解锁', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('CPU：16 核');
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain(
        '用户名：operator',
      );
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toContain(
        '密码：fixture-copy-password',
      );
      await page.evaluate(() => window.desktop.lockVault());
      await page.getByLabel('选择当前资料结果', { exact: true }).check();
      await page.getByRole('button', { name: '复制所选资料', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('应用节点 02');
      await expect(page.getByText('已选 2 项', { exact: true })).toBeVisible();
      await page
        .locator('.workspace-list tbody tr:not(.ant-table-measure-row)')
        .filter({ hasText: '应用节点 01' })
        .locator('td')
        .first()
        .getByRole('button')
        .click();
      await expect(page.getByText('已选 2 项', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: '复制所选资料', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('应用节点 02');
      await page.screenshot({
        path: info.outputPath('batch-copy-summary.png'),
        animations: 'disabled',
      });
      await page.getByRole('button', { name: '取消选择', exact: true }).click();
      await expect(page.getByLabel('选择当前资料结果', { exact: true })).not.toBeChecked();
      await expect(page.getByLabel('选择当前资料结果', { exact: true })).toBeFocused();
      await expect(page.getByRole('button', { name: '复制所选资料', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: '返回清单', exact: true }).click();
      await expect(page.getByText('已选 0 项', { exact: true })).toBeVisible();
      await page.getByLabel('选择当前资料结果', { exact: true }).check();
      await page.getByLabel('搜索台账清单').fill('节点 01');
      await expect(page.getByRole('button', { name: '复制所选资料', exact: true })).toHaveCount(0);
      await page.getByLabel('搜索台账清单').fill('');
      await page.getByRole('button', { name: '包含账号 应用节点 01', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '复制资料 · 包含账号', exact: true });
      await expect(dialog.getByLabel('附带账号 应用节点 01 / 运维')).not.toBeChecked();
      await expect(dialog.getByLabel('包含密码', { exact: true })).not.toBeChecked();
      await dialog.getByLabel('附带账号 应用节点 01 / 运维').check();
      await dialog.getByRole('button', { name: '复制资料', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('用户名：operator');
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).not.toContain(
        'fixture-copy-password',
      );
      await page.getByLabel('选择当前资料结果', { exact: true }).check();
      await page.getByRole('button', { name: '所选资料包含账号…', exact: true }).click();
      await dialog.getByLabel('附带账号 应用节点 01 / 运维').check();
      await dialog.getByLabel('包含密码', { exact: true }).check();
      await page.screenshot({
        path: info.outputPath('copy-with-accounts.png'),
        animations: 'disabled',
      });
      const previous = await app.evaluate(({ clipboard }) => clipboard.readText());
      await dialog.getByRole('button', { name: '复制资料', exact: true }).click();
      const unlock = page.getByRole('dialog', { name: '解锁秘密', exact: true });
      await unlock.getByRole('button', { name: '取消', exact: true }).click();
      await expect(dialog).toBeVisible();
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(previous);
      await dialog.getByRole('button', { name: '复制资料', exact: true }).click();
      await unlock.getByLabel('主密码', { exact: true }).fill('fixture-master');
      await unlock.getByRole('button', { name: '解锁', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('密码：fixture-copy-password');
      await page.evaluate(() => window.desktop.lockVault());
      await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('');
      await page.getByRole('tab', { name: '应用部署', exact: true }).click();
      await selectChoice(page.getByLabel('台账环境筛选'), ids.prod);
      await page.getByRole('button', { name: '复制资料 订单 API', exact: true }).click();
      const serviceUnlock = page.getByRole('dialog', { name: '解锁秘密', exact: true });
      await serviceUnlock.getByLabel('主密码', { exact: true }).fill('fixture-master');
      await serviceUnlock.getByRole('button', { name: '解锁', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('部署节点：生产节点');
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).not.toContain('测试节点');
      await page
        .locator('.workspace-list tbody tr:not(.ant-table-measure-row)')
        .first()
        .locator('td')
        .first()
        .getByRole('button')
        .click();
      await page.getByRole('button', { name: '复制资料 生产节点', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('地址来源：服务器 应用节点 01');
      await page.getByRole('button', { name: '返回清单', exact: true }).click();
      await page.getByRole('tab', { name: '服务器', exact: true }).click();
      await page
        .locator('.workspace-list tbody tr:not(.ant-table-measure-row)')
        .filter({ hasText: '应用节点 01' })
        .locator('td')
        .first()
        .getByRole('button')
        .click();
      const detail = page.getByRole('complementary', { name: '台账详情', exact: true });
      await detail.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('资源名称', { exact: true }).fill('');
      for (const action of ['系统信息', '导出资料'] as const) {
        await openSystemAction(page, action);
        await expect(page.getByRole('dialog')).toHaveCount(0);
        await expect(page.getByLabel('资源名称', { exact: true })).toHaveValue('');
      }
      await page.getByRole('button', { name: '切换系统', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByLabel('资源名称', { exact: true })).toHaveValue('');
      const before = await app.evaluate(({ clipboard }) => clipboard.readText());
      await detail.getByRole('button', { name: '复制资料 应用节点 01', exact: true }).click();
      await expect(page.getByLabel('资源名称', { exact: true })).toHaveValue('');
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(before);
      await detail.getByRole('button', { name: '复制资源地址', exact: true }).click();
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(before);
      await page.getByLabel('资源名称', { exact: true }).fill('更新后的节点');
      await detail.getByRole('button', { name: /复制资料 (应用节点 01|更新后的节点)/ }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('服务器：更新后的节点');
      await page.getByLabel('资源地址', { exact: true }).fill('192.0.2.31');
      const editedRow = page
        .getByRole('list', { name: '台账摘要清单' })
        .getByRole('listitem')
        .filter({ hasText: '更新后的节点' });
      await editedRow.locator('.ledger-copy-field').first().hover();
      await editedRow.getByRole('button', { name: '复制地址', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('192.0.2.31');
      await detail.getByRole('button', { name: '完成编辑', exact: true }).click();
      await detail.getByText('基本信息与配置', { exact: true }).click();
      await page.evaluate(async (id) => {
        const record = (await window.desktop.snapshot()).resources.find((r) => r.id === id)!;
        await window.desktop.mutate({
          ...record,
          type: 'resource.save',
          fields: { ...record.fields, CPU: '32 核' },
        });
      }, ids.server);
      await detail.getByText('16 核', { exact: true }).hover();
      await detail.getByRole('button', { name: '复制CPU', exact: true }).click();
      await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('32 核');
      await page.screenshot({
        path: info.outputPath('ledger-copy-details.png'),
        animations: 'disabled',
      });

      // 2. 访问入口快捷复制优先附带常用账号的密码
      await page.evaluate(async () => {
        const api = window.desktop;
        const systemId = (await api.mutate({ type: 'system.save', name: '费控系统' })).createdId!;
        const environmentId = (
          await api.mutate({ type: 'environment.save', systemId, name: '生产' })
        ).createdId!;
        const accessId = (
          await api.mutate({
            type: 'access.save',
            systemId,
            environmentId,
            name: '生产入口',
            addresses: [{ label: '主地址', url: 'https://example.invalid' }],
          })
        ).createdId!;
        const first = (
          await api.mutate({
            type: 'account.save',
            accessId,
            environmentId,
            name: '第一账号',
            username: 'first',
          })
        ).createdId!;
        const preferred = (
          await api.mutate({
            type: 'account.save',
            accessId,
            environmentId,
            name: '常用账号',
            username: 'preferred',
          })
        ).createdId!;
        await api.mutate({ type: 'access.save', id: accessId, preferredAccountId: preferred });
        await api.saveSecret(first, 'password', 'first-password');
        await api.saveSecret(preferred, 'password', 'preferred-password');
        await api.lockVault();
      });
      await openFreshSystemLedger(page, '费控系统');
      await page.getByRole('tab', { name: '访问入口', exact: true }).click();
      await page.getByRole('button', { name: '复制资料 生产入口', exact: true }).click();
      const preferredUnlock = page.getByRole('dialog', { name: '解锁秘密', exact: true });
      await preferredUnlock.getByLabel('主密码', { exact: true }).fill('fixture-master');
      await preferredUnlock.getByRole('button', { name: '解锁', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toContain('密码：preferred-password');
      const preferredCopied = await app.evaluate(({ clipboard }) => clipboard.readText());
      expect(preferredCopied).toContain('用户名：preferred');
      expect(preferredCopied).not.toContain('first-password');

      // 3. 多地址与常用账号可从首页及搜索使用，跨系统复制取消解锁不创建副本，删除地址保留账号
      const multiIds = await page.evaluate(async () => {
        const api = window.desktop;
        const source = (await api.mutate({ type: 'system.save', name: '多地址源平台' })).createdId!;
        const target = (await api.mutate({ type: 'system.save', name: '多地址目标平台' }))
          .createdId!;
        const entry = (
          await api.captureLedger({
            kind: 'access',
            systemId: source,
            environmentId: null,
            name: 'Jenkins',
            address: 'https://inner.example.test',
            username: 'admin',
            password: 'fictional-admin-secret',
          })
        ).createdId!;
        const reader = (
          await api.mutate({
            type: 'account.save',
            environmentId: null,
            accessId: entry,
            name: '只读',
            username: 'reader',
          })
        ).createdId!;
        const production = (
          await api.mutate({ type: 'environment.save', systemId: source, name: '生产' })
        ).createdId!;
        await api.captureLedger({
          kind: 'access',
          systemId: source,
          environmentId: production,
          name: '生产 GitLab',
          address: 'https://git-prod.example.test',
        });
        return { source, target, entry, reader, production };
      });
      await app.evaluate(({ shell }) => {
        (globalThis as any).openedLinks = [];
        shell.openExternal = async (url: string) => {
          (globalThis as any).openedLinks.push(url);
        };
      });
      await openFreshSystemLedger(page, '多地址源平台');
      await page.getByRole('tab', { name: '访问入口', exact: true }).click();
      await selectChoice(page.getByLabel('台账环境筛选', { exact: true }), multiIds.production);
      await expect(
        page
          .locator('.workspace-list tbody tr:not(.ant-table-measure-row)')
          .filter({ hasText: 'Jenkins' })
          .locator('td')
          .first()
          .getByRole('button'),
      ).toBeVisible();
      await expect(
        page
          .locator('.workspace-list tbody tr:not(.ant-table-measure-row)')
          .filter({ hasText: '生产 GitLab' })
          .locator('td')
          .first()
          .getByRole('button'),
      ).toBeVisible();
      await selectChoice(page.getByLabel('台账环境筛选', { exact: true }), 'common');
      await expect(
        page
          .locator('.workspace-list tbody tr:not(.ant-table-measure-row)')
          .filter({ hasText: '生产 GitLab' })
          .locator('td')
          .first()
          .getByRole('button'),
      ).toHaveCount(0);
      await openLedgerRecord(page, '访问入口', 'Jenkins', true);
      await page.getByRole('button', { name: '添加地址', exact: true }).click();
      await page.getByLabel('地址名称 2', { exact: true }).fill('外网');
      await page.getByLabel('登录地址 2', { exact: true }).fill('https://outer.example.test');
      await page.getByRole('button', { name: '设为常用地址 外网', exact: true }).click();
      await selectChoice(page.getByLabel('入口常用账号', { exact: true }), multiIds.reader);
      await page.getByRole('button', { name: '设为常用访问入口', exact: true }).click();
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      await page.getByRole('button', { name: '打开 Jenkins 外网', exact: true }).click();
      await expect
        .poll(() => app.evaluate(() => (globalThis as any).openedLinks))
        .toEqual(['https://outer.example.test/']);
      await expectSelectValue(
        page.getByLabel('Jenkins 快捷账号', { exact: true }),
        multiIds.reader,
      );
      await page.getByRole('button', { name: '复制用户名 Jenkins 只读', exact: true }).click();
      await expect
        .poll(() => app.evaluate(async ({ clipboard }) => await clipboard.readText()))
        .toBe('reader');
      await page.screenshot({ path: info.outputPath('access-home.png') });
      await page.getByRole('button', { name: '全局搜索', exact: true }).click();
      await page.getByLabel('搜索工作台内容').fill('Jenkins');
      await page.getByRole('button', { name: '打开网站 Jenkins', exact: true }).click();
      await expect.poll(() => app.evaluate(() => (globalThis as any).openedLinks)).toHaveLength(2);
      await page.getByRole('button', { name: '打开访问入口 Jenkins', exact: true }).click();
      await expect(page.getByRole('tab', { name: '访问入口', exact: true })).toHaveAttribute(
        'aria-selected',
        'true',
      );
      await page
        .getByRole('complementary', { name: '台账详情' })
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      await page.evaluate(() => window.desktop.lockVault());
      await page.getByRole('button', { name: '复制访问入口', exact: true }).click();
      await selectChoice(page.getByLabel('入口副本系统', { exact: true }), multiIds.target);
      await page.getByLabel('同时复制入口秘密', { exact: true }).check();
      await page.getByRole('button', { name: '创建副本', exact: true }).click();
      await page
        .getByRole('dialog', { name: '解锁秘密', exact: true })
        .getByRole('button', { name: '取消', exact: true })
        .click();
      const afterCancel = await page.evaluate(() => window.desktop.snapshot());
      expect(afterCancel.accessEntries.filter((e) => e.systemId === multiIds.target)).toHaveLength(
        0,
      );
      expect(afterCancel.accessEntries.filter((e) => e.systemId === multiIds.source)).toHaveLength(
        2,
      );
      await page.getByRole('button', { name: '创建副本', exact: true }).click();
      await page.getByLabel('主密码', { exact: true }).fill('fixture-master');
      await page.getByRole('button', { name: '解锁', exact: true }).click();
      await expect(page.getByRole('dialog', { name: '复制访问入口', exact: true })).toHaveCount(0);
      await page
        .getByRole('complementary', { name: '台账详情' })
        .getByRole('button', { name: '编辑', exact: true })
        .click();
      await expect(page.getByLabel('入口名称', { exact: true })).toHaveValue('Jenkins 副本');
      await page.getByRole('button', { name: '删除地址 外网', exact: true }).click();
      await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
      const afterMultiCopy = await page.evaluate(() => window.desktop.snapshot());
      const copy = afterMultiCopy.accessEntries.find((e) => e.systemId === multiIds.target)!;
      expect(copy.addresses).toHaveLength(1);
      expect(afterMultiCopy.accounts.filter((a) => a.accessId === copy.id)).toHaveLength(2);
      expect(
        afterMultiCopy.accessEntries.find((e) => e.id === multiIds.entry)?.addresses,
      ).toHaveLength(2);
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);

isolatedTest(
  '账号密码列显隐、当前范围批量展示、整行复制、锁屏清理与过期读取丢弃',
  async ({}, info) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-account-list-'));
    const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: root };
    delete env.ELECTRON_RUN_AS_NODE;
    const app = await electron.launch({ args: ['.'], env });
    try {
      const page = await app.firstWindow();
      // This case exercises list and inspector together; CI desktops can clamp native windows.
      await page.setViewportSize({ width: 1380, height: 850 });
      await page.getByRole('menuitem', { name: '台账', exact: true }).waitFor();
      const ids = await page.evaluate(async () => {
        const api = window.desktop;
        const systemId = (
          await api.mutate({
            type: 'system.save',
            name: '协作平台',
            url: 'https://app.example.invalid',
          })
        ).createdId!;
        const prod = (await api.mutate({ type: 'environment.save', systemId, name: '生产' }))
          .createdId!;
        const testing = (await api.mutate({ type: 'environment.save', systemId, name: '测试' }))
          .createdId!;
        const entry = (
          await api.mutate({
            type: 'access.save',
            systemId,
            environmentId: prod,
            name: 'Jenkins',
            addresses: [
              { label: '内网', url: 'https://internal.example.invalid' },
              { label: '常用', url: 'https://ci.example.invalid' },
            ],
          })
        ).createdId!;
        const access = (await api.snapshot()).accessEntries[0];
        await api.mutate({
          type: 'access.save',
          id: entry,
          preferredAddressId: access.addresses[1].id,
        });
        const admin = (
          await api.mutate({
            type: 'account.save',
            accessId: entry,
            environmentId: prod,
            name: '运维',
            username: 'operator',
          })
        ).createdId!;
        const reader = (
          await api.mutate({
            type: 'account.save',
            environmentId: testing,
            name: '只读',
            username: 'reader',
          })
        ).createdId!;
        const token = (
          await api.mutate({
            type: 'account.save',
            environmentId: prod,
            name: '自动化',
            username: 'bot',
          })
        ).createdId!;
        await api.initializeVault('fixture-master');
        await api.saveSecret(admin, 'password', 'fixture-admin-password');
        await api.saveSecret(reader, 'password', 'fixture-reader-password');
        await api.saveSecret(token, 'token', 'fixture-token-not-password');
        await api.saveSecret(token, 'privateKey', 'fixture-private-key');
        await api.lockVault();
        return { admin, reader, prod, testing };
      });
      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      await page.getByRole('tab', { name: '账号', exact: true }).click();
      const table = page.locator('.account-table');
      await expect(table.getByRole('columnheader', { name: '密码', exact: true })).toBeVisible();
      await expect(table.getByLabel('隐藏的密码 运维', { exact: true })).toHaveText('***');
      await expect(table).not.toContainText('fixture-admin-password');
      await expect(table).toContainText('未保存密码');
      await app.evaluate(({ clipboard }) => clipboard.writeText('clipboard-before-cancel'));
      await table.getByRole('button', { name: '复制整行 Jenkins / 运维', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(
        'clipboard-before-cancel',
      );
      await expect(table).not.toContainText('fixture-admin-password');
      await page.getByRole('button', { name: '显示当前列表密码', exact: true }).click();
      await page.getByLabel('主密码', { exact: true }).fill('fixture-master');
      await page.getByRole('button', { name: '解锁', exact: true }).click();
      await expect(table.getByLabel('已显示的密码 运维', { exact: true })).toHaveText(
        'fixture-admin-password',
      );
      await expect(table.getByLabel('已显示的密码 只读', { exact: true })).toHaveText(
        'fixture-reader-password',
      );
      await page.screenshot({
        path: info.outputPath('account-list-visible.png'),
        animations: 'disabled',
      });
      await page.getByRole('button', { name: '隐藏当前列表密码', exact: true }).click();
      await expect(table).not.toContainText('fixture-admin-password');
      await table.getByRole('button', { name: '显示密码 运维', exact: true }).click();
      await expect(table.getByLabel('已显示的密码 运维', { exact: true })).toHaveText(
        'fixture-admin-password',
      );
      await expect(table.getByLabel('隐藏的密码 只读', { exact: true })).toHaveText('***');
      await selectChoice(page.getByLabel('台账环境筛选'), ids.prod);
      await expect(table).not.toContainText('fixture-admin-password');
      await page.getByRole('button', { name: '显示当前列表密码', exact: true }).click();
      await expect(table).toContainText('fixture-admin-password');
      await expect(table).not.toContainText('fixture-reader-password');
      await page.getByLabel('搜索台账清单').fill('运维');
      await expect(table).not.toContainText('fixture-admin-password');
      const row = table.getByRole('row').filter({ hasText: 'operator' });
      await row.locator('td').first().getByRole('button').click();
      await expect(table).toHaveCount(0);
      const summary = page.getByRole('list', { name: '台账摘要清单' });
      await expect(summary).toContainText('Jenkins');
      const summaryPassword = summary.getByRole('button', {
        name: '复制密码 运维 operator',
        exact: true,
      });
      await expect(summaryPassword).toBeVisible();
      await page.evaluate(() => window.desktop.lockVault());
      await app.evaluate(({ clipboard }) => clipboard.writeText('summary-before-cancel'));
      await summaryPassword.click();
      await page
        .getByRole('dialog', { name: '解锁秘密', exact: true })
        .getByRole('button', { name: '取消', exact: true })
        .click();
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(
        'summary-before-cancel',
      );
      await summaryPassword.click();
      await page.getByLabel('主密码', { exact: true }).fill('fixture-master');
      await page.getByRole('button', { name: '解锁', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('fixture-admin-password');
      const detail = page.getByRole('complementary', { name: '台账详情' });
      await detail.getByRole('button', { name: '编辑', exact: true }).click();
      await page.getByLabel('账号用途', { exact: true }).fill('');
      await app.evaluate(({ clipboard }) => clipboard.writeText('summary-before-invalid-save'));
      await summaryPassword.click();
      await expect(page.getByLabel('账号用途', { exact: true })).toHaveValue('');
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe(
        'summary-before-invalid-save',
      );
      await detail.getByRole('button', { name: '返回清单', exact: true }).click();
      await expect(page.getByLabel('账号用途', { exact: true })).toHaveValue('');
      await page.getByLabel('账号用途', { exact: true }).fill('运维');
      await page.getByLabel('账号用户名', { exact: true }).fill('operator-updated');
      await summary.getByRole('button', { name: '复制用户名 运维 operator', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('operator-updated');
      await page.getByLabel('账号用户名', { exact: true }).fill('operator');
      await detail.getByRole('button', { name: '完成编辑', exact: true }).click();
      await page.screenshot({ path: info.outputPath('account-summary.png') });
      await page.getByRole('button', { name: '返回清单', exact: true }).click();
      await row.locator('.account-copy-field').first().hover();
      await row.getByRole('button', { name: '复制用户名 运维 operator', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('operator');
      await row.locator('.account-password-field').hover();
      await row.getByRole('button', { name: '复制密码 运维 operator', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('fixture-admin-password');
      await row.getByRole('button', { name: '复制整行 Jenkins / 运维', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('Jenkins / 运维\nhttps://ci.example.invalid\noperator\nfixture-admin-password');
      await page.getByRole('button', { name: '显示当前列表密码', exact: true }).click();
      await expect(table).toContainText('fixture-admin-password');
      await app.evaluate(({ powerMonitor }) => {
        powerMonitor.emit('lock-screen');
      });
      await expect(table).not.toContainText('fixture-admin-password');
      await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('');
      await page.getByLabel('搜索台账清单').fill('自动化');
      await table.getByRole('button', { name: '复制整行 协作平台 / 自动化', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('协作平台 / 自动化\nhttps://app.example.invalid\nbot\n');
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(
        table.getByRole('button', { name: '复制Token 自动化 bot', exact: true }),
      ).toBeVisible();
      await expect(table).not.toContainText('fixture-token-not-password');
      await table.getByRole('button', { name: /自动化.*生产/ }).click();
      await summary.getByRole('button', { name: '复制Token 自动化 bot', exact: true }).click();
      await page.getByLabel('主密码', { exact: true }).fill('fixture-master');
      await page.getByRole('button', { name: '解锁', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('fixture-token-not-password');
      await summary.getByRole('button', { name: '复制私钥 自动化 bot', exact: true }).click();
      await expect
        .poll(() => app.evaluate(({ clipboard }) => clipboard.readText()))
        .toBe('fixture-private-key');
      await expect(summary).not.toContainText('fixture-private-key');
      await page.evaluate(() => window.desktop.lockVault());
      await expect.poll(() => app.evaluate(({ clipboard }) => clipboard.readText())).toBe('');
      await detail.getByRole('button', { name: '返回清单', exact: true }).click();
      await page.getByLabel('搜索台账清单').fill('');
      await selectChoice(page.getByLabel('台账环境筛选'), 'all');
      await page.screenshot({
        path: info.outputPath('account-list-masked.png'),
        animations: 'disabled',
      });
      expect(await page.evaluate(() => Object.values(localStorage).join(''))).not.toContain(
        'fixture-admin-password',
      );
      // Hold a renderer read after the main-process boundary to exercise stale responses.
      await page.evaluate(() => window.desktop.unlockVault('fixture-master'));
      await app.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler('secret-read');
        ipcMain.handle(
          'secret-read',
          () =>
            new Promise<string>((resolve) => {
              (globalThis as any).accountListReleaseRead = () => resolve('fixture-late-password');
            }),
        );
      });
      for (const action of ['filter', 'lock'] as const) {
        await app.evaluate(() => {
          (globalThis as any).accountListReleaseRead = null;
        });
        await page.getByRole('button', { name: '显示当前列表密码', exact: true }).click();
        await expect
          .poll(() => app.evaluate(() => typeof (globalThis as any).accountListReleaseRead))
          .toBe('function');
        if (action === 'filter') await page.getByLabel('搜索台账清单').fill('运维');
        else await page.evaluate(() => window.desktop.lockVault());
        await app.evaluate(() => (globalThis as any).accountListReleaseRead());
        await expect(table).not.toContainText('fixture-late-password');
        await expect(
          page.getByRole('button', { name: '显示当前列表密码', exact: true }),
        ).toBeVisible();
      }
      await page.setViewportSize({ width: 960, height: 680 });
      await page.screenshot({
        path: info.outputPath('account-list-narrow.png'),
        animations: 'disabled',
      });
    } finally {
      await app.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
