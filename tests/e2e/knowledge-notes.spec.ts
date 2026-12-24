import { expectSelectValue, selectChoice } from './antd-controls';
import { openLedgerRecord, openSystemAction, openSystemLedger } from './ledger-actions';
import { electron } from './launch';
import { sharedDesktopTests } from './shared-desktop';
import { test as isolatedTest, expect, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==';
const END_OF_DOC_SHORTCUT = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End';

async function sample(page: Page, value: string) {
  await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  await page.getByLabel('Markdown 源码内容').fill(value);
  await page.getByRole('button', { name: '即时排版', exact: true }).click();
  const editor = page.getByRole('textbox', { name: '工作内容' });
  await expect(editor).toBeEditable();
  await editor.click();
  await editor.press(END_OF_DOC_SHORTCUT);
  return editor;
}

async function pastePng(editor: Locator, filename: string, extraHtml?: string) {
  await editor.evaluate(
    (element, { filename, base64, extraHtml }) => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      data.items.add(new File([bytes], filename, { type: 'image/png' }));
      if (extraHtml) data.setData('text/html', extraHtml);
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    },
    { filename, base64: ONE_BY_ONE_PNG_BASE64, extraHtml },
  );
}

const test = sharedDesktopTests('knowledge-notes');

test('任务系统绑定与通用/系统文档范围筛选、归属切换不丢正文 @smoke', async ({ page }) => {
  const ids = await page.evaluate(async () => {
    const api = window.desktop;
    const project = (
      await api.mutate({ type: 'project.create', name: '订单一期', color: '#007aff' })
    ).createdId!;
    const a = (await api.mutate({ type: 'system.save', name: '订单平台', projectId: project }))
      .createdId!;
    const b = (await api.mutate({ type: 'system.save', name: '设备平台' })).createdId!;
    return { a, b, project };
  });

  // 任务快录与详情直接选择系统，只可选关联系统且不显示项目绑定
  await page.getByRole('button', { name: '快速新建', exact: true }).click();
  await page.getByRole('button', { name: '新任务', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('关联系统', { exact: true })).toBeVisible({ timeout: 2000 });
  await selectChoice(dialog.getByLabel('关联系统', { exact: true }), ids.a);
  await expect(dialog.getByLabel('新任务项目', { exact: true })).toHaveCount(0);
  await dialog.getByLabel('快速新建任务标题').fill('整理订单部署说明');
  await dialog.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByLabel('关联系统', { exact: true })).toBeVisible();
  await expect(page.getByLabel('所属项目', { exact: true })).toHaveCount(0);
  await selectChoice(page.getByLabel('关联系统', { exact: true }), ids.b);
  await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
  await expect(page.getByLabel('关联系统', { exact: true })).toHaveCount(0);
  const snapshot = await page.evaluate(() => window.desktop.snapshot());
  expect(snapshot.tasks.find((task) => task.title === '整理订单部署说明')).toMatchObject({
    systemId: ids.b,
    projectId: null,
  });

  // 通用与系统文档分别查看，按范围新建，修改归属和切换筛选不丢正文
  await page.evaluate(
    async ({ a, b }) => {
      const api = window.desktop;
      for (const [title, systemId] of [
        ['通用排障模板', null],
        ['订单部署说明', a],
        ['设备巡检说明', b],
      ] as const) {
        const id = (await api.mutate({ type: 'document.create', context: { systemId } }))
          .createdId!;
        const document = await api.document(id);
        await api.mutate({ ...document, type: 'document.edit', title });
      }
    },
    { a: ids.a, b: ids.b },
  );
  await page.getByLabel('知识库', { exact: true }).click();
  await selectChoice(page.getByLabel('文档范围', { exact: true }), 'common', { timeout: 2000 });
  await expect(page.getByRole('button', { name: '文档 通用排障模板', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '文档 订单部署说明', exact: true })).toHaveCount(0);
  await selectChoice(page.getByLabel('文档范围', { exact: true }), ids.a);
  await page.getByRole('button', { name: '新建笔记', exact: true }).click();
  await page.getByRole('button', { name: '文档属性', exact: true }).click();
  await expectSelectValue(page.getByLabel('关联系统', { exact: true }), ids.a);
  await page.getByLabel('文档标题', { exact: true }).fill('新排障记录');
  await page.getByRole('textbox', { name: '工作内容', exact: true }).fill('环境调整前保留的内容');
  await selectChoice(page.getByLabel('关联系统', { exact: true }), '');
  await page
    .getByRole('textbox', { name: '工作内容', exact: true })
    .fill('切换为通用后继续编辑的内容');
  await selectChoice(page.getByLabel('文档范围', { exact: true }), ids.b);
  await expect(page.getByRole('button', { name: '文档 设备巡检说明', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '文档 新排障记录', exact: true })).toHaveCount(0);

  await page.reload();
  await page.getByLabel('知识库', { exact: true }).click();
  await selectChoice(page.getByLabel('文档范围', { exact: true }), 'common');
  await page.getByRole('button', { name: '文档 新排障记录', exact: true }).click();
  await page.getByRole('button', { name: '文档属性', exact: true }).click();
  await expectSelectValue(page.getByLabel('关联系统', { exact: true }), '');
  await expect(page.getByRole('textbox', { name: '工作内容', exact: true })).toContainText(
    '切换为通用后继续编辑的内容',
  );
});

