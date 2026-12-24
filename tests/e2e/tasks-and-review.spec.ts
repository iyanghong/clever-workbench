import { fillDate, selectChoice } from './antd-controls';
import { openLedgerRecord, openSystemLedger } from './ledger-actions';
import { sharedDesktopTests } from './shared-desktop';
import { expect, type Page } from '@playwright/test';

const sharedTest = sharedDesktopTests('tasks-and-review');

function localDateDaysAhead(days: number) {
  const target = new Date();
  target.setDate(target.getDate() + days);
  return `${target.getFullYear()}-${String(target.getMonth() + 1).padStart(2, '0')}-${String(target.getDate()).padStart(2, '0')}`;
}

async function resetTaskViewState(page: Page) {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1380, height: 880 });
  await page.evaluate(async () => {
    const saved = (window as unknown as { __cwbOrigDateNow?: typeof Date.now }).__cwbOrigDateNow;
    if (saved) {
      Date.now = saved;
      delete (window as unknown as { __cwbOrigDateNow?: typeof Date.now }).__cwbOrigDateNow;
    }
    await window.desktop.mutate({
      type: 'settings',
      theme: 'system',
      reduceMotion: false,
    });
  });
}

sharedTest.beforeEach(async ({ page }) => {
  await resetTaskViewState(page);
});

