import { expect } from '@playwright/test';
import http from 'node:http';
import { selectChoice } from './antd-controls';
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

test('配置模型、混合索引、重排与工作偏好后，贯通工具审批、受控修订 Diff 撤销、白名单引用跳转、@挂载与知识体检', async ({
  page,
}) => {
  let chatStep = 0;
  let capturedDocId = '';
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
      if (req.url === '/v1/rerank') {
        const docs: string[] = Array.isArray(body.documents) ? body.documents : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            results: docs.map((_d, index) => ({ index, relevance_score: 0.95 - index * 0.05 })),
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
          // Turn 1: builtin tool + UI card + create doc (confirm) + create task (reject)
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
                        markdown:
                          '# 一、结论\nUPDATE top_employee SET islock = 1;\n\n# 二、验证步骤\n先查后改。',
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
        if (chatStep === 2) {
          // Capture created doc ID from tool response
          const createToolMsg = messages.find((m: any) => m.tool_call_id === 'call_create');
          if (createToolMsg) {
            try {
              const parsed = JSON.parse(String(createToolMsg.content).split('\n[')[0]);
              if (parsed?.id) capturedDocId = String(parsed.id);
            } catch {}
          }
          res.end(
            sse([
              {
                content:
                  '**完成**：已生成文档并压缩 JSON：\n\n```sql\nSELECT islock FROM top_employee;\n```\n\n| 项目 | 状态 |\n| --- | --- |\n| 文档 | 已创建 |',
                finish: 'stop',
              },
            ]),
          );
          return;
        }
        if (chatStep === 3) {
          // Turn 2: search + controlled doc patch (Diff preview + single-step undo)
          res.end(
            sse([
              {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_search_doc',
                    function: {
                      name: 'host__knowledge__search',
                      arguments: JSON.stringify({ query: 'Agent 验收文档', kind: 'document' }),
                    },
                  },
                  {
                    index: 1,
                    id: 'call_patch_doc',
                    function: {
                      name: 'host__documents__patch',
                      arguments: JSON.stringify({
                        id: capturedDocId,
                        mode: 'replace_snippet',
                        oldSnippet: 'SET islock = 1',
                        newContent: 'SET islock = 0',
                        reason: '修正解锁字段',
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
        res.end(
          sse([
            {
              content:
                '已按 **Diff 审批** 修正语句，详见 [[ref:1#二、验证步骤]]（伪造引用 [[ref:99]] 不可点）。',
              finish: 'stop',
            },
          ]),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  try {
    // 1. Configure model provider, decoupled Embedding, Reranker & Agent work preferences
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

    const grant = page.getByRole('checkbox', { name: '允许工作台 Agent 访问整个空间' });
    await grant.click();
    await expect(grant).toBeChecked();
    // Enable Embedding & rebuild hybrid index
    await page.getByLabel('启用向量语义索引').click();
    await selectChoice(page.getByRole('combobox', { name: '选择 Embedding 模型服务' }), {
      label: '回环测试网关',
    });
    await page.getByLabel('Embedding 模型名称').fill('mock-embed');
    await page.getByRole('button', { name: '保存向量配置' }).click();
    await page.getByRole('button', { name: '重建索引' }).click();
    await expect(page.getByText('混合检索已就绪')).toBeVisible();

    // Configure optional Reranker (loopback, no vector rebuild)
    await page.locator('.agent-rerank-details summary').click();
    await page.getByLabel('启用候选结果重排').click();
    await selectChoice(page.getByRole('combobox', { name: '选择重排模型服务' }), {
      label: '回环测试网关',
    });
    await page.getByLabel('重排模型名称').fill('mock-reranker');
    await page.getByRole('button', { name: '测试重排' }).click();
    await expect(page.getByText(/重排测试成功/)).toBeVisible();
    await page.getByRole('button', { name: '保存重排配置' }).click();

    // Save Agent work preferences + add & inline-edit a convention item
    await page.getByLabel('Agent 回答守则').fill('回答先给结论与风险提醒。');
    await page.getByRole('button', { name: '保存回答守则' }).click();
    await expect(page.getByText('Agent 回答守则已保存。')).toBeVisible();
    await page.getByLabel('新增常用约定内容').fill('数运指数字运营');
    await page.getByRole('button', { name: '添加', exact: true }).click();
    await expect(page.getByText('数运指数字运营')).toBeVisible();
    await page.getByRole('button', { name: '编辑常用约定 数运指数字运营' }).click();
    await page.getByLabel('编辑约定内容').fill('「数运」指数字运营系统');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('「数运」指数字运营系统')).toBeVisible();

    // 2. Open right-side Agent panel and verify Turn 1 (rich Markdown, copy code, UI card, approve/reject)
    const toggleBtn = page.getByRole('button', { name: '切换工作台 Agent' });
    await toggleBtn.click();
    const panel = page.getByLabel('工作台 Agent 对话面板');
    await expect(panel).toBeVisible();
    const composer = panel.getByLabel('输入给工作台 Agent 的消息');
    await composer.fill('压缩 JSON 并帮我生成验收文档');
    await panel.getByRole('button', { name: '发送' }).click();

    const approvalCards = panel.getByRole('region', { name: /待确认操作/ });
    await expect(approvalCards.first()).toBeVisible();
    await expect(approvalCards.first()).toContainText('Agent 验收文档');
    await approvalCards.first().getByRole('button', { name: '确认执行' }).click();

    await expect(approvalCards.nth(1)).toBeVisible();
    await expect(approvalCards.nth(1)).toContainText('待拒绝的任务草稿');
    await approvalCards.nth(1).getByRole('button', { name: '拒绝' }).click();

    // Rich Markdown renders bold, table, and code block with copy button
    await expect(panel.locator('.agent-md strong', { hasText: '完成' })).toBeVisible();
    await expect(panel.locator('.agent-md table')).toBeVisible();
    await expect(panel.getByRole('button', { name: '复制代码' })).toBeVisible();
    await expect(panel).toContainText('已拒绝');

    // 3. Turn 2: @ mount newly created doc, lock scope, verify Diff approval card, undo, and verified citation jump!
    await panel.getByRole('button', { name: '挂载上下文对象' }).click();
    await panel.getByRole('option', { name: /Agent 验收文档/ }).click();
    await panel.getByRole('button', { name: '关闭挂载选择器' }).click();
    await panel.getByRole('button', { name: /切换为仅限所选锁定/ }).click();

    await composer.fill('修正验收文档里的 SQL');
    await panel.getByRole('button', { name: '发送' }).click();

    const diffCard = approvalCards.nth(2);
    await expect(diffCard).toBeVisible();
    await expect(diffCard.locator('.agent-diff-line.del')).toContainText('SET islock = 1');
    await expect(diffCard.locator('.agent-diff-line.add')).toContainText('SET islock = 0');
    await diffCard.getByRole('button', { name: '确认执行' }).click();

    // Verified section citation pill appears (`[[ref:1#二、验证步骤]]`) & hallucinated [[ref:99]] is NOT a button; single-step undo works!
    const sectionPill = panel
      .locator('.agent-citation-pill', { hasText: /Agent 验收文档.*二、验证步骤/ })
      .first();
    await expect(sectionPill).toBeVisible();
    await expect(panel.locator('.agent-citation-pill', { hasText: '99' })).toHaveCount(0);
    await expect(panel.locator('.agent-sources-drawer')).toBeVisible();
    await panel.locator('.agent-sources-drawer summary').click();
    await expect(
      panel.getByRole('button', { name: '为文档 Agent 验收文档 生成修订建议' }),
    ).toBeVisible();

    await diffCard.getByRole('button', { name: '撤销此次修订' }).click();
    await expect(diffCard).toContainText('已撤销此次修订');

    // Clicking verified section citation navigates to the document page and exposes DocumentAgentMenu!
    await sectionPill.click();
    const docAgentTrigger = page.getByRole('button', { name: '向工作台 Agent 询问当前文档' });
    await expect(docAgentTrigger).toBeVisible();
    await docAgentTrigger.click();
    await page.getByRole('menuitem', { name: '提炼大纲与关键要点' }).click();
    await expect(composer).toHaveValue(/提炼核心结论/);
    await expect(panel.getByRole('button', { name: '切换为优先聚焦' })).toBeVisible();

    // 4. Open local zero-Token knowledge audit drawer inside AgentPanel
    await panel.getByRole('button', { name: '打开知识库体检' }).click();
    await expect(panel.getByRole('region', { name: '知识库体检', exact: true })).toBeVisible();
    await expect(panel.getByRole('region', { name: '知识库体检', exact: true })).toContainText(
      '本地扫描（零 Token）',
    );
    await panel.getByRole('button', { name: '关闭知识体检' }).click();

    // 5. Clicking UI card safely navigates to data-format tool with prefilled input
    await panel.getByRole('button', { name: '打开界面' }).first().click();
    await expect(page.getByLabel('JSON 输入')).toHaveValue('{"ok":true}');

    // 6. Dark theme & narrow-window responsive check + Esc closes panel and restores focus
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    const dark = page.getByRole('radio', { name: '深色', exact: true });
    await dark.locator('..').click();
    await expect(dark).toBeChecked();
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