test('从资源写方案并回到台账，系统换项目后保留旧背景和文档恢复能力', async ({
  app,
  page,
}, testInfo) => {
  const dataDir = await app.evaluate(({ app }) => app.getPath('userData'));
  const ids = await page.evaluate(async () => {
    const a = (
      await window.desktop.mutate({ type: 'project.create', name: '园区一期', color: '#007aff' })
    ).createdId!;
    const b = (
      await window.desktop.mutate({ type: 'project.create', name: '园区二期', color: '#34a271' })
    ).createdId!;
    const system = (
      await window.desktop.mutate({ type: 'system.save', name: '园区平台', projectId: a })
    ).createdId!;
    const environment = (
      await window.desktop.mutate({ type: 'environment.save', systemId: system, name: '生产' })
    ).createdId!;
    const resource = (
      await window.desktop.mutate({
        type: 'resource.save',
        environmentId: environment,
        kind: 'redis',
        name: '订单缓存',
      })
    ).createdId!;
    return { a, b, system, environment, resource };
  });
  let movedFile: { original: string; temp: string } | null = null;
  try {
    await openSystemLedger(page, '园区平台');
    await openLedgerRecord(page, '数据库／中间件', '订单缓存');
    await page
      .getByRole('button', { name: '为当前对象写文档', exact: true })
      .click({ timeout: 3000 });
    await page.getByLabel('文档标题').fill('生产缓存排障');
    await page.getByRole('textbox', { name: '工作内容' }).fill('连接池耗尽，调整超时和容量。');
    await page.getByRole('button', { name: '文档属性', exact: true }).click();
    await expectSelectValue(page.getByLabel('文档所属项目'), ids.a);
    await page.getByRole('button', { name: '回到关联对象', exact: true }).click();
    await expect(page.getByRole('heading', { name: '订单缓存', exact: true })).toBeVisible();
    await openSystemAction(page, '系统信息');
    await selectChoice(page.getByLabel('当前项目', { exact: true }), ids.b);
    await page
      .getByRole('dialog', { name: '系统信息' })
      .getByRole('button', { name: '完成', exact: true })
      .click();
    await page.getByLabel('知识库', { exact: true }).click();
    await page.getByLabel('搜索文档').fill('连接池');
    await page.getByRole('button', { name: /文档 生产缓存排障/ }).click();
    await page.getByRole('button', { name: '文档属性', exact: true }).click();
    await expectSelectValue(page.getByLabel('文档所属项目'), ids.a);
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('调整超时');
    const original = (await page.evaluate(() => window.desktop.snapshot())).documents.find(
      (d) => d.title === '生产缓存排障',
    )!;
    const file = path.join(dataDir, 'data', 'Knowledge', original.relativePath!);
    const temp = file + '.temporarily-missing';
    await fs.rename(file, temp);
    movedFile = { original: file, temp };
    await expect(page.getByText('文件已失联', { exact: true })).toBeVisible();
    await fs.rename(temp, file);
    movedFile = null;
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.desktop.snapshot())).documents.find(
            (d) => d.id === original.id,
          )?.missingAt,
      )
      .toBeNull();
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('连接池耗尽');
    await page.screenshot({ path: testInfo.outputPath('document-context.png') });
  } finally {
    if (movedFile) {
      await fs.rename(movedFile.temp, movedFile.original).catch(() => {});
    }
  }
});