sharedTest(
  '任务计划日期、按月与到期归类、逾期临期置顶与自定义临期生效和清除',
  async ({ page }) => {
    const plannedDate = localDateDaysAhead(14);
    const customDueDate = localDateDaysAhead(6);
    try {
      const fixture = await page.evaluate(
        async ({ customDueDate }) => {
          const api = window.desktop;
          const empty = { type: 'doc', content: [{ type: 'paragraph' }] };
          const now = Math.floor(Date.now() / 60000) * 60000;

          const planSystemId = (await api.mutate({ type: 'system.save', name: '计划日期系统' }))
            .createdId!;
          const planTaskId = (
            await api.mutate({
              type: 'task.create',
              draft: {
                title: '计划上线',
                systemId: planSystemId,
                projectId: null,
                content: empty,
                markdown: '',
              },
            })
          ).createdId!;

          const urgencySystemId = (await api.mutate({ type: 'system.save', name: '紧迫排序系统' }))
            .createdId!;
          for (const [title, offset] of [
            ['普通任务', null],
            ['临期任务', 12 * 3600000],
            ['逾期任务', -3600000],
          ] as const) {
            await api.mutate({
              type: 'task.create',
              draft: {
                title,
                systemId: urgencySystemId,
                projectId: null,
                content: empty,
                markdown: '',
                dueAt: offset !== null ? { kind: 'time', value: now + offset } : null,
              },
            });
          }

          const customSystemId = (await api.mutate({ type: 'system.save', name: '自定义临期系统' }))
            .createdId!;
          await api.mutate({
            type: 'task.create',
            draft: {
              title: '提前关注',
              systemId: customSystemId,
              projectId: null,
              content: empty,
              markdown: '',
              dueAt: { kind: 'date', value: customDueDate },
              urgentAt: { kind: 'time', value: now + 3600000 },
            },
          });

          return { planSystemId, planTaskId, urgencySystemId, customSystemId, shiftedNow: now + 3600000 };
        },
        { customDueDate },
      );

      await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();

      // 1. Creation-month grouping, optional due date, editing title & body without losing due date.
      await selectChoice(page.getByLabel('系统范围', { exact: true }), fixture.planSystemId);
      await expect(page.locator('[data-task-group]')).toHaveCount(1);
      await page.locator('.task-open').filter({ hasText: '计划上线' }).click();
      await page.locator('.task-properties .ant-collapse-header').click();
      await expect(page.getByLabel('预计完成日期', { exact: true })).toBeVisible({ timeout: 3000 });
      await page.getByLabel('预计完成日期', { exact: true }).fill(plannedDate);
      await expect
        .poll(() => page.evaluate(async (id) => (await window.desktop.task(id)).dueAt, fixture.planTaskId))
        .toEqual({ kind: 'date', value: plannedDate });
      await page.getByLabel('任务标题', { exact: true }).fill('计划上线并验证');
      await page.getByRole('textbox', { name: '工作内容' }).fill('核对上线验证与回滚步骤。');
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await expect
        .poll(() => page.evaluate(async (id) => await window.desktop.task(id), fixture.planTaskId))
        .toMatchObject({
          title: '计划上线并验证',
          dueAt: { kind: 'date', value: plannedDate },
        });
      expect(
        (await page.evaluate(async (id) => (await window.desktop.task(id)).markdown, fixture.planTaskId)),
      ).toContain('核对上线验证');

      // 2. Overdue & near-term cross-group pinning, compact row height, due-date grouping, complete/reopen without duplicates.
      await selectChoice(page.getByLabel('系统范围', { exact: true }), fixture.urgencySystemId);
      await expect(page.locator('[data-task-group="pending-overdue"]')).toBeVisible({
        timeout: 3000,
      });
      await expect(page.locator('.task-title')).toHaveText(['逾期任务', '临期任务', '普通任务']);
      await page.getByRole('radio', { name: '紧凑', exact: true }).locator('..').click();
      await page.locator('.task-open').first().click();
      await expect(page.locator('.task-row[data-urgency="near"] .task-timing')).toBeVisible();
      await expect
        .poll(() =>
          page
            .locator('.task-row[data-urgency="near"] .task-open')
            .evaluate((element) => element.getBoundingClientRect().height),
        )
        .toBeLessThanOrEqual(44);
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await selectChoice(page.getByLabel('时间归类', { exact: true }), 'due');
      await expect(page.locator('.task-title')).toHaveText(['逾期任务', '临期任务', '普通任务']);
      await expect(page.locator('[data-task-group="pending-unplanned"]')).toBeVisible();
      await page.getByRole('button', { name: '完成 逾期任务', exact: true }).click();
      await expect(page.locator('.task-title')).toHaveText(['临期任务', '普通任务']);
      await page
        .getByRole('radio', { name: /^已完成/ })
        .locator('..')
        .click();
      await expect(page.locator('.task-row[data-urgency="overdue"]')).toHaveCount(0);
      await page.getByRole('button', { name: '重新打开 逾期任务', exact: true }).click();
      await page
        .getByRole('radio', { name: /^未完成/ })
        .locator('..')
        .click();
      await expect(page.locator('.task-title')).toHaveText(['逾期任务', '临期任务', '普通任务']);

      // 3. Custom urgentAt threshold triggers at scheduled time and reverts to default rule when cleared.
      await selectChoice(page.getByLabel('系统范围', { exact: true }), fixture.customSystemId);
      await selectChoice(page.getByLabel('时间归类', { exact: true }), 'created');
      await expect(page.locator('.task-row')).toHaveAttribute('data-urgency', 'normal');
      await page.evaluate((shiftedNow) => {
        const win = window as unknown as { __cwbOrigDateNow?: typeof Date.now };
        win.__cwbOrigDateNow = Date.now;
        Date.now = () => shiftedNow;
        window.dispatchEvent(new Event('focus'));
      }, fixture.shiftedNow);
      await expect(page.locator('.task-row')).toHaveAttribute('data-urgency', 'near');
      await page.locator('.task-open').click();
      await page.locator('.task-properties .ant-collapse-header').click();
      await page.getByRole('button', { name: '清除临期开始时间', exact: true }).click();
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await expect(page.locator('.task-row')).toHaveAttribute('data-urgency', 'normal');
    } finally {
      await resetTaskViewState(page);
    }
  },
);

