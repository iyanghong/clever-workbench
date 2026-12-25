import { expect } from '@playwright/test';
import path from 'node:path';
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
  app,
  page,
}) => {
  let lastPrompt = '';
  let externalPrompt = '',
    externalOutput = '';
  let externalSent = false;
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
        lastPrompt = String(messages.at(-1)?.content);
        if (messages.at(-1)?.role === 'user' && lastPrompt.includes('请分析测试文本')) {
          externalPrompt = lastPrompt;
          const ref = lastPrompt.match(/"\$ref":"([^"]+)"/)?.[1];
          externalSent = true;
          res.end(
            sse([
              {
                tool_calls: [
                  {
                    index: 0,
                    id: 'external-match',
                    function: {
                      name: 'tool__regex-tester__match',
                      arguments: JSON.stringify({ text: { $ref: ref }, pattern: 'ERROR' }),
                    },
                  },
                  {
                    index: 1,
                    id: 'external-apply',
                    function: {
                      name: 'tool__regex-tester__open',
                      arguments: JSON.stringify({ pattern: 'ERROR', text: 'ERROR demo' }),
                    },
                  },
                ],
                finish: 'tool_calls',
              },
            ]),
          );
          return;
        }
        if (externalSent && messages.at(-1)?.role === 'tool') {
          externalOutput = String(
            messages.find((m: any) => m.tool_call_id === 'external-match')?.content,
          );
          res.end(sse([{ content: '正则动作已完成。' }]));
          return;
        }
        if (lastPrompt.includes('测试交互提问')) {
          res.end(
            sse([
              {
                content: '请确认交付细节。',
                tool_calls: [
                  {
                    index: 0,
                    id: 'ask_demo',
                    function: {
                      name: 'agent__ask_user',
                      arguments: JSON.stringify({
                        questions: [
                          {
                            type: 'single_select',
                            title: '交付形式',
                            options: [
                              {
                                label: '排查笔记',
                                recommended: true,
                                description: '保留结论和依据',
                              },
                              { label: '任务清单' },
                            ],
                          },
                          {
                            type: 'multi_select',
                            title: '适用环境',
                            options: [{ label: '测试环境' }, { label: '生产环境' }],
                          },
                          {
                            type: 'text',
                            input: 'date',
                            title: '预计交付日期',
                            suggestions: ['本周五', '待定'],
                          },
                          { type: 'textarea', title: '其他说明', required: false },
                        ],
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
        if (messages.at(-1)?.tool_call_id === 'ask_demo') {
          res.end(sse([{ content: '已按交付偏好继续处理。' }]));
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
    await expect(page.locator('strong').filter({ hasText: '回环测试网关' })).toBeVisible();

    await page.getByRole('button', { name: '新增快捷指令' }).click();
    const cmd = page.getByRole('dialog', { name: '编辑快捷指令' });
    await cmd.getByLabel('触发词').fill('/ticket');
    await cmd.getByLabel('名称', { exact: true }).fill('整理工单');
    await cmd.getByLabel('提示词模板').fill('整理本次工单进度');
    await cmd.getByRole('button', { name: '保存指令' }).click();
    await expect(page.getByText('/ticket · 整理工单')).toBeVisible();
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
    const resize = panel.getByRole('separator', { name: '调整对话宽度' });
    await resize.press('ArrowLeft');
    await expect.poll(() => panel.evaluate((e) => e.clientWidth)).toBeGreaterThan(430);
    const edge = await resize.boundingBox();
    await page.mouse.move(edge!.x + 3, edge!.y + 55);
    await page.mouse.down();
    await page.mouse.move(edge!.x - 65, edge!.y + 55);
    await page.mouse.up();
    await expect.poll(() => panel.evaluate((e) => e.clientWidth)).toBeGreaterThan(480);
    await composer.fill('/tick');
    await composer.press('Enter');
    await expect(composer).toHaveValue(/整理本次工单/);
    await composer.fill('压缩 JSON 并帮我生成验收文档');
    await panel.getByRole('button', { name: '发送' }).click();

    const approvalCards = panel.getByRole('region', { name: /待确认操作/ });
    await expect(approvalCards.first()).toBeVisible();
    await expect(approvalCards.first()).toContainText('Agent 验收文档');
    await expect(panel.getByRole('button', { name: '确认所选' })).toBeVisible();
    await page.screenshot({ animations: 'disabled', path: test.info().outputPath('approval.png') });
    await expect(approvalCards.nth(1)).toContainText('待拒绝的任务草稿');
    await approvalCards.first().getByRole('button', { name: '微调内容' }).click();
    await expect(approvalCards.first().getByRole('button', { name: '收起编辑' })).toBeVisible();
    await approvalCards.first().getByLabel('标题', { exact: true }).fill('Agent 验收文档 · 已核对');
    await expect(approvalCards.first().getByText(/对象：.*已核对/)).toBeVisible();
    await approvalCards.nth(1).getByLabel('选中此项').uncheck();
    await panel.getByRole('button', { name: '确认所选' }).click();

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
      panel.getByRole('button', { name: /为文档 Agent 验收文档.*生成修订建议/ }),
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

    await expect(panel.getByRole('button', { name: '应用到当前工具' }).first()).toBeVisible();
    await page.getByLabel('JSON 输入').fill('{"changed":true}');
    await panel.getByRole('button', { name: '应用到当前工具' }).first().click();
    await expect(page.getByLabel('JSON 输入')).toHaveValue('{"ok":true}');
    await page.getByRole('button', { name: '交给 Agent', exact: true }).click();
    await expect(composer).toHaveValue(/当前输入/);
    await composer.fill('/');
    await expect(panel.getByRole('listbox', { name: '快捷指令' })).toBeVisible();
    await composer.press('ArrowDown');
    await composer.press('Enter');
    await expect(composer).toHaveValue(/整理可复用/);
    await panel.getByRole('button', { name: '宽屏', exact: true }).click();
    await expect(panel.getByRole('button', { name: '还原', exact: true })).toBeVisible();
    await panel.getByRole('button', { name: /当前工具 · 数据格式助手/ }).click();
    // Exercise the paste handler with a synthetic screenshot, without reading a system clipboard.
    await composer.evaluate((element) => {
      const data = new DataTransfer();
      const png = Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+qX3sAAAAASUVORK5CYII=',
        ),
        (s) => s.charCodeAt(0),
      );
      data.items.add(new File([png], '截图.png', { type: 'image/png' }));
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await expect(panel.getByRole('img', { name: '截图.png' })).toBeVisible();
    await expect(panel).toContainText('当前模型不支持视觉');
    await expect(panel.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
    await panel.getByRole('button', { name: '移除', exact: true }).click();
    await expect(panel.getByRole('img', { name: '截图.png' })).toHaveCount(0);
    await panel.getByLabel('选择临时附件').setInputFiles({
      name: 'service.log',
      mimeType: 'text/plain',
      buffer: Buffer.from('password=test-example'),
    });
    await expect(panel.getByText(/附件疑似含有敏感凭据/)).toBeVisible();
    await panel.getByRole('button', { name: '移除', exact: true }).click();
    await panel.getByLabel('选择临时附件').setInputFiles({
      name: 'test.log',
      mimeType: 'text/plain',
      buffer: Buffer.from('log-check-123'),
    });
    await expect(panel.getByText(/test.log ·/)).toBeVisible();
    await composer.fill('测试交互提问');
    await composer.press('Enter');
    const ask = page.getByRole('dialog', { name: '请补充信息' });
    await expect(ask).toBeVisible();
    expect(lastPrompt).not.toContain('当前工具输入摘要');
    expect(lastPrompt).toContain('log-check-123');
    await ask.getByRole('button', { name: '提交回答' }).hover();
    await page.screenshot({
      animations: 'disabled',
      path: test.info().outputPath('questions.png'),
    });
    await ask.getByRole('button', { name: '提交回答' }).click();
    await expect(ask).toContainText('请填写第 1 题');
    await ask.getByText('排查笔记', { exact: false }).first().click();
    await ask.getByText('测试环境', { exact: true }).click();
    await ask.getByRole('button', { name: '本周五' }).click();
    await ask.getByLabel('其他说明').fill('优先说明回滚步骤');
    await page.screenshot({ animations: 'disabled', path: test.info().outputPath('ask.png') });
    await page.keyboard.press('Escape');
    await expect(ask).toBeHidden();
    await panel.getByRole('button', { name: '继续填写' }).click();
    await expect(ask.getByLabel('其他说明')).toHaveValue('优先说明回滚步骤');
    await expect(ask.getByLabel('预计交付日期')).toHaveValue('本周五');
    await ask.getByRole('button', { name: '提交回答' }).click();
    await expect(panel).toContainText('已按交付偏好继续处理');
    await expect(panel).toContainText('已回答 · 4 题');
    await panel.getByRole('button', { name: '还原', exact: true }).click();
    await app.evaluate(({ dialog }, filename) => {
      const choose = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = choose;
        return { canceled: false, filePaths: [filename] };
      };
    }, path.resolve('marketplace/packages/regex-tester-1.1.0.cwbtool'));
    await page.evaluate(async () => {
      const api = window.desktop.marketplace;
      const preview = await api.prepareImport();
      if (!preview) throw Error('没有导入预览');
      await api.install(preview.token, ['regex-tester']);
      await window.desktop.agent.updateSettings({
        actionGrants: { 'tool.regex-tester.open': 'read', 'tool.regex-tester.match': 'read' },
      });
      await window.desktop.actions.invoke('tool.regex-tester.open', {
        pattern: 'test',
        text: 'sample',
      });
    });
    const frame = page.frameLocator('iframe[title="正则调试器"]');
    const textArea = frame.getByLabel('测试文本');
    await expect(textArea).toHaveValue('sample');
    await textArea.fill('keep-until-applied');
    const timeOrigin = await textArea.evaluate(() => performance.timeOrigin);
    await expect(panel.getByRole('button', { name: /当前工具 · 正则调试器/ })).toBeVisible();
    await panel.getByLabel('选择临时附件').setInputFiles({
      name: 'sample.log',
      mimeType: 'text/plain',
      buffer: Buffer.from('ERROR: 测试'),
    });
    await expect(panel.getByText(/sample.log ·/)).toBeVisible();
    await composer.fill('请分析测试文本');
    await composer.press('Enter');
    await expect(panel).toContainText('正则动作已完成');
    expect(externalPrompt).toContain('keep-until-applied');
    expect(externalOutput).toContain('ERROR');
    await expect(textArea).toHaveValue('keep-until-applied');
    await panel.getByRole('button', { name: '应用到当前工具' }).last().click();
    await expect(textArea).toHaveValue('ERROR demo');
    expect(await textArea.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
    await page.screenshot({
      animations: 'disabled',
      path: test.info().outputPath('tool-apply.png'),
    });

    // 6. Dark theme & narrow-window responsive check + Esc closes panel and restores focus
    await page.getByRole('menuitem', { name: '设置', exact: true }).click();
    const dark = page.getByRole('radio', { name: '深色', exact: true });
    await dark.locator('..').click();
    await expect(dark).toBeChecked();
    for (const name of ['减少透明度', '增强对比', '减少动态效果'])
      await page.getByRole('switch', { name, exact: true }).check();
    for (const key of ['high-contrast', 'reduce-motion', 'reduce-transparency'])
      await expect(page.locator('html')).toHaveAttribute('data-' + key, 'true');
    await page.setViewportSize({ width: 820, height: 700 });
    await expect(panel.getByText('已回答 · 4 题')).toBeVisible();
    await panel.getByText('已回答 · 4 题').click();
    await expect(panel.getByText('优先说明回滚步骤', { exact: true })).toBeInViewport();
    await expect(panel).toBeVisible();
    await page.screenshot({
      animations: 'disabled',
      path: test.info().outputPath('narrow-dark.png'),
    });
    await panel.locator('button').first().focus();
    await page.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(toggleBtn).toBeFocused();
  } finally {
    server.close();
  }
});

test('隔离钥匙串中的 MCP 服务可在已有对话框后排队，在后台唤起写入审批并安全撤销', async ({
  app,
  page,
}) => {
  test.skip(process.env.CWB_E2E_MODE !== 'isolated', '只操作虚拟桌面、虚拟剪贴板与隔离钥匙串。');
  await page.getByRole('menuitem', { name: '设置', exact: true }).click();
  await page.getByRole('tab', { name: '工作台 Agent' }).click();
  await page.getByRole('switch', { name: '允许 MCP 请求写入' }).click();
  await page.getByRole('button', { name: '开启本机服务' }).click();
  const stop = page.getByRole('button', { name: '立即停用', exact: true });
  await expect(stop).toBeVisible();
  await page.getByRole('button', { name: '复制 stdio 配置' }).click();
  await page.getByRole('button', { name: '确认复制' }).click();
  await expect(page.getByText('已复制配置。')).toBeVisible();
  const token = await app.evaluate(
    async ({ clipboard }) =>
      JSON.parse(await clipboard.readText()).mcpServers['clever-workbench'].env.CWB_MCP_TOKEN,
  );
  const request = async (id: number) =>
    fetch('http://127.0.0.1:37621/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'host.tasks.create', arguments: { title: '客户端任务 ' + id } },
      }),
    })
      .then((r) => r.json())
      .catch(() => null);
  await page.getByRole('button', { name: '新增快捷指令' }).click();
  const original = page.getByRole('dialog', { name: '编辑快捷指令' });
  await expect(original).toBeVisible();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  const a = request(1);
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()))
    .toBe(true);
  await expect(original).toBeVisible();
  const dialog = page.getByRole('dialog', { name: /来自本机 MCP 客户端/ });
  await expect(dialog).toBeHidden();
  const b = request(2);
  await page.keyboard.press('Escape');
  await expect(dialog).toContainText('客户端任务 1');
  await dialog.getByRole('button', { name: '拒绝' }).hover();
  await page.screenshot({ animations: 'disabled', path: test.info().outputPath('mcp.png') });
  await dialog.getByRole('button', { name: '拒绝' }).click();
  expect((await a)?.result?.isError).toBe(true);
  await expect(dialog).toContainText('客户端任务 2');
  await dialog.getByRole('button', { name: '确认执行' }).click();
  expect((await b)?.result?.isError).toBeFalsy();
  const titles = await page.evaluate(async () =>
    (await window.desktop.snapshot()).tasks.map((t) => t.title),
  );
  expect(titles).toContain('客户端任务 2');
  expect(titles).not.toContain('客户端任务 1');
  await stop.click();
  await expect(stop).toBeHidden();
});