test('居中稿纸光标对齐与专注编辑保护，宽窄窗口和深浅主题下键盘切换属性', async ({
  app,
  page,
}, testInfo) => {
  try {
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1380, 880),
    );
    await page.emulateMedia({
      colorScheme: 'light',
      reducedMotion: null,
      contrast: 'no-preference',
    });

    // 居中稿纸光标绘制与专注编辑
    await page.getByLabel('知识库', { exact: true }).click();
    await page.getByRole('button', { name: '新建笔记', exact: true }).click();
    await expect(page.locator('.documents-index')).toBeVisible();
    await expect(page.locator('.documents-layout')).not.toHaveClass(/focused/);
    const body = page.getByRole('textbox', { name: '工作内容', exact: true });
    await body.click({ position: { x: 4, y: 26 } });
    await page.keyboard.insertText('写');
    await body.press('Backspace');
    await expect(body).toBeEmpty();
    // A collapsed DOM Range is empty here; measure the caret Chromium actually paints.
    await body.evaluate((el) => {
      el.style.caretColor = '#ff00ff';
      el.style.setProperty('caret-animation', 'manual');
    });
    const box = (await body.boundingBox())!;
    const clip = { x: Math.floor(box.x), y: Math.floor(box.y), width: 4, height: 72 };
    const image = await page.screenshot({ clip, scale: 'css', caret: 'initial' });
    const caretCenter = await app.evaluate(({ nativeImage }, png) => {
      const image = nativeImage.createFromDataURL('data:image/png;base64,' + png);
      const { width } = image.getSize(),
        pixels = image.toBitmap();
      const rows: number[] = [];
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] > 180 && pixels[i + 1] < 100 && pixels[i + 2] > 180)
          rows.push(Math.floor(i / (4 * width)));
      }
      return rows.length ? (rows[0] + rows[rows.length - 1] + 1) / 2 : null;
    }, image.toString('base64'));
    expect(caretCenter).not.toBeNull();
    await page.keyboard.insertText('写');
    const textCenter = await body.evaluate(() => {
      const range = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
      return range.top + range.height / 2;
    });
    expect(Math.abs(clip.y + caretCenter! - textCenter)).toBeLessThanOrEqual(2);
    await body.press('Backspace');
    await expect(body).toBeEmpty();
    await body.evaluate((el) => {
      el.style.removeProperty('caret-color');
      el.style.removeProperty('caret-animation');
    });
    await page.getByRole('button', { name: '专注编辑', exact: true }).click();
    await expect(page.locator('.documents-index')).toBeHidden();
    await expect(page.locator('.document-metadata')).toBeHidden();
    await expect(page.getByRole('button', { name: '退出专注', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await page.getByLabel('文档标题').fill('专注编辑中的方案');
    await page
      .getByRole('textbox', { name: '工作内容' })
      .fill('隐藏列表后仍然可以持续记录，退出专注不能丢失内容。');
    await page.getByRole('button', { name: '退出专注', exact: true }).click();
    await expect(page.locator('.documents-index')).toBeVisible();
    await expect(page.locator('.document-metadata')).toBeVisible();
    await expect(page.getByRole('button', { name: '已保存', exact: true })).toBeVisible();
    await expect(
      page.getByRole('button', { name: '文档 专注编辑中的方案', exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText(
      '退出专注不能丢失内容',
    );
    await page.screenshot({ path: testInfo.outputPath('document-focus-restored.png') });

    // 文档标题与正文对齐，宽窄窗口及深浅主题都可用键盘展开和收起属性
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (
        await api.mutate({ type: 'system.save', name: '跨区域库存与订单履约服务平台'.repeat(4) })
      ).createdId!;
      const id = (await api.mutate({ type: 'document.create', context: { systemId } })).createdId!;
      await api.mutate({
        ...(await api.document(id)),
        type: 'document.edit',
        title: '生产发布检查清单'.repeat(8),
        markdown: '核对备份和发布记录。',
      });
    });
    await page.getByRole('menuitem', { name: '知识库', exact: true }).click();
    await page.getByRole('button', { name: /^文档 生产发布检查清单/ }).click();
    const detail = page.getByRole('region', { name: '文档详情' });
    const toggle = detail.getByRole('button', { name: '文档属性', exact: true });
    const fields = detail.getByRole('group', { name: '文档属性', exact: true });
    const detailBody = detail.getByRole('textbox', { name: '工作内容' });
    for (const [width, height, theme] of [
      [1380, 880, 'light'],
      [820, 600, 'dark'],
    ] as const) {
      await app.evaluate(
        ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h),
        [width, height],
      );
      await page.emulateMedia({
        colorScheme: theme,
        reducedMotion: 'reduce',
        contrast: theme === 'dark' ? 'more' : 'no-preference',
      });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(fields).toHaveCount(0);
      await expect(detailBody).toBeInViewport();
      const titleBox = (await detail.getByLabel('文档标题').boundingBox())!;
      const bodyBox = (await detailBody.boundingBox())!;
      expect(Math.abs(titleBox.x - bodyBox.x)).toBeLessThanOrEqual(2);
      expect(bodyBox.y - titleBox.y).toBeLessThan(180);
      for (const name of ['导出文档', '专注编辑', '已保存', 'Markdown 源码'])
        await expect(detail.getByRole('button', { name, exact: true })).toBeInViewport({
          ratio: 1,
        });
      await expect(detail.getByRole('button', { name: '导出文档', exact: true })).toHaveText(
        width === 820 ? '导出' : '导出文档',
        { useInnerText: true },
      );
      await toggle.focus();
      await page.keyboard.press('Space');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      for (const name of ['关联系统', '文档所属项目', '关联环境', '关联资源'])
        await expect(fields.getByRole('combobox', { name, exact: true })).toBeVisible();
      const labelsFit = await fields.locator('label').evaluateAll((labels) =>
        labels.every((label) => {
          const range = document.createRange();
          range.selectNodeContents(label.firstChild!);
          return range.getClientRects().length === 1 && label.scrollWidth <= label.clientWidth + 1;
        }),
      );
      expect(labelsFit).toBe(true);
      expect(await detail.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await toggle.press('Enter');
      await expect(fields).toHaveCount(0);
      await expect(toggle).toBeFocused();
      await detail.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
      const source = detail.getByLabel('Markdown 源码内容');
      await expect(source).toHaveValue(/核对备份/);
      const sourceStart = await source.evaluate((el) => {
        const style = getComputedStyle(el);
        return (
          el.getBoundingClientRect().x +
          parseFloat(style.paddingLeft) +
          parseFloat(style.borderLeftWidth)
        );
      });
      expect(Math.abs(titleBox.x - sourceStart)).toBeLessThanOrEqual(2);
      await detail.getByRole('button', { name: '即时排版', exact: true }).click();
    }
  } finally {
    await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1380, 880),
    );
    await page.emulateMedia({
      colorScheme: 'light',
      reducedMotion: null,
      contrast: 'no-preference',
    });
  }
});