sharedTest('任务标题在紧凑与正常列表中保持完整行高', async ({ page }, info) => {
  try {
    const systemId = await page.evaluate(async () => {
      const id = (await window.desktop.mutate({ type: 'system.save', name: '任务行高验证系统' }))
        .createdId!;
      for (const title of ['费用核对与接口联调', '【配置检查】'.repeat(12) + '发布及回滚计划'])
        await window.desktop.mutate({
          type: 'task.create',
          draft: {
            title,
            systemId: id,
            projectId: null,
            markdown: '',
            content: { type: 'doc', content: [{ type: 'paragraph' }] },
          },
        });
      await window.desktop.mutate({ type: 'settings', reduceMotion: true });
      return id;
    });
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    await selectChoice(page.getByLabel('系统范围', { exact: true }), systemId);
    await expect(page.locator('.task-title')).toHaveCount(2);

    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((next) => window.desktop.mutate({ type: 'settings', theme: next }), theme);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      for (const width of [1380, 820]) {
        await page.setViewportSize({ width, height: 838 });
        for (const layout of ['compact', 'normal'] as const) {
          await page
            .getByRole('radio', { name: layout === 'compact' ? '紧凑' : '正常', exact: true })
            .locator('..')
            .click();
          if (theme === 'dark' && width === 820 && layout === 'compact') {
            await page.screenshot({ path: info.outputPath(`${theme}-${width}-${layout}.png`) });
          }
          await expect
            .poll(
              () =>
                page.locator('.task-title').evaluateAll((titles) =>
                  titles.flatMap((title) => {
                    const box = title.getBoundingClientRect();
                    const range = document.createRange();
                    range.selectNodeContents(title);
                    const text = range.getBoundingClientRect();
                    return text.height > box.height + 1 ||
                      text.top < box.top - 1 ||
                      text.bottom > box.bottom + 1
                      ? [
                          {
                            text: title.textContent,
                            titleHeight: box.height,
                            textHeight: text.height,
                          },
                        ]
                      : [];
                  }),
                ),
              {
                message: `${theme} / ${width}px / ${layout}：标题文字不能被纵向裁切`,
                timeout: 2000,
              },
            )
            .toEqual([]);
          await expect
            .poll(() =>
              page
                .locator('.task-row')
                .first()
                .evaluate((row) => row.getBoundingClientRect().height),
            )
            .toBe(layout === 'compact' ? 44 : 68);
        }
      }
    }
  } finally {
    await resetTaskViewState(page);
  }
});

