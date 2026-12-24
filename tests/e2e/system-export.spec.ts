import { fillDate } from './antd-controls';
import { openSystemAction } from './ledger-actions';
import { test, expect } from '@playwright/test';
import { electron } from './launch';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';

test('勾选内容、开始日期筛选和单文件输出在主题、窄窗口及键盘操作下可用', async ({}, info) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-export-options-'));
  const outputDirectory = info.outputPath('exports');
  await fs.mkdir(outputDirectory, { recursive: true });
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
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
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
    await openSystemAction(page, '导出资料');
    const dialog = page.getByRole('dialog', { name: '导出系统资料', exact: true });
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
        const entries = await readZip(file);
        expect(entries.get('word/document.xml')!.toString()).toContain('范围内任务正文');
        expect(entries.get('word/document.xml')!.toString()).not.toContain('范围外任务正文');
        expect([...entries.keys()].some((name) => name.startsWith('word/media/'))).toBe(true);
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
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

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

test('技术文档单篇导出等待编辑和图片，三种格式可在普通和专注模式使用', async ({}, info) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-document-export-'));
  const output = info.outputPath('exports');
  await fs.mkdir(output, { recursive: true });
  const imagePath = path.join(directory, '现场.png');
  await fs.copyFile('build/icon.iconset/icon_128x128.png', imagePath);
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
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
  } finally {
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('系统资料分别导出 Markdown、Word、PDF，取消解锁无输出，图片和密码按选择保留', async ({}, testInfo) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-export-ui-'));
  const output = testInfo.outputPath('system-export.zip');
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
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
    await dialog.screenshot({ path: testInfo.outputPath('system-export-dialog.png') });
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
    await fs.writeFile(testInfo.outputPath('overview-links.pdf'), pdf);
    const wordPath = testInfo.outputPath('overview-links.docx');
    await fs.writeFile(wordPath, entries.get('Word/系统总览.docx')!);
    const word = await readZip(wordPath);
    const relation = word.get('word/_rels/document.xml.rels')!.toString();
    const wordTarget = /Target="([^"]+\.docx)"/.exec(relation)![1];
    expect(entries.has(`Word/${decodeURIComponent(wordTarget)}`)).toBe(true);

    expect([...entries.keys()].some((name) => name.startsWith('Markdown/图片/'))).toBe(true);
    expect(JSON.stringify(await page.evaluate(() => window.desktop.snapshot()))).not.toContain(
      'fictional-server-export-password',
    );
  } finally {
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('交接包预检允许返回、显式跳过失联和超限文件，并保留 Office 原件', async ({}, info) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-export-skip-'));
  const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ args: ['.'], env });
  try {
    const page = await app.firstWindow();
    const folder = path.join(directory, 'data', 'Knowledge');
    const bytes = await fs.readFile('tests/fixtures/knowledge/slides.pptx');
    await fs.writeFile(path.join(folder, '交接演示.pptx'), bytes);
    await fs.writeFile(path.join(folder, '找不到的步骤.txt'), '丢失的原件');
    const oversized = Buffer.alloc(10_000_001, 0x61);
    oversized.write('![截图](./assets/现场.png)\n');
    await fs.writeFile(path.join(folder, '超限笔记.md'), oversized);
    await page.evaluate(async () => {
      const api = window.desktop;
      const systemId = (await api.mutate({ type: 'system.save', name: '交接系统' })).createdId!;
      await api.knowledge.execute({ type: 'refresh' });
      const records = (await api.snapshot()).documents;
      await api.mutate({
        type: 'service.save',
        systemId,
        name: '前台',
        documentIds: records.map((d) => d.id),
      });
    });
    await fs.unlink(path.join(folder, '找不到的步骤.txt'));
    await page.evaluate(() => window.desktop.knowledge.execute({ type: 'refresh' }));
    const target = info.outputPath('skip.zip');
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = (async () => ({
        canceled: false,
        filePath,
      })) as typeof dialog.showSaveDialog;
    }, target);
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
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
    await app.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
});