test('IR 快速撤销保留连续输入分组，中文组合、重做、语法显隐、外链打开与保存一致', async ({
  app,
  page,
}, testInfo) => {
  const errors: string[] = [];
  const remote: string[] = [];
  const onPageError = (error: Error) => errors.push(error.message);
  const onRequest = (request: { url(): string }) => {
    if (/^https?:/.test(request.url())) remote.push(request.url());
  };
  page.on('pageerror', onPageError);
  page.on('request', onRequest);
  try {
    await page.getByRole('button', { name: '写一份方案', exact: true }).click();
    await page.getByLabel('文档标题').fill('IR 正式回归');
    let editor = await sample(page, '基线');
    await page.keyboard.type('abcdef', { delay: 30 });
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor).toHaveText('基线');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(editor).toHaveText('基线abcdef');
    await page.waitForTimeout(250); // The public 200 ms grouping boundary.
    await page.keyboard.type('第二组', { delay: 20 });
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor).toHaveText('基线abcdef');
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor).toHaveText('基线');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(editor).toHaveText('基线abcdef第二组');
    await page.waitForTimeout(250);
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.type('新分支');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(editor).toHaveText('基线abcdef新分支');

    editor = await sample(page, '中文：');
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', {
      text: 'nihao',
      selectionStart: 5,
      selectionEnd: 5,
    });
    await expect(editor).toContainText('nihao');
    await cdp.send('Input.insertText', { text: '你好' });
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor).toHaveText('中文：');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(editor).toHaveText('中文：你好');
    await page.keyboard.press('ControlOrMeta+z');
    await cdp.send('Input.imeSetComposition', {
      text: 'zhong',
      selectionStart: 5,
      selectionEnd: 5,
    });
    await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(editor).toHaveText('中文：你好');

    editor = await sample(page, '**重点**\n\n普通段落');
    await editor.locator('strong').click();
    await expect(editor.locator('[data-type="strong"]')).toHaveClass(/vditor-ir__node--expand/);
    await editor.locator('p').last().click();
    await expect(editor.locator('[data-type="strong"]')).not.toHaveClass(/vditor-ir__node--expand/);
    await page.screenshot({ path: testInfo.outputPath('ir-production.png') });

    editor = await sample(page, '[参考资料](https://example.com/editor-reference)\n\n继续记录');
    await app.evaluate(({ shell }) => {
      const host = globalThis as typeof globalThis & {
        __origOpenExternal?: typeof shell.openExternal;
        __openedUrls?: string[];
      };
      host.__origOpenExternal ??= shell.openExternal.bind(shell);
      host.__openedUrls = [];
      shell.openExternal = async (url) => {
        host.__openedUrls!.push(url);
      };
    });
    await editor.locator('p').last().click();
    await editor.locator('[data-type="a"]').click();
    await expect
      .poll(() =>
        app.evaluate(
          () => (globalThis as typeof globalThis & { __openedUrls?: string[] }).__openedUrls,
        ),
      )
      .toEqual(['https://example.com/editor-reference']);

    editor = await sample(page, '保存：');
    await page.getByRole('button', { name: '文字格式', exact: true }).click();
    await editor.click();
    await editor.press(END_OF_DOC_SHORTCUT);
    await page.keyboard.type('快速编辑');
    await page.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(editor).toHaveText('保存：');
    await page.getByRole('button', { name: '重做', exact: true }).click();
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await expect(page.getByRole('heading', { name: '我的工作台', exact: true })).toBeVisible();
    await page.reload();
    await page.getByRole('button', { name: '打开文档 IR 正式回归', exact: true }).click();
    await expect(page.getByRole('textbox', { name: '工作内容' })).toHaveText('保存：快速编辑');
    expect(errors).toEqual([]);
    expect(remote).toEqual([]);
  } finally {
    page.off('pageerror', onPageError);
    page.off('request', onRequest);
    await app
      .evaluate(({ shell }) => {
        const host = globalThis as typeof globalThis & {
          __origOpenExternal?: typeof shell.openExternal;
        };
        if (host.__origOpenExternal) {
          shell.openExternal = host.__origOpenExternal;
          delete host.__origOpenExternal;
        }
      })
      .catch(() => {});
  }
});

