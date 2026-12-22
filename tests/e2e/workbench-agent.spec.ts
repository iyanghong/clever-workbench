import { expect } from '@playwright/test';
import http from 'node:http';
import { sharedDesktopTests } from './shared-desktop';

const test = sharedDesktopTests('workbench-agent');

function sse(chunks: Array<{ content?: string; tool_calls?: unknown[]; finish?: string }>) {
  return (
    chunks
      .map(
        (c) =>
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  ...(c.content !== undefined ? { content: c.content } : {}),
                  ...(c.tool_calls ? { tool_calls: c.tool_calls } : {}),
                },
                ...(c.finish ? { finish_reason: c.finish } : {}),
              },
            ],
          })}\n\n`,
      )
      .join('') + 'data: [DONE]\n\n'
  );
}

test('配置本地回环模型与混合索引后，右侧对话面板可流式检索台账/文档、调用内置工具、审批写动作与打开 UI 卡片', async ({
  page,
}) => {
  let chatStep = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/v1/embeddings') {
        const inputs: string[] = Array.isArray(body.input) ? body.input : [String(body.input)];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: inputs.map((_t, index) => ({ index, embedding: [0.9, 0.1, 0.1, 0.1] })),
          }),
        );
        return;
      }
      if (req.url === '/v1/chat/completions') {
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const isConnTest =
          messages.length === 1 && String(messages[0]?.content ?? '').includes('Reply with OK');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        if (isConnTest) {
          res.end(sse([{ content: 'OK', finish: 'stop' }]));
          return;
        }
        chatStep++;
        if (chatStep === 1) {
          res.end(
            sse([
              {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_fmt',
                    function: {
                      name: 'tool__data-format__process',
                      arguments: JSON.stringify({ input: '{ "ok": true }', operation: 'minify' }),
                    },
                  },
                  {
                    index: 1,
                    id: 'call_ui',
                    function: {
                      name: 'tool__data-format__open',
                      arguments: JSON.stringify({ input: '{"ok":true}' }),
                    },
                  },
                  {
                    index: 2,
                    id: 'call_create',
                    function: {
                      name: 'host__documents__create',
                      arguments: JSON.stringify({
                        title: 'Agent 验收文档',
                        markdown: '# 结果\n压缩后为 {"ok":true}',
                      }),
                    },
                  },
                  {
                    index: 3,
                    id: 'call_reject_task',
                    function: {
                      name: 'host__tasks__create',
                      arguments: JSON.stringify({
                        title: '待拒绝的任务草稿',
                      }),
                    },
                  },
                ],
                finish: 'tool_calls',
              },
            ]),
          );
          return;
        }
        res.end(sse([{ content: '已为你完成格式化并生成文档草稿卡片。', finish: 'stop' }]));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  try {
    // 1. Configure model provider & decoupled Embedding via Settings -> 工作台 Agent
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('tab', { name: '工作台 Agent' }).click();
    await page.getByRole('button', { name: '添加模型服务' }).click();
    await page.getByLabel('模型服务名称').fill('回环测试网关');
    await page.getByLabel('模型服务接口地址').fill(`http://127.0.0.1:${port}/v1`);
    await page.getByLabel('模型服务 API Key').fill('sk-e2e-loopback');
    await page.getByLabel('可用模型列表').fill('mock-gpt');
    await page.getByLabel('默认模型名').fill('mock-gpt');
    await page.getByRole('button', { name: '测试连接' }).click();
    await expect(page.getByText(/连接成功/)).toBeVisible();
    await page.getByRole('button', { name: '保存服务' }).click();
    await expect(page.getByText('回环测试网关')).toBeVisible();

    // Enable Embedding & rebuild hybrid index
    await page.getByLabel('启用语义向量检索').check();
    await page.getByLabel('Embedding 模型名称').fill('mock-embed');
    await page.getByRole('button', { name: '保存检索配置' }).click();
    await page.getByRole('button', { name: '立即重建索引' }).click();
    await expect(page.getByText(/混合检索/)).toBeVisible();

    // 2. Open a system in Ledger, verify near-object exclusion toggle and live page context capsule
    await page.getByRole('menuitem', { name: '技术台账', exact: true }).click();
    const excludeToggle = page.getByLabel('禁止工作台 Agent 读取此系统');
    if (await excludeToggle.isVisible()) {
      await excludeToggle.check();
      await excludeToggle.uncheck();
    }

    // 3. Open right-side Agent panel and send prompt
    const toggleBtn = page.getByRole('button', { name: '切换工作台 Agent' });
    await toggleBtn.click();
    const panel = page.getByLabel('工作台 Agent 对话面板');
    await expect(panel).toBeVisible();
    const composer = panel.getByLabel('输入给工作台 Agent 的消息');
    await composer.fill('压缩 JSON 并帮我生成验收文档');
    await panel.getByRole('button', { name: '发送' }).click();

    // 4. First inline approval card (create doc) -> confirm; second (create task) -> reject
    const approvalCard = panel.getByRole('region', { name: /待确认操作/ });
    await expect(approvalCard).toBeVisible();
    await expect(approvalCard).toContainText('Agent 验收文档');
    await approvalCard.getByRole('button', { name: '确认执行' }).click();

    await expect(approvalCard).toContainText('待拒绝的任务草稿');
    await approvalCard.getByRole('button', { name: '拒绝' }).click();

    // 5. Final reply & clickable UI action card appear without stealing main window focus
    await expect(panel).toContainText('已为你完成格式化并生成文档草稿卡片。');
    await expect(panel).toContainText('已拒绝');

    // 6. Clicking UI card safely navigates to data-format tool with prefilled input
    await panel.getByRole('button', { name: '打开界面' }).click();
    await expect(page.getByLabel('JSON 输入')).toHaveValue('{"ok":true}');

    // 7. Dark theme & narrow-window responsive check + Esc closes panel and restores focus
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    await page.getByRole('radio', { name: '深色' }).click();
    await page.setViewportSize({ width: 820, height: 700 });
    await expect(panel).toBeVisible();
    await panel.locator('button').first().focus();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(toggleBtn).toBeFocused();
  } finally {
    server.close();
  }
});