sharedTest(
  '共用标签组合筛选不绕过优先区，首页与台账入口同步紧迫排序及完成重开',
  async ({ page }) => {
    // 1. Shared tags creation, combined any/all filter (priority zone must respect tag filter), and tag deletion.
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    await expect(page.getByRole('button', { name: '管理标签', exact: true })).toBeVisible({
      timeout: 3000,
    });
    await page.getByRole('button', { name: '管理标签', exact: true }).click();
    const manager = page.getByRole('dialog', { name: '任务标签', exact: true });
    for (const [name, color] of [
      ['排障', 'red'],
      ['本周', 'blue'],
    ]) {
      await manager.getByLabel('标签名称', { exact: true }).fill(name);
      await selectChoice(manager.getByLabel('标签颜色', { exact: true }), color);
      await manager.getByRole('button', { name: '创建标签', exact: true }).click();
      await expect(
        manager.getByRole('button', { name: `编辑标签 ${name}`, exact: true }),
      ).toBeVisible();
    }
    await manager.getByRole('button', { name: '关闭任务标签', exact: true }).click();
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();

    const tagFixture = await page.evaluate(async () => {
      const api = window.desktop;
      const tagSystemId = (await api.mutate({ type: 'system.save', name: '标签筛选系统' }))
        .createdId!;
      const tags = (await api.snapshot()).taskTags!;
      const red = tags.find((tag) => tag.name === '排障')!.id;
      const blue = tags.find((tag) => tag.name === '本周')!.id;
      let combined = '';
      for (const [title, tagIds] of [
        ['紧急排障', [red]],
        ['两类任务', [red, blue]],
        ['普通本周', [blue]],
      ] as const) {
        const result = await api.mutate({
          type: 'task.create',
          draft: {
            title,
            systemId: tagSystemId,
            projectId: null,
            content: { type: 'doc', content: [{ type: 'paragraph' }] },
            markdown: '',
            tagIds: [...tagIds],
            dueAt:
              title === '紧急排障'
                ? { kind: 'time', value: Math.floor(Date.now() / 60000) * 60000 + 3600000 }
                : null,
          },
        });
        if (title === '两类任务') combined = result.createdId!;
      }
      return { tagSystemId, combined };
    });

    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    await selectChoice(page.getByLabel('系统范围', { exact: true }), tagFixture.tagSystemId);
    await page.getByText('标签筛选', { exact: true }).click();
    await page.getByLabel('筛选标签 排障', { exact: true }).check();
    await page.getByLabel('筛选标签 本周', { exact: true }).check();
    await expect(page.locator('.task-title')).toHaveCount(3);
    await selectChoice(page.getByLabel('标签匹配方式'), 'all');
    await expect(page.locator('.task-title')).toHaveText(['两类任务']);
    await page.locator('.task-open').click();
    await page.locator('.task-properties .ant-collapse-header').click();
    await page.getByLabel('标签 本周', { exact: true }).uncheck();
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();
    await expect(page.locator('.task-title')).toHaveCount(0);
    await expect
      .poll(() =>
        page.evaluate(
          async (id) => (await window.desktop.task(id)).tagIds?.length,
          tagFixture.combined,
        ),
      )
      .toBe(1);
    await page.getByRole('button', { name: '管理标签', exact: true }).click();
    await manager.getByRole('button', { name: '删除标签 本周', exact: true }).click();
    await manager.getByRole('button', { name: '确认删除标签', exact: true }).click();
    await expect(manager.getByRole('button', { name: '编辑标签 本周', exact: true })).toHaveCount(
      0,
    );
    await manager.getByRole('button', { name: '关闭任务标签', exact: true }).click();
    await expect(page.locator('.task-title')).toHaveCount(2);
    expect(
      await page.evaluate(
        async (sid) =>
          (await window.desktop.snapshot()).tasks.filter((t) => t.systemId === sid).length,
        tagFixture.tagSystemId,
      ),
    ).toBe(3);

    // 2. Home & ledger related-work urgency ordering, tag display, and sync across completion & reopen.
    const syncFixture = await page.evaluate(async () => {
      const api = window.desktop;
      const existing = await api.snapshot();
      for (const task of existing.tasks) {
        if (!task.deletedAt && !task.completedAt)
          await api.mutate({ type: 'task.complete', id: task.id, complete: true });
      }
      const systemId = (await api.mutate({ type: 'system.save', name: '计划系统' })).createdId!;
      const other = (await api.mutate({ type: 'system.save', name: '其他系统' })).createdId!;
      const tagId = (
        await api.mutate({ type: 'task-tag.save', name: '发布', color: 'blue' })
      ).createdId!;
      const now = Math.floor(Date.now() / 60000) * 60000;
      for (const [title, due, scope, urgentAt, tagIds] of [
        ['普通计划', now + 2 * 86400000, systemId, null, []],
        [
          '自定义关注',
          now + 5 * 86400000,
          systemId,
          { kind: 'time', value: now - 3600000 },
          [tagId],
        ],
        ['其他系统逾期', now - 2 * 3600000, other, null, []],
      ] as const)
        await api.mutate({
          type: 'task.create',
          draft: {
            title,
            projectId: null,
            systemId: scope,
            content: { type: 'doc', content: [{ type: 'paragraph' }] },
            markdown: '',
            dueAt: { kind: 'time', value: due },
            urgentAt,
            tagIds: [...tagIds],
          },
        });
      return { systemId };
    });

    const watchedTitles = ['其他系统逾期', '自定义关注', '普通计划'];
    const readHomeWatched = () =>
      page
        .locator('.home-task-open strong')
        .evaluateAll(
          (nodes, targets) =>
            nodes
              .map((node) => node.textContent?.trim() ?? '')
              .filter((text) => targets.includes(text)),
          watchedTitles,
        );

    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await expect.poll(readHomeWatched).toEqual(['其他系统逾期', '自定义关注', '普通计划']);
    await expect(page.locator('.home-task').filter({ hasText: '自定义关注' })).toContainText(
      '发布',
    );

    await openSystemLedger(page, '计划系统');
    await page.getByRole('button', { name: '相关工作', exact: true }).click();
    const related = page.getByRole('dialog', { name: '系统相关工作' });
    await related.getByText(/已有记录/).click();
    await expect(related.locator('.related-task-title')).toHaveText(['自定义关注', '普通计划']);
    await related.locator('.related-task').filter({ hasText: '自定义关注' }).click();
    await page.getByRole('button', { name: '标记完成', exact: true }).click();
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await expect.poll(readHomeWatched).toEqual(['其他系统逾期', '普通计划']);

    // Reopen syncs back to home & ledger urgency ordering.
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    await selectChoice(page.getByLabel('系统范围', { exact: true }), syncFixture.systemId);
    await page
      .getByRole('radio', { name: /^已完成/ })
      .locator('..')
      .click();
    await page.getByRole('button', { name: '重新打开 自定义关注', exact: true }).click();
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await expect.poll(readHomeWatched).toEqual(['其他系统逾期', '自定义关注', '普通计划']);
  },
);