test('本地图片可立即撤销重做，导入中导航等待原记录保存，只读回收站与光标不改写原文', async ({
  app,
  page,
}, testInfo) => {
  const filename = testInfo.outputPath('delayed.png');
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64'));
  try {
    await page.getByRole('button', { name: '写一份方案', exact: true }).click();
    await page.getByLabel('文档标题').fill('图片撤销');
    const editor = await sample(page, '保留正文');
    await page.keyboard.type('补充');
    await pastePng(editor, '截图.png', '<img src="https://example.invalid/private.png">');
    await expect(editor.locator('img')).toHaveCount(1);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor.locator('img')).toHaveCount(0);
    await expect(editor).toContainText('保留正文补充');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await page.getByRole('button', { name: '打开文档 图片撤销', exact: true }).click();
    await expect(editor).toContainText('保留正文');
    await expect
      .poll(() => editor.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(1);
    await app.evaluate(({ dialog }, file) => {
      const host = globalThis as typeof globalThis & {
        __origShowOpenDialog?: typeof dialog.showOpenDialog;
      };
      host.__origShowOpenDialog ??= dialog.showOpenDialog.bind(dialog);
      dialog.showOpenDialog = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return { canceled: false, filePaths: [file] };
      }) as typeof dialog.showOpenDialog;
    }, filename);
    await page.getByRole('button', { name: '插入图片', exact: true }).click();
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await page.getByRole('button', { name: '打开文档 图片撤销', exact: true }).click();
    await expect(editor.locator('img')).toHaveCount(2);

    // 只打开或移动光标不改写原文，回收站正文和勾选项保持只读
    const raw = '# 原样标题\n\n\n- [ ] 未完成\n\n末尾原样\n\n';
    const id = await page.evaluate(
      async (markdown) =>
        (
          await window.desktop.mutate({
            type: 'task.create',
            draft: {
              title: '不改原文',
              projectId: null,
              markdown,
              content: { type: 'doc', content: [{ type: 'paragraph' }] },
            },
          })
        ).createdId!,
      raw,
    );
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    await page.locator('.task-open').filter({ hasText: '不改原文' }).click();
    const taskEditor = page.getByRole('textbox', { name: '工作内容' });
    await taskEditor.click();
    await page.keyboard.press('ArrowLeft');
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();
    expect((await page.evaluate((taskId) => window.desktop.task(taskId), id)).markdown).toBe(raw);
    await page.locator('.task-open').filter({ hasText: '不改原文' }).click();
    await page.getByRole('button', { name: '删除任务', exact: true }).click();
    await page.getByRole('menuitem', { name: '回收站', exact: true }).click();
    await page.locator('.task-open').filter({ hasText: '不改原文' }).click();
    await expect(taskEditor).not.toBeEditable();
    await expect(taskEditor.getByRole('checkbox')).toBeDisabled();
    await expect(taskEditor.getByRole('checkbox')).not.toBeChecked();
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();
    expect((await page.evaluate((taskId) => window.desktop.task(taskId), id)).markdown).toBe(raw);
  } finally {
    await app
      .evaluate(({ dialog }) => {
        const host = globalThis as typeof globalThis & {
          __origShowOpenDialog?: typeof dialog.showOpenDialog;
        };
        if (host.__origShowOpenDialog) {
          dialog.showOpenDialog = host.__origShowOpenDialog;
          delete host.__origShowOpenDialog;
        }
      })
      .catch(() => {});
  }
});

