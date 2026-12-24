import { expect, test, type ElectronApplication } from '@playwright/test';
import { createServer } from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectChoice } from './antd-controls';
import { electron } from './launch';

test('跳过和恢复候选立即刷新匹配与校对进度，保存只写入保留的行', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cwb-import-review-'));
  const file = path.join(directory, '同批地址.csv');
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
  let app: ElectronApplication | undefined;
  try {
    await fs.writeFile(
      file,
      '类型,名称,地址\n访问入口,演示主入口,https://shared.example.invalid\n访问入口,演示备用入口,https://shared.example.invalid\n',
    );
    const env: Record<string, string> = { ...process.env, CLEVER_WORKBENCH_DATA_DIR: directory };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ args: ['.'], env });
    const page = await app.firstWindow();
    const endpoint = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/v1';
    await page.evaluate(async (endpoint) => {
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
    }, endpoint);
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, file);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.getByRole('menuitem', { name: '台账', exact: true }).click();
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
    const saved = await page.evaluate(async () => (await window.desktop.snapshot()).accessEntries);
    expect(saved.map((r) => r.addresses[0].url).sort()).toEqual([
      'https://existing.example.invalid',
      'https://shared.example.invalid',
    ]);
    expect(saved.find((r) => r.notes === '保留本行编辑')?.name).toBe('演示主入口');
  } finally {
    if (app) {
      await app
        .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach((w) => w.destroy()))
        .catch(() => {});
      await app.close();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(directory, { recursive: true, force: true });
  }
});