sharedTest(
  '月度回顾和系统全貌可定位跨月与同日任务，重开后完成计数更新',
  async ({ page }, testInfo) => {
    const stat = (label: string) =>
      page
        .locator('.review-metrics .ant-card')
        .filter({ has: page.getByText(label, { exact: true }) })
        .locator('.ant-statistic-content-value');

    const baseline = await page.evaluate(async () => {
      const now = new Date(),
        year = now.getFullYear(),
        month = now.getMonth(),
        nowMs = Date.now();
      const prev = new Date(year, month - 1, 1);
      const tasks = (await window.desktop.snapshot()).tasks;
      const count = (y: number, m: number) => {
        const first = new Date(y, m, 1).getTime(),
          next = new Date(y, m + 1, 1).getTime();
        const active = tasks.filter((t) => t.deletedAt === null);
        return {
          involved: active.filter((t) => t.startedAt < next && (t.completedAt ?? nowMs) >= first)
            .length,
          completed: active.filter(
            (t) => t.completedAt !== null && t.completedAt >= first && t.completedAt < next,
          ).length,
        };
      };
      return {
        previous: `${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`,
        current: `${year}-${String(month + 1).padStart(2, '0')}`,
        cur: count(year, month),
        prev: count(prev.getFullYear(), prev.getMonth()),
      };
    });

    const systemId = await page.evaluate(async () => {
      const now = new Date(),
        year = now.getFullYear(),
        month = now.getMonth();
      const sid = (await window.desktop.mutate({ type: 'system.save', name: '迭代回顾' }))
        .createdId!;
      const make = async (title: string, start: number, end?: number) => {
        const id = (
          await window.desktop.mutate({
            type: 'task.create',
            draft: {
              title,
              markdown: '',
              content: { type: 'doc', content: [{ type: 'paragraph' }] },
              systemId: sid,
              projectId: null,
              startedAt: start,
            },
          })
        ).createdId!;
        if (end !== undefined)
          await window.desktop.mutate({
            type: 'task.complete',
            id,
            complete: true,
            completedAt: end,
          });
      };
      await make(
        '跨月处理',
        new Date(year, month - 1, 28).getTime(),
        new Date(year, month, 1).getTime(),
      );
      await make(
        '同日处理',
        new Date(year, month, 1).getTime(),
        new Date(year, month, 1).getTime(),
      );
      await make('持续跟进', new Date(year, month - 1, 20).getTime());
      return sid;
    });

    await page.getByRole('menuitem', { name: '工作回顾', exact: true }).click();
    await expect(stat('本月涉及任务')).toHaveText(String(baseline.cur.involved + 3));
    await expect(stat('本月完成任务')).toHaveText(String(baseline.cur.completed + 2));

    await fillDate(page.getByLabel('回顾月份'), baseline.previous);
    await expect(stat('本月涉及任务')).toHaveText(String(baseline.prev.involved + 2));
    await expect(stat('本月完成任务')).toHaveText(String(baseline.prev.completed));

    await page.getByRole('radio', { name: '系统回顾', exact: true }).locator('..').click();
    await selectChoice(page.getByLabel('回顾系统'), systemId);
    await expect(page.locator('.timeline-row')).toHaveCount(3);
    await page.locator('.timeline-row').filter({ hasText: '同日处理' }).click();
    await expect(page.getByLabel('任务标题', { exact: true })).toHaveValue('同日处理');
    await page.getByRole('button', { name: '重新打开', exact: true }).click();
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();

    await page.getByRole('menuitem', { name: '工作回顾', exact: true }).click();
    await page.getByRole('radio', { name: '月度回顾', exact: true }).locator('..').click();
    await fillDate(page.getByLabel('回顾月份'), baseline.current);
    await expect(stat('本月完成任务')).toHaveText(String(baseline.cur.completed + 1));
    await expect(page.getByText('跨度用于回顾，不代表实际工时')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('retrospective.png') });
  },
);