test('保存失败留页重试、任务快录草稿定时保存失败重试，以及表格不可逆格式保护', async ({
  app,
  page,
}) => {
  const { DatabaseSync } = await import('node:sqlite');
  const directory = await app.evaluate(({ app }) => app.getPath('userData'));
  const generation = (await fs.readFile(path.join(directory, 'data', 'CURRENT'), 'utf8')).trim();
  const database = new DatabaseSync(
    path.join(directory, 'data', 'vaults', generation, 'database.sqlite'),
  );
  try {
    // 保存失败时留在编辑页并保留最新内容，重试成功后再关闭
    await page.getByLabel('快速新增任务').fill('保留未保存内容');
    await page.getByLabel('快速新增任务').press('Enter');
    await page.getByRole('button', { name: /保留未保存内容.*未关联系统/ }).click();
    database.exec(
      "CREATE TRIGGER test_write_failure BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, '模拟写入失败'); END",
    );
    const editor = page.getByRole('textbox', { name: '工作内容' });
    await editor.fill('最新的排障结论不能丢失。');
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();
    await expect(editor).toContainText('最新的排障结论不能丢失。');
    await expect(page.getByRole('button', { name: /保存失败.*点击重试/ })).toBeVisible();
    database.exec('DROP TRIGGER test_write_failure');
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '任务详情' })).toHaveCount(0);
    await page.getByRole('button', { name: /保留未保存内容.*未关联系统/ }).click();
    await expect(editor).toContainText('最新的排障结论不能丢失。');
    await page.getByRole('button', { name: '关闭详情', exact: true }).click();

    // 任务快录的定时保存失败后，不改文字即可重试导航并恢复同一草稿
    await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
    database.exec(
      "CREATE TRIGGER test_draft_failure BEFORE INSERT ON preferences WHEN NEW.key='draft' BEGIN SELECT RAISE(ABORT,'模拟草稿保存失败'); END",
    );
    await page.getByLabel('快速新增任务').fill('原样重试的任务');
    await expect(page.getByRole('alert')).toContainText('模拟草稿保存失败');
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: '工作任务', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
    );
    database.exec('DROP TRIGGER test_draft_failure');
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await expect(page.getByRole('heading', { name: '我的工作台', exact: true })).toBeVisible();
    await expect(page.getByLabel('快速新增任务')).toHaveValue('原样重试的任务');
    await page.getByLabel('快速新增任务').fill('');

    // 表格内不可逆格式不可执行，拒绝换行后仍能保存并重新打开原有内容
    await page.getByRole('button', { name: '写一份方案', exact: true }).click();
    await page.getByLabel('文档标题').fill('单元格格式保护');
    await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
    await page
      .getByLabel('Markdown 源码内容', { exact: true })
      .fill('| 项目 | 结果 |\n| --- | --- |\n| 连接 | 正常 |');
    await page.getByRole('button', { name: '即时排版', exact: true }).click();
    const docEditor = page.getByRole('textbox', { name: '工作内容' });
    await page.getByRole('button', { name: '文字格式', exact: true }).click();
    await docEditor.locator('td').first().click();
    await expect(page.getByRole('button', { name: '代码块', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: '标题', exact: true })).toBeDisabled();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+Enter');
    await expect(page.getByRole('status').filter({ hasText: '单段文字' })).toBeVisible();
    await expect(docEditor.locator('td').first()).toHaveText('连接');
    await page.getByRole('menuitem', { name: '工作台', exact: true }).click();
    await page.getByRole('button', { name: '打开文档 单元格格式保护', exact: true }).click();
    await expect(docEditor.locator('td').first()).toHaveText('连接');
    await expect(page.getByRole('button', { name: '即时排版', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  } finally {
    database.exec('DROP TRIGGER IF EXISTS test_write_failure');
    database.exec('DROP TRIGGER IF EXISTS test_draft_failure');
    database.close();
  }
});

isolatedTest(
  '重启持久化：Markdown 权威源、图片粘贴本地化、表格与不支持结构往返及未命名文档草稿',
  async ({}, testInfo) => {
    isolatedTest.setTimeout(90000);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-notes-restart-'));
    const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
    delete env.ELECTRON_RUN_AS_NODE;
    let app = await electron.launch({ args: ['.'], env });
    try {
      let page = await app.firstWindow();

      // 1. 表格与源码切换保全内容，不支持的结构保留源码
      await page.getByLabel('快速新增任务').fill('检查编辑往返');
      await page.getByLabel('快速新增任务').press('Enter');
      await page.getByRole('button', { name: /检查编辑往返.*未关联系统/ }).click();
      await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click({
        timeout: 3000,
      });
      const source =
        '## 排障记录\n\n| 环境 | 端口 |\n| --- | --- |\n| 生产 | 6379 |\n\n```sql\nselect 1;\n```\n\n- [x] 完成检查\n- [ ] 继续观察';
      await page.getByLabel('Markdown 源码内容').fill(source);
      await page.getByRole('button', { name: '即时排版', exact: true }).click();
      let editor = page.getByRole('textbox', { name: '工作内容' });
      await expect(editor.locator('table')).toContainText('6379');
      await expect(editor.locator('pre')).toContainText('select 1;');
      await expect(editor.getByRole('checkbox').first()).toBeChecked();
      await editor.locator('td').last().dblclick();
      await page.keyboard.type('6380');
      await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
      await expect(page.getByLabel('Markdown 源码内容')).toHaveValue(/6380/);
      const unsupported = source + '\n\n<details><summary>保留原文</summary>额外说明</details>';
      await page.getByLabel('Markdown 源码内容').fill(unsupported);
      await page.getByRole('button', { name: '即时排版', exact: true }).click();
      await expect(page.getByLabel('Markdown 源码内容')).toHaveValue(unsupported);
      await expect(page.getByRole('status').filter({ hasText: '保留源码' })).toBeVisible();

      // 2. 未命名文档粘贴图片后立即切换
      await page.getByLabel('知识库', { exact: true }).click();
      await page.getByRole('button', { name: '新建笔记', exact: true }).click();
      editor = page.getByRole('textbox', { name: '工作内容' });
      await editor.fill('先保留现场，稍后补标题。');
      await pastePng(editor, '现场.png');
      await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
      await expect(page.getByRole('menuitem', { name: '工作任务', exact: true })).toHaveAttribute(
        'aria-current',
        'page',
      );

      // 3. 以 Markdown 为准加载，粘贴截图后立即退出
      const taskId = await page.evaluate(
        async () =>
          (
            await window.desktop.mutate({
              type: 'task.create',
              draft: {
                title: '正文权威来源',
                projectId: null,
                markdown: '## 当前方案\n\n检查连接池，保留最后一次编辑。',
                content: {
                  type: 'doc',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: '旧缓存不应显示' }] },
                  ],
                },
              },
            })
          ).createdId!,
      );
      await page.getByRole('menuitem', { name: '台账', exact: true }).click();
      await page.getByRole('menuitem', { name: '工作任务', exact: true }).click();
      await page.getByRole('button', { name: /正文权威来源.*未关联系统/ }).click();
      editor = page.getByRole('textbox', { name: '工作内容' });
      await expect(editor).toContainText('检查连接池', { timeout: 3000 });
      await expect(editor).not.toContainText('旧缓存');
      await pastePng(editor, '截图.png');
      await app.close();

      // 重启后核对三组数据与本地图片导入
      app = await electron.launch({ args: ['.'], env });
      page = await app.firstWindow();
      await page.getByRole('button', { name: /正文权威来源.*未关联系统/ }).click();
      editor = page.getByRole('textbox', { name: '工作内容' });
      await expect(editor).toContainText('检查连接池');
      await expect(editor.locator('img')).toBeVisible();
      await expect
        .poll(() => editor.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
        .toBe(1);
      expect((await page.evaluate((id) => window.desktop.task(id), taskId)).markdown).toContain(
        'workbench-asset://image/',
      );
      await editor.evaluate((element) => {
        const data = new DataTransfer();
        data.items.add(new File(['not an image'], 'bad.png', { type: 'image/png' }));
        element.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        );
      });
      await expect(page.getByRole('alert')).toContainText('bad.png');
      await expect(editor.locator('img')).toHaveCount(1);
      await editor.press('ControlOrMeta+End');
      await editor.press('Enter');
      const original = path.join(directory, 'original.png');
      await fs.writeFile(original, Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64'));
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showOpenDialog = (async () => ({
          canceled: false,
          filePaths: [filePath],
        })) as typeof dialog.showOpenDialog;
      }, original);
      await page.getByRole('button', { name: '插入图片', exact: true }).click();
      await expect(editor.locator('img')).toHaveCount(2);
      await fs.rm(original);
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();
      await page.getByRole('button', { name: /正文权威来源.*未关联系统/ }).click();
      await expect(editor.locator('img')).toHaveCount(2);
      await expect
        .poll(() =>
          editor
            .locator('img')
            .last()
            .evaluate((image: HTMLImageElement) => image.naturalWidth),
        )
        .toBe(1);
      await page.getByRole('button', { name: '关闭详情', exact: true }).click();

      await page.getByRole('button', { name: /检查编辑往返.*未关联系统/ }).click();
      await expect(page.getByLabel('Markdown 源码内容')).toHaveValue(unsupported);
      await page.screenshot({ path: testInfo.outputPath('markdown-source-preserved.png') });

      await page.getByLabel('知识库', { exact: true }).click();
      await page.getByRole('button', { name: '文档 未命名文档', exact: true }).click();
      await expect(page.getByLabel('文档标题')).toHaveValue('');
      await expect(page.getByRole('textbox', { name: '工作内容' })).toContainText('先保留现场');
      await expect(page.getByRole('textbox', { name: '工作内容' }).locator('img')).toBeVisible();
      await page.getByRole('button', { name: '文档属性', exact: true }).click();
      await expectSelectValue(page.getByLabel('文档所属项目'), '');
    } finally {
      await app.close();
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
);