sharedTest(
  '归档项目能查看文档和完成任务，长期账号可编辑，重开不改变项目归档状态',
  async ({ page }) => {
    const fixture = await page.evaluate(async () => {
      const projectId = (
        await window.desktop.mutate({
          type: 'project.create',
          name: '归档阶段项目',
          color: '#007aff',
        })
      ).createdId!;
      const systemId = (
        await window.desktop.mutate({ type: 'system.save', name: '归档长期系统', projectId })
      ).createdId!;
      const environmentId = (
        await window.desktop.mutate({ type: 'environment.save', systemId, name: '生产' })
      ).createdId!;
      const accountId = (
        await window.desktop.mutate({ type: 'account.save', environmentId, name: '归档超管' })
      ).createdId!;
      const doc = (await window.desktop.mutate({ type: 'document.create', context: { systemId } }))
        .createdId!;
      const document = await window.desktop.document(doc);
      await window.desktop.mutate({
        ...document,
        type: 'document.edit',
        title: '阶段复盘',
        markdown: '历史记录保持可读。',
      });
      const task = (
        await window.desktop.mutate({
          type: 'task.create',
          draft: {
            title: '阶段收尾',
            content: { type: 'doc', content: [{ type: 'paragraph' }] },
            markdown: '',
            projectId,
            systemId,
          },
        })
      ).createdId!;
      await window.desktop.mutate({ type: 'task.complete', id: task, complete: true });
      await window.desktop.mutate({ type: 'project.archive', id: projectId, archived: true });
      return { projectId, accountId };
    });

    await page.getByRole('menuitem', { name: '项目档案', exact: true }).click();
    await expect(
      page
        .locator('.project-manager .ant-table-tbody tr.ant-table-row')
        .filter({ hasText: '归档阶段项目' }),
    ).toContainText(/归档阶段项目.*已归档/);

    await page.getByRole('menuitem', { name: '知识库', exact: true }).click();
    await page.getByRole('button', { name: '文档 阶段复盘', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('历史记录');

    await openSystemLedger(page, '归档长期系统');
    await openLedgerRecord(page, '账号', '归档超管', true);
    await page.getByLabel('账号用户名', { exact: true }).fill('ops');

    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    await page
      .getByRole('radio', { name: /^已完成/ })
      .locator('..')
      .click();
    await page.locator('.task-open').filter({ hasText: '阶段收尾' }).click();
    await page.getByRole('button', { name: '重新打开', exact: true }).click();
    await expect(page.getByRole('button', { name: '标记完成', exact: true })).toBeVisible();

    const state = await page.evaluate(() => window.desktop.snapshot());
    expect(state.projects.find((p) => p.id === fixture.projectId)!.archivedAt).not.toBeNull();
    expect(state.accounts.find((a) => a.id === fixture.accountId)!.username).toBe('ops');

    await page.getByRole('menuitem', { name: '回收站', exact: true }).click();
    await expect(page.getByRole('button', { name: '文档回收站' })).toHaveCount(0);
    await page.getByRole('menuitem', { name: '知识库', exact: true }).click();
    await page.getByRole('button', { name: '文档 阶段复盘', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('历史记录');
  },
);