isolatedTest('多级大纲支持长标题、三种布局和重启后的展开状态记忆', async () => {
  isolatedTest.setTimeout(90000);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-document-outline-'));
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  let app = await electron.launch({ args: ['.'], env });
  const longHeading = '生产环境高峰期慢查询与跨节点连接泄漏联合排查记录';
  try {
    let page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.getByLabel('知识库', { exact: true }).click();
    await page.getByRole('button', { name: '新建笔记', exact: true }).click();
    await page.getByLabel('文档标题').fill('多级长标题大纲');
    await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
    await page
      .getByLabel('Markdown 源码内容')
      .fill(
        `## 问题现象\n\n正文\n\n## 排查过程\n\n正文\n\n### ${longHeading}\n\n正文\n\n## 处理方案\n\n正文\n\n## 验证结果\n\n正文`,
      );
    await page.getByRole('button', { name: '即时排版', exact: true }).click();
    await page.getByRole('button', { name: '专注编辑', exact: true }).click();
    await page.getByRole('button', { name: '大纲', exact: true }).click();
    let panel = page.getByRole('complementary', { name: '文档大纲' });
    await expect(panel).toHaveAttribute('data-layout', 'popover');
    await page.getByRole('button', { name: '大纲', exact: true }).click();
    await expect(panel).toBeHidden();
    await page.getByRole('button', { name: '大纲', exact: true }).click();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button', { name: longHeading, exact: true })).toHaveAttribute(
      'title',
      longHeading,
    );
    const parentIndent = await panel
      .getByRole('button', { name: '排查过程', exact: true })
      .evaluate((element) => parseFloat(getComputedStyle(element).paddingInlineStart));
    const childIndent = await panel
      .getByRole('button', { name: longHeading, exact: true })
      .evaluate((element) => parseFloat(getComputedStyle(element).paddingInlineStart));
    expect(childIndent).toBeGreaterThan(parentIndent);
    await panel.getByRole('button', { name: '左侧', exact: true }).click();
    await expect(panel).toHaveAttribute('data-layout', 'left');
    await panel.getByRole('button', { name: '右侧', exact: true }).click();
    await expect(panel).toHaveAttribute('data-layout', 'right');
    await panel.getByRole('button', { name: longHeading, exact: true }).click();
    await expect(panel.getByRole('button', { name: longHeading, exact: true })).toHaveAttribute(
      'aria-current',
      'location',
    );
    await expect(panel).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('document-outline-layout'))).toBe(
      'right',
    );
    expect(await page.evaluate(() => localStorage.getItem('document-outline-open'))).toBe('true');

    await app.close();
    app = await electron.launch({ args: ['.'], env });
    page = await app.firstWindow();
    await page.getByLabel('知识库', { exact: true }).click();
    await page.getByRole('button', { name: '文档 多级长标题大纲', exact: true }).click();
    await page.getByRole('button', { name: '专注编辑', exact: true }).click();
    panel = page.getByRole('complementary', { name: '文档大纲' });
    await expect(panel).toBeVisible();
    await expect(panel).toHaveAttribute('data-layout', 'right');
    await panel.getByRole('button', { name: '弹出', exact: true }).click();
    await expect(panel).toHaveAttribute('data-layout', 'popover');
    await panel.getByRole('button', { name: '关闭大纲', exact: true }).click();
    await expect(panel).toHaveCount(0);

    await app.close();
    app = await electron.launch({ args: ['.'], env });
    page = await app.firstWindow();
    await page.getByLabel('知识库', { exact: true }).click();
    await page.getByRole('button', { name: '文档 多级长标题大纲', exact: true }).click();
    await page.getByRole('button', { name: '专注编辑', exact: true }).click();
    await expect(page.getByRole('button', { name: '大纲', exact: true })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await expect(page.getByRole('complementary', { name: '文档大纲' })).toHaveCount(0);
    await page.getByRole('button', { name: '大纲', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '文档大纲' })).toHaveAttribute(
      'data-layout',
      'popover',
    );
  } finally {
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
