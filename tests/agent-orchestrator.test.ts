import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../electron/store';
import { Vault } from '../electron/vault';
import { ActionBroker, ActionRegistry } from '../electron/marketplace/actions';
import { ActionUI } from '../electron/marketplace/action-ui';
import { HostActions } from '../electron/marketplace/host-actions';
import { ToolRepository } from '../electron/marketplace/repository';
import { inspectToolPackage } from '../electron/marketplace/package';
import { loadMarkdown } from '../src/shared/markdown';
import type { ActionMessage } from '../src/marketplace-types';
import type { AgentEvent } from '../src/agent-types';
import { AgentService } from '../electron/agent/service';
import { toolFixture } from './tool-package-fixture';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function sseOpenAI(chunks: Array<{ content?: string; tool_calls?: unknown[]; finish?: string }>) {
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

async function createHarness(options?: {
  mcpDevice?: import('../electron/agent/mcp').Device;
  manual?: boolean;
  scriptedBodies?: Array<string | ((body: any) => string)>;
  orchestratorOptions?: ConstructorParameters<typeof AgentService>[0]['orchestratorOptions'];
  externalExec?: (action: any, input: any, ctx: any) => Promise<unknown>;
  headlessTimeoutMs?: number;
  customFetch?: typeof fetch;
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-orch-'));
  const store = new Store(dir);
  const vault = new Vault(store);
  await vault.initialize('test-master-pass');
  const registry = new ActionRegistry();
  const imports = new LocalLedgerImports(store, vault, '');
  cleanup.push(() => imports.dispose());
  const repo = new ToolRepository(store);
  const globalUiMessages: ActionMessage[] = [];
  const ui = new ActionUI((msg) => {
    globalUiMessages.push(msg);
    if (msg.kind === 'navigate') ui.respond(msg.token, true);
    if (msg.kind === 'confirm' && !options?.manual) ui.respond(msg.token, false);
  });
  const hostActions = new HostActions(store, registry, ui, async (md) => loadMarkdown(md).content);
  const broker = new ActionBroker({
    registry,
    generation: () => store.generation,
    guard: (gen) => {
      if (gen !== store.generation) throw Error('代次已变化');
    },
    open: (action, input, ctx) => ui.open(action, input, ctx),
    host: (action, input, ctx) => hostActions.execute(action, input, ctx),
    external: (action, input, ctx) =>
      options?.externalExec
        ? options.externalExec(action, input, ctx)
        : Promise.resolve({ echo: action.id, input }),
    headlessTimeoutMs: options?.headlessTimeoutMs,
  });

  const events: AgentEvent[] = [];
  const seenRequests: any[] = [];
  let callIndex = 0;
  const scripted = options?.scriptedBodies ?? [];
  const sendFetch: typeof fetch =
    options?.customFetch ??
    (async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}'));
      seenRequests.push(parsed);
      const entry = scripted[callIndex++] ?? sseOpenAI([{ content: '完成。', finish: 'stop' }]);
      const text = typeof entry === 'function' ? entry(parsed) : entry;
      return new Response(text, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    });

  const agent = new AgentService({
    mcpDevice: options?.mcpDevice,
    imports: () => imports,
    store,
    vault,
    registry,
    broker,
    ui,
    hostActions,
    getGuidance: async () => null,
    sendFetch,
    onEvent: (e) => events.push(e),
    orchestratorOptions: options?.orchestratorOptions,
  });

  cleanup.push(() => {
    agent.dispose();
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await agent.updateSettings({ authorizedSpaces: { [store.knowledge.spaces.get().id]: 'all' } });
  const provider = await agent.saveProvider({
    name: '测试网关',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:18080/v1',
    models: ['gpt-test'],
    defaultModel: 'gpt-test',
    apiKey: 'sk-test-key',
    contextWindow: 16_000,
  });

  return {
    dir,
    store,
    vault,
    registry,
    repo,
    ui,
    broker,
    agent,
    provider,
    events,
    seenRequests,
    globalUiMessages,
    imports,
  };
}

test('多轮流式对话、代次本机持久化、会话搜索/重命名/清理与云端外发告知拦截', async () => {
  const { agent, dir, seenRequests } = await createHarness({
    scriptedBodies: [sseOpenAI([{ content: '第一句，' }, { content: '第二句。', finish: 'stop' }])],
  });

  // Remote cloud provider without consent is blocked until confirmed
  const cloud = await agent.saveProvider({
    name: '远端云服务',
    protocol: 'openai-compatible',
    baseUrl: 'https://cloud.example.invalid/v1',
    models: ['gpt-cloud'],
    defaultModel: 'gpt-cloud',
    apiKey: 'sk-cloud',
  });
  const cloudSession = await agent.createSession({ providerId: cloud.id, model: 'gpt-cloud' });
  await expect(agent.sendMessage({ sessionId: cloudSession.id, content: '你好' })).rejects.toThrow(
    /外发告知/,
  );
  await agent.confirmProviderConsent(cloud.id);

  // Local loopback session streams and persists
  const session = await agent.createSession();
  const after = await agent.sendMessage({ sessionId: session.id, content: '帮我查一下状态' });
  expect(after.title).toContain('帮我查一下状态');
  expect(after.messages).toHaveLength(2);
  expect(after.messages[1].content).toBe('第一句，第二句。');
  expect(after.messages[1].status).toBe('completed');
  const systemMsg = seenRequests[0]?.messages?.[0]?.content ?? '';
  expect(systemMsg).toContain('当前本机时间：');
  expect(systemMsg).toContain('当前月份 ');

  // Search, rename, delete, clear
  await agent.renameSession(session.id, '线上故障复盘');
  expect((await agent.listSessions('故障')).map((s) => s.id)).toEqual([session.id]);
  expect(fs.existsSync(path.join(dir, 'vaults'))).toBe(true);

  await agent.deleteSession(cloudSession.id);
  expect(await agent.listSessions()).toHaveLength(1);
  await agent.clearSessions();
  expect(await agent.listSessions()).toEqual([]);
});

test('动作总线全链校权防提权：新装外部工具默认关闭，已授权工具不能代 Agent 转调未授权工具，zip-text 被拒绝', async () => {
  const { registry, repo, broker, agent } = await createHarness({
    externalExec: async (action, input, ctx) => {
      if (action.id === 'tool.relay-a.forward') {
        return ctx.invoke(String(input.target), input.payload ?? {});
      }
      return { from: action.id };
    },
  });

  const pkgA = await inspectToolPackage(
    await toolFixture(
      {
        id: 'relay-a',
        name: '中转工具A',
        permissions: ['tools:invoke'],
        actions: [
          {
            name: 'forward',
            title: '转发',
            description: '转发调用',
            mode: 'headless',
            effect: 'read',
            inputSchema: { type: 'object' },
          },
        ],
      },
      '<p>A</p>',
      [['dist/actions.js', 'export default {}']],
    ),
  );
  const pkgB = await inspectToolPackage(
    await toolFixture(
      {
        id: 'secret-b',
        name: '未授权工具B',
        permissions: [],
        actions: [
          {
            name: 'run',
            title: '运行B',
            description: '运行B',
            mode: 'headless',
            effect: 'read',
            inputSchema: { type: 'object' },
          },
        ],
      },
      '<p>B</p>',
      [['dist/actions.js', 'export default {}']],
    ),
  );
  await repo.install(pkgA);
  await repo.install(pkgB);
  registry.replaceTools(repo.installed());

  const agentCaller = broker.agentCaller('workbench-chat');
  // Newly installed tools are default-denied
  expect(broker.list(agentCaller).some((a) => a.providerId === 'relay-a')).toBe(false);
  expect(broker.list(agentCaller).some((a) => a.providerId === 'secret-b')).toBe(false);
  await expect(broker.invoke(agentCaller, 'tool.relay-a.forward', {})).rejects.toThrow(/权限/);

  // Grant relay-a only; relay-a MUST NOT smuggle calls into unapproved secret-b!
  await agent.updateSettings({ allowedExternalTools: ['relay-a'] });
  expect(broker.list(agentCaller).some((a) => a.providerId === 'relay-a')).toBe(true);
  await expect(
    broker.invoke(agentCaller, 'tool.relay-a.forward', { target: 'tool.secret-b.run' }),
  ).rejects.toThrow(/权限/);

  await agent.updateSettings({
    allowedExternalTools: [],
    actionGrants: { 'tool.relay-a.forward': 'read', 'tool.secret-b.run': 'write' },
  });
  expect(broker.list(agentCaller).some((a) => a.providerId === 'secret-b')).toBe(false);
  await expect(
    broker.invoke(agentCaller, 'tool.relay-a.forward', { target: 'tool.secret-b.run' }),
  ).rejects.toThrow(/权限/);
  await agent.updateSettings({
    actionGrants: { 'tool.relay-a.forward': 'read', 'tool.secret-b.run': 'read' },
  });
  expect(
    await broker.invoke(agentCaller, 'tool.relay-a.forward', { target: 'tool.secret-b.run' }),
  ).toEqual({ from: 'tool.secret-b.run' });
  await agent.updateSettings({ actionGrants: {} });
  // Once secret-b is explicitly granted too, forwarding succeeds
  await agent.updateSettings({ allowedExternalTools: ['relay-a', 'secret-b'] });
  await expect(
    broker.invoke(agentCaller, 'tool.relay-a.forward', { target: 'tool.secret-b.run' }),
  ).resolves.toEqual({ from: 'tool.secret-b.run' });

  // Builtin zip-text is never exposed to Agent
  await expect(broker.invoke(agentCaller, 'tool.zip-text.open', {})).rejects.toThrow(/不存在/);

  // Uninstalling external tool prunes allowedExternalTools
  agent.onExternalToolUninstalled('secret-b');
  expect((await agent.state()).settings.allowedExternalTools).toEqual(['relay-a']);
});

test('阈值自适应工具发现（超过阈值切按需发现）、内置工具执行与单轮步数上限暂停/续跑', async () => {
  const { agent, seenRequests } = await createHarness({
    // Force adaptive mode with a low threshold so 20+ existing actions exceed it
    orchestratorOptions: { directToolThreshold: 5 },
    scriptedBodies: [
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'call_discover',
              function: {
                name: 'agent__actions__discover',
                arguments: JSON.stringify({ providerId: 'data-format' }),
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'call_invoke',
              function: {
                name: 'agent__actions__invoke',
                arguments: JSON.stringify({
                  actionId: 'tool.data-format.process',
                  input: { input: '{"a":1}', operation: 'minify' },
                }),
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      // Next call exceeds maxSteps=2 -> should pause!
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'call_third',
              function: {
                name: 'agent__actions__discover',
                arguments: JSON.stringify({ providerId: 'time-cron' }),
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      // After continueTurn(), finish cleanly
      sseOpenAI([{ content: '已继续完成，压缩结果是 {"a":1}。', finish: 'stop' }]),
    ],
  });

  await agent.updateSettings({ maxSteps: 2 });
  const session = await agent.createSession();
  const paused = await agent.sendMessage({ sessionId: session.id, content: '帮我压缩 JSON' });

  // First request exposed adaptive meta tools instead of dumping every tool schema
  const toolNames = seenRequests[0].tools.map((t: any) => t.function.name);
  expect(toolNames).toContain('agent__actions__discover');
  expect(toolNames).toContain('agent__actions__invoke');
  expect(toolNames).not.toContain('tool__data-format__process');

  const assistant = paused.messages[1];
  expect(assistant.status).toBe('paused_max_steps');
  expect(assistant.toolCalls?.[1]).toMatchObject({
    actionId: 'tool.data-format.process',
    status: 'completed',
    output: '{"a":1}',
  });

  const resumed = await agent.continueTurn(session.id);
  expect(resumed.messages.at(-1)?.status).toBe('completed');
  expect(resumed.messages.at(-1)?.content).toContain('{"a":1}');
});

test('对话内写动作审批卡片（含主体新建与外部工具写动作）与非抢占式 UI 卡片', async () => {
  let externalWriteExecuted = 0;
  const { agent, registry, repo, store, events, globalUiMessages } = await createHarness({
    externalExec: async (action, input) => {
      if (action.id === 'tool.note-writer.save') {
        externalWriteExecuted++;
        return { saved: input.text };
      }
      return { ok: true };
    },
    scriptedBodies: [
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'call_ui',
              function: {
                name: 'tool__data-format__open',
                arguments: JSON.stringify({ input: '{"k":1}' }),
              },
            },
            {
              index: 1,
              id: 'call_doc',
              function: {
                name: 'host__documents__create',
                arguments: JSON.stringify({ title: 'Agent 复盘', markdown: '# 结论\n已修复' }),
              },
            },
            {
              index: 2,
              id: 'call_ext_write',
              function: {
                name: 'tool__note-writer__save',
                arguments: JSON.stringify({ text: '外部写入' }),
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      sseOpenAI([{ content: '处理完毕。', finish: 'stop' }]),
    ],
  });

  const writerPkg = await inspectToolPackage(
    await toolFixture(
      {
        id: 'note-writer',
        name: '笔记工具',
        permissions: ['storage'],
        actions: [
          {
            name: 'save',
            title: '写入工具记录',
            description: '保存记录到工具存储',
            mode: 'headless',
            effect: 'write',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
          },
        ],
      },
      '<p>writer</p>',
      [['dist/actions.js', 'export default {}']],
    ),
  );
  await repo.install(writerPkg);
  registry.replaceTools(repo.installed());
  await agent.updateSettings({ allowedExternalTools: ['note-writer'] });

  const session = await agent.createSession();
  const turnPromise = agent.sendMessage({ sessionId: session.id, content: '帮我打开工具并写文档' });

  // Wait for first approval card (host.documents.create) -> approve
  const waitApproval = async (index: number) => {
    for (let i = 0; i < 80; i++) {
      const approvals = events.filter((e) => e.kind === 'approval-requested');
      if (approvals.length > index) {
        return (approvals[index] as Extract<AgentEvent, { kind: 'approval-requested' }>).card;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('等待审批卡片超时');
  };

  const docCard = await waitApproval(0);
  expect(docCard.title).toContain('创建技术文档');
  expect(docCard.subject).toBe('Agent 复盘');
  await agent.respondApproval(docCard.token, true);

  // Second approval card (external tool effect:'write') -> reject!
  const extCard = await waitApproval(1);
  expect(extCard.actionId).toBe('tool.note-writer.save');
  await agent.respondApproval(extCard.token, false);

  const done = await turnPromise;
  // Document was created after approval; external write was blocked after rejection
  expect(store.snapshot().documents.map((d) => d.title)).toContain('Agent 复盘');
  expect(externalWriteExecuted).toBe(0);

  // Global blocking modal was NEVER triggered for Agent calls, and main window was NOT navigated!
  expect(globalUiMessages.filter((m) => m.kind === 'confirm')).toEqual([]);
  expect(globalUiMessages.filter((m) => m.kind === 'navigate')).toEqual([]);

  // Clickable UI card was queued; clicking it triggers safe navigation via hostCaller
  const uiCard = done.messages[1].uiCards?.[0];
  expect(uiCard?.actionId).toBe('tool.data-format.open');
  const navRes = await agent.activateUiCard(session.id, uiCard!.id);
  expect(navRes).toEqual({ opened: true });
  expect(globalUiMessages.some((m) => m.kind === 'navigate')).toBe(true);
});

test('两级长对话上下文裁剪：早期大工具输出发模型自动折叠但本地留存全文，超预算触发自动摘要压缩', async () => {
  const hugeJson = JSON.stringify({ payload: 'x'.repeat(2500) });
  const { agent, seenRequests, events } = await createHarness({
    orchestratorOptions: { toolFoldChars: 300, compactCharsThreshold: 1200 },
    scriptedBodies: [
      // Turn 1: tool returns huge JSON
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'call_big',
              function: {
                name: 'tool__data-format__process',
                arguments: JSON.stringify({ input: hugeJson, operation: 'minify' }),
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      sseOpenAI([{ content: '第一轮分析完成。', finish: 'stop' }]),
      // Turn 2
      sseOpenAI([{ content: '第二轮回复：' + '背景说明。'.repeat(60), finish: 'stop' }]),
      // Turn 3 -> triggers Level 2 compaction call first, then actual answer!
      sseOpenAI([{ content: '【摘要】已完成大 JSON 解析和背景说明。', finish: 'stop' }]),
      sseOpenAI([{ content: '第三轮最终答复。', finish: 'stop' }]),
    ],
  });

  const session = await agent.createSession();
  await agent.sendMessage({ sessionId: session.id, content: '请处理大文本' });
  await agent.sendMessage({ sessionId: session.id, content: '继续补充背景' + '内容'.repeat(120) });
  const finalSession = await agent.sendMessage({ sessionId: session.id, content: '给出最终结论' });

  // Local DB still retains the full un-folded output for user inspection
  expect(String(finalSession.messages[1].toolCalls?.[0].output)).toContain('x'.repeat(2000));

  // Level 2 compaction fired and persisted summary
  expect(finalSession.compactedSummary).toContain('【摘要】');
  expect(finalSession.compactedCount).toBeGreaterThan(0);
  expect(events.some((e) => e.kind === 'compacted')).toBe(true);

  // Final LLM request carried the compacted summary instead of the raw 2500-char payload
  const lastReqBody = JSON.stringify(seenRequests.at(-1).messages);
  expect(lastReqBody).toContain('【摘要】');
  expect(lastReqBody).not.toContain('x'.repeat(2000));
});

test('多跳防提权、审批暂停计时器防超时、Level-1 独立折叠、stopTurn 干净停止与 Anthropic 交替角色兼容', async () => {
  // 1. Multi-hop confused-deputy: Agent -> Tool A (tools:invoke) -> Tool B (NO tools:invoke!) -> Tool C
  // Even if Agent allows A, B, and C, Tool B lacking tools:invoke MUST block Tool C!
  const { registry, repo, broker, agent, events, globalUiMessages, store } = await createHarness({
    headlessTimeoutMs: 120,
    externalExec: async (action, input, ctx) => {
      if (action.id === 'tool.hop-a.go') return ctx.invoke('tool.hop-b.go', input);
      if (action.id === 'tool.hop-b.go') return ctx.invoke('tool.hop-c.go', input);
      if (action.id === 'tool.chain-writer.run') {
        return ctx.invoke('host.documents.create', {
          title: '链式审批文档',
          markdown: '# 链式创建',
        });
      }
      return { ok: action.id };
    },
    scriptedBodies: [
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'call_chain',
              function: {
                name: 'tool__chain-writer__run',
                arguments: '{}',
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      sseOpenAI([{ content: '链式文档已创建。', finish: 'stop' }]),
    ],
  });

  const makeTool = async (
    id: string,
    permissions: string[],
    actionName: string,
    effect: 'read' | 'write' = 'read',
  ) =>
    inspectToolPackage(
      await toolFixture(
        {
          id,
          name: id,
          permissions,
          actions: [
            {
              name: actionName,
              title: actionName,
              description: actionName,
              mode: 'headless',
              effect,
              inputSchema: { type: 'object' },
            },
          ],
        },
        `<p>${id}</p>`,
        [['dist/actions.js', 'export default {}']],
      ),
    );

  await repo.install(await makeTool('hop-a', ['tools:invoke'], 'go'));
  await repo.install(await makeTool('hop-b', [], 'go'));
  await repo.install(await makeTool('hop-c', [], 'go'));
  await repo.install(await makeTool('chain-writer', ['host:documents:write'], 'run', 'write'));
  registry.replaceTools(repo.installed());
  await agent.updateSettings({
    allowedExternalTools: ['hop-a', 'hop-b', 'hop-c', 'chain-writer'],
  });

  const agentCaller = broker.agentCaller('workbench-chat');
  await expect(broker.invoke(agentCaller, 'tool.hop-a.go', {})).rejects.toThrow(/权限/);

  // Standalone external tool (NOT Agent) calling host.documents.create still uses global ActionUI modal!
  const standaloneExt = broker.caller('chain-writer');
  await expect(
    broker.invoke(standaloneExt, 'host.documents.create', {
      title: '外部直调文档',
      markdown: 'hi',
    }),
  ).rejects.toThrow(/取消/);
  expect(globalUiMessages.some((m) => m.kind === 'confirm' && m.subject === '外部直调文档')).toBe(
    true,
  );

  // 2. Chained Agent -> external write tool -> host.documents.create waits > 200ms (> headlessTimeoutMs=120ms)
  // across BOTH inline approvals without timing out!
  const session = await agent.createSession();
  const chainPromise = agent.sendMessage({ sessionId: session.id, content: '运行链式工具' });
  const waitApprovalAt = async (idx: number) => {
    for (let i = 0; i < 80; i++) {
      const list = events.filter((e) => e.kind === 'approval-requested');
      if (list.length > idx)
        return (list[idx] as Extract<AgentEvent, { kind: 'approval-requested' }>).card;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('审批卡片未出现');
  };

  const firstApproval = await waitApprovalAt(0);
  expect(firstApproval.actionId).toBe('tool.chain-writer.run');
  await new Promise((r) => setTimeout(r, 200)); // exceeds headlessTimeoutMs (120ms)!
  await agent.respondApproval(firstApproval.token, true);

  const secondApproval = await waitApprovalAt(1);
  expect(secondApproval.actionId).toBe('host.documents.create');
  await new Promise((r) => setTimeout(r, 200)); // also exceeds headlessTimeoutMs!
  await agent.respondApproval(secondApproval.token, true);

  const chainDone = await chainPromise;
  expect(chainDone.messages[1].status).toBe('completed');
  expect(store.snapshot().documents.map((d) => d.title)).toContain('链式审批文档');

  // 3. Independent Level-1 folding (without Level-2 compaction)
  let realFoldDocId = '';
  const foldHarnessClean = await createHarness({
    orchestratorOptions: { toolFoldChars: 200, compactCharsThreshold: 999_999 },
    scriptedBodies: [
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'call_fold',
                function: {
                  name: 'host__documents__get',
                  arguments: JSON.stringify({ id: realFoldDocId }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '第一轮答复', finish: 'stop' }]),
      sseOpenAI([{ content: '第二轮答复', finish: 'stop' }]),
      sseOpenAI([{ content: '第三轮答复', finish: 'stop' }]),
    ],
  });
  realFoldDocId = foldHarnessClean.store.mutate({
    type: 'document.create',
    context: {},
    initial: {
      title: '超长排障日志',
      markdown: 'Z'.repeat(1200),
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const foldSess = await foldHarnessClean.agent.createSession();
  await foldHarnessClean.agent.sendMessage({ sessionId: foldSess.id, content: '读取超长日志' });
  await foldHarnessClean.agent.sendMessage({ sessionId: foldSess.id, content: '第二轮追问' });
  const afterThird = await foldHarnessClean.agent.sendMessage({
    sessionId: foldSess.id,
    content: '第三轮提问',
  });
  expect(afterThird.compactedCount).toBe(0);
  expect(JSON.stringify(afterThird.messages[1].toolCalls?.[0].output)).toContain('Z'.repeat(1000));
  const turn3Payload = JSON.stringify(foldHarnessClean.seenRequests.at(-1).messages);
  expect(turn3Payload).toContain('已折叠早期工具结果');
  expect(turn3Payload).not.toContain('Z'.repeat(800));

  // 4. stopTurn() cleanly marks message stopped and does not emit error text
  let releaseStream!: () => void;
  const stopHarness = await createHarness({
    customFetch: async (_url, init) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"正在输出..."}}]}\n\n'),
          );
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.error(new DOMException('aborted', 'AbortError'));
            } catch {}
          });
          releaseStream = () => {
            try {
              controller.close();
            } catch {}
          };
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  const stopSess = await stopHarness.agent.createSession();
  const runPromise = stopHarness.agent.sendMessage({ sessionId: stopSess.id, content: '慢一点' });
  for (let i = 0; i < 60; i++) {
    if (stopHarness.events.some((e) => e.kind === 'stream-delta')) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  await stopHarness.agent.stopTurn(stopSess.id);
  const stopped = await runPromise;
  releaseStream?.();
  expect(stopped.messages[1].status).toBe('stopped');
  expect(stopped.messages[1].content).toBe('正在输出...');
  expect(stopped.messages[1].error).toBeUndefined();

  // 5. Anthropic protocol alternation after compaction + continueTurn()
  const anthropicPayloads: any[] = [];
  let antStep = 0;
  const antHarness = await createHarness({
    orchestratorOptions: { compactCharsThreshold: 400 },
    customFetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      anthropicPayloads.push(body);
      antStep++;
      const sseBody =
        antStep === 1
          ? [
              'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"tool__data-format__process","input":{"input":"{\\"a\\":1}","operation":"minify"}}}\n\n',
              'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
            ].join('')
          : antStep === 2
            ? [
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_2","name":"tool__data-format__process","input":{"input":"{\\"b\\":2}","operation":"minify"}}}\n\n',
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
              ].join('')
            : [
                'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"' +
                  '摘要与回答。'.repeat(25) +
                  '"}}\n\n',
                'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
              ].join('');
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  const antProvider = await antHarness.agent.saveProvider({
    name: 'Claude Mock',
    protocol: 'anthropic',
    baseUrl: 'http://127.0.0.1:18099',
    models: ['claude-mock'],
    defaultModel: 'claude-mock',
    apiKey: 'sk-ant',
  });
  await antHarness.agent.updateSettings({ maxSteps: 1 });
  const antSess = await antHarness.agent.createSession({
    providerId: antProvider.id,
    model: 'claude-mock',
  });
  const pausedAnt = await antHarness.agent.sendMessage({
    sessionId: antSess.id,
    content: '步骤一' + '背景'.repeat(120),
  });
  expect(pausedAnt.messages[1].status).toBe('paused_max_steps');
  await antHarness.agent.continueTurn(antSess.id);
  await antHarness.agent.sendMessage({
    sessionId: antSess.id,
    content: '继续一轮触发压缩' + '描述'.repeat(120),
  });
  expect(anthropicPayloads.length).toBeGreaterThanOrEqual(4);
  for (const payload of anthropicPayloads) {
    expect(payload.messages[0].role).toBe('user');
    for (let i = 1; i < payload.messages.length; i++) {
      expect(payload.messages[i].role).not.toBe(payload.messages[i - 1].role);
    }
  }
});

test('Agent 工作偏好支持设置页增删改与上限校验、预算内注入提示词以及对话内审批卡片记住', async () => {
  const { agent, seenRequests, events } = await createHarness({
    scriptedBodies: [
      // Turn 1: agent proposes remembering a convention, user REJECTS
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'pref_1',
              function: {
                name: 'host__preferences__upsert',
                arguments: JSON.stringify({
                  category: '术语别名',
                  content: '「数运」指数字运营系统',
                }),
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      sseOpenAI([{ content: '好的，已取消记录该偏好。', finish: 'stop' }]),
      // Turn 2: agent proposes again, user APPROVES
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'pref_2',
              function: {
                name: 'host__preferences__upsert',
                arguments: JSON.stringify({
                  category: '术语别名',
                  content: '「数运」指数字运营系统',
                }),
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      sseOpenAI([{ content: '已记住你的术语别名。', finish: 'stop' }]),
      // Turn 3 (brand new session): verify saved preference is injected into system prompt!
      sseOpenAI([{ content: '已按你的偏好回复。', finish: 'stop' }]),
    ],
  });

  // 1. Bounds validation
  await expect(
    agent.updateSettings({
      preferences: { guidelines: '超'.repeat(1001), conventions: [] },
    }),
  ).rejects.toThrow(/1000/);

  await agent.updateSettings({
    preferences: {
      guidelines: '生产 SQL 变更必须同时附带验证查询与回滚语句。',
      conventions: [
        { id: 'c1', category: '排查习惯', content: '优先核查连接池与慢查询日志', createdAt: 1 },
      ],
    },
  });

  const sess1 = await agent.createSession();

  // 2. Reject approval card -> convention NOT saved
  const turn1Promise = agent.sendMessage({
    sessionId: sess1.id,
    content: '记住数运是数字运营系统',
  });
  for (let i = 0; i < 60; i++) {
    const req = events.find((e) => e.kind === 'approval-requested');
    if (req && req.kind === 'approval-requested') {
      await agent.respondApproval(req.card.token, false);
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  await turn1Promise;
  expect((await agent.state()).settings.preferences.conventions).toHaveLength(1);

  // 3. Approve card -> convention saved
  const turn2Promise = agent.sendMessage({ sessionId: sess1.id, content: '还是帮我记住吧' });
  for (let i = 0; i < 60; i++) {
    const reqs = events.filter((e) => e.kind === 'approval-requested');
    if (reqs.length >= 2 && reqs[1].kind === 'approval-requested') {
      await agent.respondApproval(reqs[1].card.token, true);
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  await turn2Promise;
  const savedPrefs = (await agent.state()).settings.preferences;
  expect(savedPrefs.conventions).toHaveLength(2);
  expect(savedPrefs.conventions[1].content).toBe('「数运」指数字运营系统');

  // 4. New session injects both guidelines and saved conventions within 2500-char budget
  const sess2 = await agent.createSession();
  await agent.sendMessage({ sessionId: sess2.id, content: '查一下数运' });
  const sysPrompt = String(seenRequests.at(-1).messages[0].content);
  expect(sysPrompt).toContain('生产 SQL 变更必须同时附带验证查询与回滚语句');
  expect(sysPrompt).toContain('[术语别名] 「数运」指数字运营系统');
  expect(sysPrompt).toContain('[排查习惯] 优先核查连接池与慢查询日志');
});

test('白名单校验站内引用与去噪提示词：持久化真实来源并拦截伪造引用', async () => {
  const { resolveCitationToken } = await import('../src/features/agent/AgentMarkdown');
  const { store, agent, seenRequests } = await createHarness({
    scriptedBodies: [
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'cite_1',
              function: {
                name: 'host__knowledge__search',
                arguments: JSON.stringify({ query: '解锁' }),
              },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
      sseOpenAI([
        {
          content:
            '风险提醒：参考 [[ref:1#二、解锁步骤]]，且禁止点击伪造 [[ref:99]] 或 [[doc:不存在文档]]。',
          finish: 'stop',
        },
      ]),
    ],
  });

  const sysId = store.mutate({ type: 'system.save', name: '数字运营系统' }).createdId!;
  const docId = store.mutate({
    type: 'document.create',
    context: { systemId: sysId },
    initial: {
      title: '被锁账号解锁',
      markdown: '# 一、背景\n说明\n# 二、解锁步骤\n检查 top_employee。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  await agent.rebuildIndex();

  const sess = await agent.createSession();
  const updated = await agent.sendMessage({ sessionId: sess.id, content: '怎么解锁账号？' });

  // Denoised prompt rules present
  const sysPrompt = String(seenRequests[0].messages[0].content);
  expect(sysPrompt).toContain('严禁在正文输出原始 UUID');
  expect(sysPrompt).toContain('[[ref:编号]]');

  // Tool output sent to model includes verified short reference legend
  const toolMsg = seenRequests[1].messages.find((m: any) => m.role === 'tool');
  expect(String(toolMsg.content)).toContain('[本轮可引用编号');
  expect(String(toolMsg.content)).toContain('被锁账号解锁');

  // Persisted assistant message retains verified citations across reloads
  const reloaded = await agent.getSession(sess.id);
  const citations = reloaded.messages[1].citations ?? [];
  expect(citations.some((c) => c.kind === 'document' && c.objectId === docId)).toBe(true);
  const docCit = citations.find((c) => c.kind === 'document' && c.objectId === docId)!;

  // Whitelist resolution succeeds for real ref + section override, fails for hallucinated ref/doc
  const validResolved = resolveCitationToken(`[[ref:${docCit.refKey}#二、解锁步骤]]`, citations);
  expect(validResolved).toMatchObject({
    citation: { kind: 'document', objectId: docId, title: '被锁账号解锁' },
    section: '二、解锁步骤',
  });
  expect(resolveCitationToken('[[ref:99]]', citations)).toBeNull();
  expect(resolveCitationToken('[[doc:不存在文档]]', citations)).toBeNull();
  expect(updated.messages[1].citations?.length).toBeGreaterThan(0);
});

test('挂载上下文（@）支持优先聚焦与主进程「仅限所选」硬锁定（含系统文档引用与排除拦截）', async () => {
  let ids = { sysA: '', sysB: '', docInA: '', docRef: '', docOut: '' };
  let callIndex = 0;
  const { store, agent, seenRequests } = await createHarness({
    scriptedBodies: [
      () => {
        callIndex++;
        return sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'scope_1',
                function: {
                  name: 'host__ledger__system-detail',
                  arguments: JSON.stringify({ systemId: ids.sysB }),
                },
              },
              {
                index: 1,
                id: 'scope_2',
                function: {
                  name: 'host__documents__get',
                  arguments: JSON.stringify({ id: ids.docOut }),
                },
              },
              {
                index: 2,
                id: 'scope_3',
                function: {
                  name: 'host__documents__get',
                  arguments: JSON.stringify({ id: ids.docRef }),
                },
              },
              {
                index: 3,
                id: 'scope_4',
                function: {
                  name: 'host__knowledge__search',
                  arguments: JSON.stringify({ query: '数据库' }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]);
      },
      sseOpenAI([{ content: '已完成仅限所选范围核查。', finish: 'stop' }]),
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'scope_5',
                function: {
                  name: 'host__ledger__system-detail',
                  arguments: JSON.stringify({ systemId: ids.sysB }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '优先聚焦下已补充查询另一系统。', finish: 'stop' }]),
    ],
  });

  ids.sysA = store.mutate({ type: 'system.save', name: '数字运营系统' }).createdId!;
  ids.sysB = store.mutate({ type: 'system.save', name: '独立财务系统' }).createdId!;
  ids.docInA = store.mutate({
    type: 'document.create',
    context: { systemId: ids.sysA },
    initial: {
      title: '数运数据库说明',
      markdown: '数字运营数据库日常检查项。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  ids.docRef = store.mutate({
    type: 'document.create',
    context: { systemId: null },
    initial: {
      title: '通用数据库规范',
      markdown: '被数运服务引用的通用数据库规范。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  store.mutate({
    type: 'service.save',
    systemId: ids.sysA,
    name: 'ops-api',
    documentIds: [ids.docRef],
  });
  ids.docOut = store.mutate({
    type: 'document.create',
    context: { systemId: ids.sysB },
    initial: {
      title: '财务数据库机密手册',
      markdown: '独立财务系统的数据库信息。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;

  await agent.rebuildIndex();
  const sess = await agent.createSession();

  // 1. Strict scope lock to sysA: sysB & docOut are blocked; referenced docRef & sysA hits succeed!
  const turn1 = await agent.sendMessage({
    sessionId: sess.id,
    content: '帮我查数据库说明',
    mountedContexts: [{ kind: 'system', id: ids.sysA, title: '数字运营系统' }],
    scopeLocked: true,
  });
  expect(callIndex).toBe(1);
  const tc1 = turn1.messages[1].toolCalls ?? [];
  expect(tc1.find((t) => t.id === 'scope_1')?.status).toBe('failed');
  expect(tc1.find((t) => t.id === 'scope_1')?.error).toMatch(/仅限所选/);
  expect(tc1.find((t) => t.id === 'scope_2')?.status).toBe('failed');
  expect(tc1.find((t) => t.id === 'scope_3')?.status).toBe('completed');
  const searchOut = tc1.find((t) => t.id === 'scope_4')?.output as {
    hits: Array<{ objectId: string }>;
  };
  expect(searchOut.hits.some((h) => h.objectId === ids.docOut)).toBe(false);
  expect(searchOut.hits.some((h) => h.objectId === ids.docInA || h.objectId === ids.docRef)).toBe(
    true,
  );

  // Persisted mountedContexts & scopeLocked survive session reload
  const reloaded = await agent.getSession(sess.id);
  expect(reloaded.messages[0].mountedContexts).toEqual([
    { kind: 'system', id: ids.sysA, title: '数字运营系统' },
  ]);
  expect(reloaded.messages[0].scopeLocked).toBe(true);

  // 2. Priority focus (scopeLocked: false): cross-system lookup to sysB succeeds!
  const turn2 = await agent.sendMessage({
    sessionId: sess.id,
    content: '查不到可以跨系统查一下',
    mountedContexts: [{ kind: 'system', id: ids.sysA, title: '数字运营系统' }],
    scopeLocked: false,
  });
  const tc2 = turn2.messages[3].toolCalls ?? [];
  expect(tc2.find((t) => t.id === 'scope_5')?.status).toBe('completed');
  expect(JSON.stringify(seenRequests.at(-2).messages)).toContain('优先聚焦');
});

test('受控文档修订（精确/按节/追加 + 行级 Diff + 图片防损 + 乐观锁 + 单步撤销）、文档引用关联、任务追加与 hostEdit 开关', async () => {
  let ids = {
    sysA: '',
    sysB: '',
    svcA: '',
    docMain: '',
    docWithImg: '',
    docOtherSys: '',
    taskId: '',
  };

  // Pre-scripted sequential turns covering:
  // Turn 1: replace_snippet (approved -> verified diff -> undone -> re-applied -> concurrent edit blocks undo)
  // Turn 2: replace_section (approved)
  // Turn 3: local image touch rejection & concurrent edit optimistic lock rejection
  // Turn 4: host.ledger.link-document (approved + cross-system rejection) & host.tasks.append (approved without changing status)
  const { store, broker, agent, events } = await createHarness({
    scriptedBodies: [
      // Turn 1: replace_snippet on docMain
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'patch_1',
                function: {
                  name: 'host__documents__patch',
                  arguments: JSON.stringify({
                    id: ids.docMain,
                    mode: 'replace_snippet',
                    oldSnippet: 'SET islock = 1',
                    newContent: 'SET islock = 0',
                    reason: '修正解锁字段赋值逻辑',
                  }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '已修正解锁语句。', finish: 'stop' }]),
      // Turn 2: replace_section + append + image-touch rejection
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'patch_sec',
                function: {
                  name: 'host__documents__patch',
                  arguments: JSON.stringify({
                    id: ids.docMain,
                    mode: 'replace_section',
                    sectionTitle: '二、回滚验证',
                    newContent: '先执行 SELECT 验证影响行数，再执行 UPDATE。',
                  }),
                },
              },
              {
                index: 1,
                id: 'patch_img_fail',
                function: {
                  name: 'host__documents__patch',
                  arguments: JSON.stringify({
                    id: ids.docWithImg,
                    mode: 'replace_section',
                    sectionTitle: '一、截图步骤',
                    newContent: '尝试覆盖带图片的章节',
                  }),
                },
              },
              {
                index: 2,
                id: 'patch_img_append',
                function: {
                  name: 'host__documents__patch',
                  arguments: JSON.stringify({
                    id: ids.docWithImg,
                    mode: 'append',
                    newContent: '## 二、补充文字说明\n仅文末追加，不破坏原有截图。',
                  }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '已完成章节更新与安全追加。', finish: 'stop' }]),
      // Turn 3: concurrent manual edit during pending approval -> optimistic lock blocks save!
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'patch_race',
                function: {
                  name: 'host__documents__patch',
                  arguments: JSON.stringify({
                    id: ids.docMain,
                    mode: 'append',
                    newContent: '并发冲突测试追加',
                  }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '检测到并发编辑，已停止覆盖。', finish: 'stop' }]),
      // Turn 4: link-document (same sys OK, cross sys rejected) + task append (preserves title & status)
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'link_ok',
                function: {
                  name: 'host__ledger__link-document',
                  arguments: JSON.stringify({
                    ownerKind: 'service',
                    ownerId: ids.svcA,
                    documentId: ids.docMain,
                  }),
                },
              },
              {
                index: 1,
                id: 'link_bad',
                function: {
                  name: 'host__ledger__link-document',
                  arguments: JSON.stringify({
                    ownerKind: 'service',
                    ownerId: ids.svcA,
                    documentId: ids.docOtherSys,
                  }),
                },
              },
              {
                index: 2,
                id: 'task_app',
                function: {
                  name: 'host__tasks__append',
                  arguments: JSON.stringify({
                    id: ids.taskId,
                    note: '已核实 top_employee 解锁字段并补齐回滚验证 SQL。',
                  }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '已建立文档引用并追加任务进展。', finish: 'stop' }]),
    ],
  });

  ids.sysA = store.mutate({ type: 'system.save', name: '数字运营系统' }).createdId!;
  ids.sysB = store.mutate({ type: 'system.save', name: '其他业务系统' }).createdId!;
  ids.svcA = store.mutate({
    type: 'service.save',
    systemId: ids.sysA,
    name: 'ops-backend',
  }).createdId!;
  ids.docMain = store.mutate({
    type: 'document.create',
    context: { systemId: ids.sysA },
    initial: {
      title: '被锁账号解锁',
      markdown: '# 一、解锁语句\nUPDATE top_employee SET islock = 1;\n\n# 二、回滚验证\n待补充。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  // Create a real local asset file so Store.checkAssets passes when saving docWithImg
  fs.mkdirSync(path.join(store.directory, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(store.directory, 'assets', 'shot-1.png'), Buffer.from('png'));
  ids.docWithImg = store.mutate({
    type: 'document.create',
    context: { systemId: ids.sysA },
    initial: {
      title: '含截图操作手册',
      markdown: '# 一、截图步骤\n请参考截图：![登录页](workbench-asset://shot-1.png)\n文字说明。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  ids.docOtherSys = store.mutate({
    type: 'document.create',
    context: { systemId: ids.sysB },
    initial: {
      title: '其他系统专属文档',
      markdown: '属于 sysB',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  ids.taskId = store.mutate({
    type: 'task.create',
    draft: {
      title: '核查账号解锁 SQL',
      projectId: null,
      systemId: ids.sysA,
      markdown: '初始背景描述。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;

  // 0. Disabling hostEdit blocks patch / link-document / task.append while keeping hostWrite (create) available
  await agent.updateSettings({ capabilities: { hostEdit: false, hostWrite: true } });
  const agentCaller = broker.agentCaller('workbench-chat');
  const listedNoEdit = broker.list(agentCaller).map((a) => a.id);
  expect(listedNoEdit).not.toContain('host.documents.patch');
  expect(listedNoEdit).not.toContain('host.ledger.link-document');
  expect(listedNoEdit).not.toContain('host.tasks.append');
  expect(listedNoEdit).toContain('host.documents.create');
  await agent.updateSettings({ capabilities: { hostEdit: true } });

  const sess = await agent.createSession();

  const waitForNextApproval = async (seenCount: number) => {
    for (let i = 0; i < 80; i++) {
      const reqs = events.filter((e) => e.kind === 'approval-requested');
      if (reqs.length > seenCount) {
        const last = reqs[seenCount];
        if (last.kind === 'approval-requested') return last.card;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error('Timed out waiting for approval card');
  };

  // 1. Turn 1: replace_snippet -> verify diffLines -> approve -> verify saved + undo works!
  const p1 = agent.sendMessage({ sessionId: sess.id, content: '帮我修正 SQL 写反的问题' });
  const card1 = await waitForNextApproval(0);
  expect(card1.diffLines?.some((l) => l.kind === 'del' && l.text.includes('SET islock = 1'))).toBe(
    true,
  );
  expect(card1.diffLines?.some((l) => l.kind === 'add' && l.text.includes('SET islock = 0'))).toBe(
    true,
  );
  await agent.respondApproval(card1.token, true);
  const s1 = await p1;
  expect(store.document(ids.docMain).markdown).toContain('SET islock = 0');
  const appliedCard = s1.messages[1].approvals?.find((c) => c.token === card1.token);
  expect(appliedCard?.undo?.status).toBe('available');

  // Undo restores previous Markdown cleanly and marks card undone!
  const afterUndo = await agent.undoDocumentPatch(sess.id, card1.token);
  expect(store.document(ids.docMain).markdown).toContain('SET islock = 1');
  expect(afterUndo.messages[1].approvals?.find((c) => c.token === card1.token)?.undo?.status).toBe(
    'undone',
  );
  // Calling undo twice is rejected
  await expect(agent.undoDocumentPatch(sess.id, card1.token)).rejects.toThrow(/已经撤销/);

  // 2. Turn 2: replace_section succeeds, image-touching section is blocked BEFORE approval, append to image doc preserves image!
  const approvalsBeforeT2 = events.filter((e) => e.kind === 'approval-requested').length;
  const p2 = agent.sendMessage({ sessionId: sess.id, content: '更新回滚验证并补充手册' });
  const cardSec = await waitForNextApproval(approvalsBeforeT2);
  await agent.respondApproval(cardSec.token, true);
  const cardImgAppend = await waitForNextApproval(approvalsBeforeT2 + 1);
  await agent.respondApproval(cardImgAppend.token, true);
  const s2 = await p2;
  const t2Calls = s2.messages[3].toolCalls ?? [];
  expect(t2Calls.find((c) => c.id === 'patch_sec')?.status).toBe('completed');
  expect(t2Calls.find((c) => c.id === 'patch_img_fail')?.status).toBe('failed');
  expect(t2Calls.find((c) => c.id === 'patch_img_fail')?.error).toMatch(/本地图片/);
  expect(t2Calls.find((c) => c.id === 'patch_img_append')?.status).toBe('completed');
  expect(store.document(ids.docMain).markdown).toContain('先执行 SELECT 验证影响行数');
  expect(store.document(ids.docWithImg).markdown).toContain('workbench-asset://shot-1.png');
  expect(store.document(ids.docWithImg).markdown).toContain('补充文字说明');

  // If user manually edits docMain AFTER patch_sec, undoing patch_sec MUST be blocked by optimistic lock!
  await new Promise((r) => setTimeout(r, 5));
  const curDocMain = store.document(ids.docMain);
  store.mutate({
    type: 'document.edit',
    id: curDocMain.id,
    title: curDocMain.title,
    markdown: curDocMain.markdown + '\n人工手工补充的一行。',
    content: curDocMain.content,
    projectId: curDocMain.projectId,
    systemId: curDocMain.systemId,
    environmentId: curDocMain.environmentId,
    resourceId: curDocMain.resourceId,
  });
  await expect(agent.undoDocumentPatch(sess.id, cardSec.token)).rejects.toThrow(
    /再次修改|禁止自动撤销/,
  );

  // 3. Turn 3: concurrent manual edit while approval is pending -> optimistic lock rejects save!
  const approvalsBeforeT3 = events.filter((e) => e.kind === 'approval-requested').length;
  const p3 = agent.sendMessage({ sessionId: sess.id, content: '帮我再追加一段' });
  const cardRace = await waitForNextApproval(approvalsBeforeT3);
  await new Promise((r) => setTimeout(r, 5));
  const curBeforeApprove = store.document(ids.docMain);
  store.mutate({
    type: 'document.edit',
    id: curBeforeApprove.id,
    title: curBeforeApprove.title,
    markdown: curBeforeApprove.markdown + '\n待确认期间用户的手改内容。',
    content: curBeforeApprove.content,
    projectId: curBeforeApprove.projectId,
    systemId: curBeforeApprove.systemId,
    environmentId: curBeforeApprove.environmentId,
    resourceId: curBeforeApprove.resourceId,
  });
  await agent.respondApproval(cardRace.token, true);
  const s3 = await p3;
  expect(s3.messages[5].toolCalls?.[0]?.status).toBe('failed');
  expect(s3.messages[5].toolCalls?.[0]?.error).toMatch(/手动修改|拦截/);
  expect(store.document(ids.docMain).markdown).toContain('待确认期间用户的手改内容');
  expect(store.document(ids.docMain).markdown).not.toContain('并发冲突测试追加');

  // 4. Turn 4: link-document (same sys OK, cross sys blocked by ADR 0013) + task append preserves status & title!
  const approvalsBeforeT4 = events.filter((e) => e.kind === 'approval-requested').length;
  const p4 = agent.sendMessage({ sessionId: sess.id, content: '关联文档并追加任务进展' });
  const cardLink = await waitForNextApproval(approvalsBeforeT4);
  await agent.respondApproval(cardLink.token, true);
  const cardTask = await waitForNextApproval(approvalsBeforeT4 + 1);
  await agent.respondApproval(cardTask.token, true);
  const s4 = await p4;
  const t4Calls = s4.messages[7].toolCalls ?? [];
  expect(t4Calls.find((c) => c.id === 'link_ok')?.status).toBe('completed');
  expect(t4Calls.find((c) => c.id === 'link_bad')?.status).toBe('failed');
  expect(t4Calls.find((c) => c.id === 'link_bad')?.error).toMatch(/ADR 0013|本系统/);
  expect(t4Calls.find((c) => c.id === 'task_app')?.status).toBe('completed');

  const svcUpdated = store.snapshot().services.find((s) => s.id === ids.svcA);
  expect(svcUpdated?.documentIds).toContain(ids.docMain);
  const taskUpdated = store.task(ids.taskId);
  expect(taskUpdated.title).toBe('核查账号解锁 SQL');
  expect(taskUpdated.completedAt).toBeNull();
  expect(taskUpdated.markdown).toContain('初始背景描述');
  expect(taskUpdated.markdown).toContain('已核实 top_employee 解锁字段');
});

test('边界回归：偏好上限与 2500 字预算截断、零工具轮次无伪造引用、系统排除挂载拦截、残缺图片语法拒改与删对象审批报错', async () => {
  let ids = { sysExcl: '', docExcl: '', docImg: '', svcDel: '', docNormal: '' };
  const { store, agent, seenRequests, events } = await createHarness({
    scriptedBodies: [
      // Turn 1: zero-tool response with mounted doc -> must NOT leak fake citations!
      sseOpenAI([{ content: '直接基于已有常识回复。', finish: 'stop' }]),
      // Turn 2: broken image syntax patch rejected before approval + link-document against deleted service fails post-approval
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'img_broken',
                function: {
                  name: 'host__documents__patch',
                  arguments: JSON.stringify({
                    id: ids.docImg,
                    mode: 'replace_snippet',
                    oldSnippet: '旧文本',
                    newContent: '尝试破坏 ![残缺](workbench-asset://shot-x.png',
                  }),
                },
              },
              {
                index: 1,
                id: 'link_deleted_svc',
                function: {
                  name: 'host__ledger__link-document',
                  arguments: JSON.stringify({
                    ownerKind: 'service',
                    ownerId: ids.svcDel,
                    documentId: ids.docNormal,
                  }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '处理完成。', finish: 'stop' }]),
    ],
  });

  // 1. Convention caps: >30 items and >200 chars rejected; 2500-char prompt budget truncates gracefully
  await expect(
    agent.updateSettings({
      preferences: {
        guidelines: '',
        conventions: Array.from({ length: 31 }, (_, i) => ({
          id: `c-${i}`,
          category: '通用约定' as const,
          content: `条目 ${i}`,
          createdAt: i,
        })),
      },
    }),
  ).rejects.toThrow(/30/);
  await expect(
    agent.updateSettings({
      preferences: {
        guidelines: '',
        conventions: [
          { id: 'too-long', category: '通用约定', content: '长'.repeat(201), createdAt: 1 },
        ],
      },
    }),
  ).rejects.toThrow(/200|超长/);

  await agent.updateSettings({
    preferences: {
      guidelines: '守'.repeat(900),
      conventions: Array.from({ length: 20 }, (_, i) => ({
        id: `b-${i}`,
        category: '排查习惯' as const,
        content: `习惯${i}_` + '细'.repeat(160),
        createdAt: i + 1,
      })),
    },
  });

  ids.sysExcl = store.mutate({ type: 'system.save', name: '敏感系统' }).createdId!;
  ids.docExcl = store.mutate({
    type: 'document.create',
    context: { systemId: ids.sysExcl },
    initial: {
      title: '敏感系统文档',
      markdown: '敏感内容',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  await agent.setExcluded('system', ids.sysExcl, true);

  const sysOk = store.mutate({ type: 'system.save', name: '普通系统' }).createdId!;
  ids.svcDel = store.mutate({
    type: 'service.save',
    systemId: sysOk,
    name: 'temp-svc',
  }).createdId!;
  ids.docNormal = store.mutate({
    type: 'document.create',
    context: { systemId: sysOk },
    initial: {
      title: '普通运行手册',
      markdown: '# 一、概述\n正文。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  fs.mkdirSync(path.join(store.directory, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(store.directory, 'assets', 'shot-x.png'), Buffer.from('png'));
  ids.docImg = store.mutate({
    type: 'document.create',
    context: { systemId: sysOk },
    initial: {
      title: '图片校验文档',
      markdown: '旧文本\n![原图](workbench-asset://shot-x.png)',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;

  const sess = await agent.createSession();

  // 2. scopeLocked with ONLY a doc belonging to an excluded system MUST throw instead of unlocking!
  await expect(
    agent.sendMessage({
      sessionId: sess.id,
      content: '读敏感系统文档',
      mountedContexts: [{ kind: 'document', id: ids.docExcl, title: '敏感系统文档' }],
      scopeLocked: true,
    }),
  ).rejects.toThrow(/禁止|范围锁定/);

  // 3. Zero-tool turn does NOT emit fake citations & system prompt respects 2500-char preference budget
  const turn1 = await agent.sendMessage({
    sessionId: sess.id,
    content: '直接回答',
    mountedContexts: [{ kind: 'document', id: ids.docNormal, title: '普通运行手册' }],
    scopeLocked: false,
  });
  expect(turn1.messages[1].citations ?? []).toHaveLength(0);
  const sysPrompt = String(seenRequests[0].messages[0].content);
  expect(sysPrompt).toContain('【用户工作偏好与常用约定');
  expect(sysPrompt).toContain('习惯0_');
  expect(sysPrompt).not.toContain('习惯19_');

  // 4. Turn 2: broken image syntax rejected; deleting service mid-approval fails card cleanly with card.error!
  const p2 = agent.sendMessage({ sessionId: sess.id, content: '尝试修图并关联服务' });
  let linkToken = '';
  for (let i = 0; i < 80; i++) {
    const req = events.find((e) => e.kind === 'approval-requested');
    if (req && req.kind === 'approval-requested') {
      linkToken = req.card.token;
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(linkToken).toBeTruthy();
  store.mutate({ type: 'service.delete', id: ids.svcDel });
  await agent.respondApproval(linkToken, true);
  const turn2 = await p2;
  const calls2 = turn2.messages[3].toolCalls ?? [];
  expect(calls2.find((c) => c.id === 'img_broken')?.status).toBe('failed');
  expect(calls2.find((c) => c.id === 'img_broken')?.error).toMatch(/本地图片|本地附件/);
  expect(calls2.find((c) => c.id === 'link_deleted_svc')?.status).toBe('failed');
  const failedCard = turn2.messages[3].approvals?.find((a) => a.token === linkToken);
  expect(failedCard?.status).toBe('approved');
  expect(failedCard?.error).toMatch(/已被删除|不存在/);
});

test('挂载目录仅限所选，按类型和标签过滤，文件引用只能直达本轮读到的真实位置', async () => {
  const { resolveCitationToken } = await import('../src/features/agent/AgentMarkdown');
  const { samples } = await import('./fixtures/knowledge-samples');
  const ids: string[] = [];
  const { agent, store, broker, seenRequests } = await createHarness({
    scriptedBodies: [
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'scope_list',
                function: { name: 'host__documents__list', arguments: '{}' },
              },
              ...ids.map((id, i) => ({
                index: i + 1,
                id: 'file_' + i,
                function: {
                  name: 'host__documents__read-section',
                  arguments: JSON.stringify({ id, sectionIndex: i === 3 ? 0 : 1 }),
                },
              })),
              {
                index: 5,
                id: 'scope_search',
                function: {
                  name: 'host__knowledge__search',
                  arguments: JSON.stringify({ query: 'Rollback playbook' }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '见 [[ref:1#第 2 页]]、[[ref:1#第 77 页]]', finish: 'stop' }]),
    ],
  });
  const kb = store.knowledge,
    spaceId = kb.spaces.get().id,
    root = kb.spaces.root(spaceId);
  await samples(path.join(root, '交付'));
  fs.mkdirSync(path.join(root, '交付2'));
  fs.writeFileSync(path.join(root, '交付2', '机密.md'), 'Rollback playbook OUT_OF_SCOPE');
  await kb.refresh();
  await kb.parsePending();
  const find = (name: string) => store.snapshot().documents.find((d) => d.relativePath === name)!;
  const pdf = find('交付/备份.pdf');
  store.mutate({ ...pdf, type: 'document.properties', tags: ['交付物'] });
  ids.push(pdf.id, find('交付/配置.xlsx').id, find('交付/演示.pptx').id, find('交付2/机密.md').id);
  const caller = broker.agentCaller('workbench-chat');
  const listed = await broker.invoke(caller, 'host.documents.list', {
    spaceId,
    directory: '交付',
    mediaKind: 'pdf',
    tag: '交付物',
  });
  expect(listed).toMatchObject([{ id: pdf.id, relativePath: '交付/备份.pdf', tags: ['交付物'] }]);
  const sheet = (await broker.invoke(caller, 'host.documents.outline', { id: ids[1] })) as any;
  expect(sheet.sections[1].locator.anchor).toBe('资源池');
  const session = await agent.createSession();
  const run = await agent.sendMessage({
    sessionId: session.id,
    content: '检查这三份文件',
    scopeLocked: true,
    mountedContexts: [{ kind: 'directory', id: spaceId + '/交付', title: '交付' }],
  });
  const calls = run.messages.at(-1)?.toolCalls!;
  expect(calls.find((t) => t.id === 'file_3')?.error).toMatch(/仅限所选/);
  expect(JSON.stringify(seenRequests[1])).not.toMatch(
    /OUT_OF_SCOPE|机密\.md|fictional-test-marker/,
  );
  const citations = (await agent.getSession(session.id)).messages.at(-1)!.citations!;
  for (const [index, anchor] of ['2', '资源池', '2'].entries()) {
    const ref = citations.find((c) => c.objectId === ids[index])!;
    expect(ref.locations).toContainEqual(expect.objectContaining({ anchor }));
    const valid = resolveCitationToken(
      '[[ref:' + ref.refKey + '#' + ref.locations![0].label + ']]',
      citations,
    );
    expect(valid?.citation.locator?.anchor).toBe(anchor);
    expect(resolveCitationToken('[[ref:' + ref.refKey + '#第 77 页]]', citations)).toBeNull();
  }
  expect(citations.some((c) => c.objectId === ids[3])).toBe(false);
  await agent.updateSettings({ authorizedSpaces: {} });
  await expect(
    agent.sendMessage({
      sessionId: session.id,
      content: '继续',
      scopeLocked: true,
      mountedContexts: [{ kind: 'space', id: spaceId, title: '已撤销' }],
    }),
  ).rejects.toThrow();
  await agent.sendMessage({ sessionId: session.id, content: '开始新任务' });
  expect(JSON.stringify(seenRequests.at(-1))).not.toContain('speaker-note-bravo');
});

test('文件资料拒写，原生笔记保护相对图片、磁盘版本和单步撤销，用户确认目标目录后沉淀', async () => {
  const actions: Array<{ name: string; args: Record<string, unknown> }> = [];
  const scripted = Array.from({ length: 8 }, (_, i) => [
    () =>
      sseOpenAI([
        {
          tool_calls: [
            {
              index: 0,
              id: 'disk_' + i,
              function: { name: actions[i].name, arguments: JSON.stringify(actions[i].args) },
            },
          ],
          finish: 'tool_calls',
        },
      ]),
    sseOpenAI([{ content: '本轮结束', finish: 'stop' }]),
  ]).flat();
  const { store, agent, events } = await createHarness({ scriptedBodies: scripted });
  const kb = store.knowledge,
    space = kb.spaces.get(),
    root = kb.spaces.root(space.id);
  const note = path.join(root, '图文.md');
  fs.writeFileSync(note, '# 流程\n![图](./assets/detail.png)\n排查第一步');
  fs.writeFileSync(path.join(root, '纯文本.txt'), '流程一\n流程二');
  fs.mkdirSync(path.join(root, '归档'));
  const { pdfFixture } = await import('./fixtures/knowledge-samples');
  fs.writeFileSync(path.join(root, '手册.pdf'), pdfFixture());
  await kb.refresh();
  await kb.parsePending();
  const find = (name: string) => store.snapshot().documents.find((d) => d.relativePath === name)!;
  const id = find('图文.md').id,
    txt = find('纯文本.txt').id;
  const patch = (args: Record<string, unknown>) => ({
    name: 'host__documents__patch',
    args: { id, mode: 'append', newContent: '已验证', ...args },
  });
  actions.push(
    patch({ id: find('手册.pdf').id }),
    patch({ mode: 'replace_snippet', oldSnippet: 'detail.png' }),
    patch({}),
    patch({ id: txt }),
    patch({ id: txt }),
    { name: 'host__documents__create', args: { title: '综合沉淀', markdown: '跨文档合并的要点' } },
    patch({}),
    patch({}),
  );
  const session = await agent.createSession();
  async function run(
    allow = false,
    modify?: () => void,
    target?: { spaceId: string; directory: string },
  ) {
    const prior = events.length;
    let completed = false;
    const pending = agent
      .sendMessage({ sessionId: session.id, content: '请处理资料' })
      .finally(() => (completed = true));
    let card: import('../src/agent-types').AgentApprovalCard | undefined;
    for (let i = 0; i < 300 && !completed; i++) {
      const event = events.slice(prior).find((e) => e.kind === 'approval-requested');
      if (event?.kind === 'approval-requested') {
        card = event.card;
        modify?.();
        await agent.respondApproval(card.token, allow, target);
        break;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    const output = await pending;
    return { card, result: output.messages.at(-1)!.toolCalls![0] };
  }
  expect((await run()).result.error).toMatch(/只读|原生笔记/);
  expect((await run()).result.error).toMatch(/图片/);
  const stale = await run(true, () => {
    fs.writeFileSync(note, '外部修改');
  });
  expect(stale.card?.subject).toContain('图文.md');
  expect(stale.result.error).toMatch(/修改|变化/);
  expect(fs.readFileSync(note, 'utf8')).toBe('外部修改');
  const applied = await run(true);
  expect(applied.result.status).toBe('completed');
  expect(fs.readFileSync(path.join(root, '纯文本.txt'), 'utf8')).toContain('已验证');
  await agent.undoDocumentPatch(session.id, applied.card!.token);
  expect(fs.readFileSync(path.join(root, '纯文本.txt'), 'utf8')).toBe('流程一\n流程二');
  const revised = await run(true);
  fs.writeFileSync(path.join(root, '纯文本.txt'), '并发版本');
  await expect(agent.undoDocumentPatch(session.id, revised.card!.token)).rejects.toThrow(
    /修改|版本|变化/,
  );
  const created = await run(true, undefined, { spaceId: space.id, directory: '归档' });
  expect(created.result.status).toBe('completed');
  expect(fs.readFileSync(path.join(root, '归档', '综合沉淀.md'), 'utf8')).toContain(
    '跨文档合并的要点',
  );
  kb.configure(space.id, space.name, 'read-only', true);
  await kb.refresh();
  await kb.parsePending();
  expect((await run()).result.error).toMatch(/只读/);
  kb.configure(space.id, space.name, 'read-write', true);
  await agent.updateSettings({ authorizedSpaces: {} });
  expect((await run()).card).toBeUndefined();
});

test('临时附件隔离、敏感拦截、非视觉阻断和指令校验', async () => {
  const { agent, seenRequests, store } = await createHarness();
  const session = await agent.createSession();
  const att = await agent.attach(
    session.id,
    'example.log',
    new TextEncoder().encode('password=example-only'),
  );
  expect(att.sensitive).toBe(true);
  const remote = await agent.saveProvider({
    name: '云端',
    baseUrl: 'https://example.invalid',
    models: ['plain'],
    defaultModel: 'plain',
    protocol: 'openai-compatible',
    confirmCloudConsent: true,
  });
  await agent.updateSessionModel(session.id, remote.id, 'plain');
  await expect(
    agent.sendMessage({ sessionId: session.id, content: '日志', attachmentIds: [att.id] }),
  ).rejects.toThrow(/敏感/);
  expect(seenRequests).toHaveLength(0);
  await agent.sendMessage({
    sessionId: session.id,
    content: '确认本次发送',
    attachmentIds: [att.id],
    allowSensitive: true,
  });
  expect(JSON.stringify(seenRequests)).toContain('password=example-only');
  await expect(
    agent.sendMessage({ sessionId: session.id, content: '必须重新确认', attachmentIds: [att.id] }),
  ).rejects.toThrow(/敏感/);
  await expect(agent.attach(session.id, 'bad.png', new Uint8Array([12]))).rejects.toThrow();
  const pic = await agent.attach(
    session.id,
    'screen.png',
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+qX3sAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  await expect(
    agent.sendMessage({ sessionId: session.id, content: '截图', attachmentIds: [pic.id] }),
  ).rejects.toThrow(/视觉/);
  const cmd = { trigger: '/ops', name: '排障', template: '分析日志' };
  await expect(
    agent.updateSettings({ commands: [{ ...cmd, trigger: '/audit' }] }),
  ).rejects.toThrow();
  expect((await agent.updateSettings({ commands: [cmd] })).commands).toEqual([cmd]);
  await agent.deleteSession(session.id);
  expect(fs.existsSync(path.join(store.directory, 'agent-attachments', session.id))).toBe(false);
});

import { LocalLedgerImports } from '../electron/ledger-import';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { vi } from 'vitest';

test('本机 MCP 真实 HTTP 和 stdio，口令轮换、来源校验、排队与停用中断', async () => {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = (socket.address() as { port: number }).port;
  socket.close();
  await once(socket, 'close');
  let config = '';
  const { agent, store, ui, globalUiMessages } = await createHarness({
    manual: true,
    mcpDevice: {
      encrypt: (s) => Buffer.from(s).reverse(),
      decrypt: (bytes) => bytes.reverse().toString(),
      bridge: path.resolve('scripts/cwb-mcp-stdio.mjs'),
      copy: async (read) => {
        config = read();
      },
    },
  });
  expect((await agent.state()).mcpRunning).toBe(false);
  await agent.updateSettings({ mcp: { port, write: false } });
  await agent.mcpControl('start');
  await agent.mcpControl('copy', 'stdio');
  const conf = JSON.parse(config).mcpServers['clever-workbench'];
  const body = (method: string, params = {}) =>
    JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const call = (method: string, params = {}, token = conf.env.CWB_MCP_TOKEN, origin = '') =>
    fetch('http://127.0.0.1:' + port + '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + token,
        ...(origin ? { origin } : {}),
      },
      body: body(method, params),
    });
  expect((await call('initialize', {}, 'bad')).status).toBe(401);
  expect((await call('initialize', {}, undefined, 'https://example.invalid')).status).toBe(403);
  expect((await (await call('initialize')).json()).result.capabilities.tools).toBeTruthy();
  const tools = (await (await call('tools/list')).json()).result.tools;
  expect(tools.some((t: any) => !t.annotations.readOnlyHint || t.name === 'agent__ask_user')).toBe(
    false,
  );
  expect(tools.some((t: any) => t.name === 'host.tasks.list')).toBe(true);
  const child = spawn(process.execPath, conf.args, { env: { ...process.env, ...conf.env } });
  let output = '';
  child.stdout.on('data', (s) => (output += s));
  child.stdin.end(body('tools/call', { name: 'host.tasks.list', arguments: {} }) + '\n');
  await once(child, 'close');
  expect(JSON.parse(output).result.content[0].text).toBe('[]');
  const write = () =>
    call('tools/call', { name: 'host.tasks.create', arguments: { title: '审批测试' } })
      .then((r) => r.json())
      .catch(() => null);
  expect((await write()).error).toBeDefined();
  await agent.updateSettings({ mcp: { port, write: true } });
  const first = write(),
    second = write();
  const prompts = () => globalUiMessages.filter((m) => m.kind === 'confirm');
  await vi.waitFor(() => expect(prompts()).toHaveLength(1));
  expect(prompts()[0]).toMatchObject({ mcp: true });
  ui.respond(prompts()[0].token, false);
  await vi.waitFor(() => expect(prompts()).toHaveLength(2));
  ui.respond(prompts()[1].token, true);
  const responses = await Promise.all([first, second]);
  expect(responses.filter((r) => r.result.isError)).toHaveLength(1);
  expect(store.snapshot().tasks).toHaveLength(1);
  const late = write();
  await vi.waitFor(() => expect(prompts()).toHaveLength(3));
  await agent.mcpControl('rotate');
  await late;
  expect((await call('tools/list')).status).toBe(401);
  expect(store.snapshot().tasks).toHaveLength(1);
  await agent.mcpControl('stop');
  expect((await agent.state()).mcpRunning).toBe(false);
});

function toolStep(name: string, args: unknown, id = 'call') {
  return sseOpenAI([
    {
      tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }],
      finish: 'tool_calls',
    },
  ]);
}
const questions = [
  {
    title: '交付方式',
    type: 'single_select',
    options: [{ label: '文档', recommended: true }, { label: '表格' }],
  },
  { title: '范围', type: 'multi_select', options: [{ label: '测试' }, { label: '生产' }] },
  { title: '日期', type: 'text', input: 'date', suggestions: ['本周五'] },
  { title: '补充', type: 'textarea', required: false },
];
test('仅对话可用的澄清在发现模式下可回答、跳过或停止，不遗留待答状态', async () => {
  const ask = toolStep('agent__ask_user', { questions });
  const { agent, broker, events, seenRequests } = await createHarness({
    scriptedBodies: [ask, sseOpenAI([{ content: '收到回答' }]), ask, ask],
    orchestratorOptions: { directToolThreshold: 1 },
  });
  await agent.updateSettings({
    capabilities: { hostWrite: false, hostEdit: false, ledgerWrite: false },
  });
  expect(broker.list(broker.agentCaller()).some((a) => a.id === 'agent__ask_user')).toBe(false);
  const { id } = await agent.createSession();
  for (const mode of ['submit', 'skip', 'stop']) {
    const before = events.length;
    const p = agent.sendMessage({ sessionId: id, content: '请澄清' });
    const pending = () =>
      events.slice(before).find((e) => e.kind === 'clarification' && e.card.status === 'pending');
    await vi.waitFor(() => expect(pending()).toBeDefined());
    const key = (pending() as Extract<AgentEvent, { kind: 'clarification' }>).card.id;
    if (mode === 'submit') {
      await expect(agent.answerQuestions(key, [[], [], [], []])).rejects.toThrow(/第 1/);
      await agent.answerQuestions(key, [['自定义'], ['测试', '生产'], ['本周五'], []]);
    } else if (mode === 'skip') await agent.answerQuestions(key, null);
    else await agent.stopTurn(id);
    const last = (await p).messages.at(-1)!;
    expect(last.timeline).toContainEqual({
      kind: 'ask',
      card: expect.objectContaining({
        status: mode === 'submit' ? 'answered' : mode === 'skip' ? 'skipped' : 'cancelled',
      }),
    });
    if (mode === 'submit') expect(last.content).toBe('收到回答');
  }
  expect(seenRequests[0].tools.some((t: any) => t.function.name === 'agent__ask_user')).toBe(true);
  expect(seenRequests[1].messages.at(-1).content).toContain('本周五');
});

test('关闭工作台时未完成的提问可以退出，旧请求不会再访问已关闭的资料库', async () => {
  const { agent, events } = await createHarness({
    scriptedBodies: [toolStep('agent__ask_user', { questions })],
  });
  const { id } = await agent.createSession();
  const turn = agent.sendMessage({ sessionId: id, content: '请提问' });
  await vi.waitFor(() =>
    expect(events.some((e) => e.kind === 'clarification' && e.card.status === 'pending')).toBe(
      true,
    ),
  );
  agent.dispose();
  const last = (await turn).messages.at(-1);
  expect(last?.status).toBe('stopped');
  expect(last?.timeline).toContainEqual({
    kind: 'ask',
    card: expect.objectContaining({ status: 'cancelled' }),
  });
});

async function waiting(events: AgentEvent[], n = 1) {
  const cards = () => events.flatMap((e) => (e.kind === 'approval-requested' ? [e.card] : []));
  await vi.waitFor(() => expect(cards()).toHaveLength(n), { timeout: 4000 });
  return cards();
}
test('写入批次按用户确认值提交、拒绝其余项、单步撤销与台账开关', async () => {
  let systemId = '';
  const { agent, broker, events, store, seenRequests } = await createHarness({
    scriptedBodies: [
      () =>
        sseOpenAI([
          {
            tool_calls: [
              {
                index: 0,
                id: 'ledger',
                function: {
                  name: 'host__ledger__upsert',
                  arguments: JSON.stringify({
                    kind: 'service',
                    systemId,
                    fields: { name: '初稿' },
                  }),
                },
              },
              {
                index: 1,
                id: 'task',
                function: {
                  name: 'host__tasks__create',
                  arguments: JSON.stringify({ title: '不提交' }),
                },
              },
            ],
            finish: 'tool_calls',
          },
        ]),
      sseOpenAI([{ content: '收到。' }]),
      () =>
        toolStep('host__ledger__upsert', {
          kind: 'account',
          systemId,
          fields: { password: 'mock-private-value' },
        }),
    ],
  });
  systemId = store.mutate({ type: 'system.save', name: '示例' }).createdId!;
  const { id } = await agent.createSession();
  const turn = agent.sendMessage({ sessionId: id, content: '添加记录' });
  const cards = await waiting(events, 2);
  const first = cards.find((c) => c.actionId === 'host.ledger.upsert')!;
  expect(first.batch).toBeTruthy();
  expect(first.batch).toBe(cards[1].batch);
  await agent.respondApproval(first.token, true, undefined, {
    ...first.editable,
    fields: { name: '已核对服务' },
  });
  await agent.respondApproval(cards.find((c) => c !== first)!.token, false);
  const result = await turn;
  expect(result.messages[1].approvals?.[0].error).toBeFalsy();
  expect(store.snapshot().tasks).toHaveLength(0);
  expect(store.snapshot().services[0]?.name).toBe('已核对服务');
  expect(JSON.stringify(seenRequests[1].messages)).toContain('已核对服务');
  expect(JSON.stringify(result.messages[1].toolCalls)).not.toContain('初稿');
  await agent.undoLedger(id, first.token);
  expect(store.snapshot().services).toHaveLength(0);
  const blocked = await agent.sendMessage({ sessionId: id, content: '添加账号' });
  expect(JSON.stringify(blocked.messages)).not.toContain('mock-private-value');
  expect(JSON.stringify(seenRequests.at(-1))).not.toContain('mock-private-value');
  await agent.updateSettings({ capabilities: { ledgerWrite: false } });
  expect(broker.list(broker.agentCaller()).some((a) => a.id === 'host.ledger.upsert')).toBe(false);
  await expect(
    broker.invoke(broker.agentCaller(), 'host.ledger.draft', {
      systemId,
      candidates: [{ kind: 'service', name: '禁止' }],
    }),
  ).rejects.toThrow();
});
test('台账草稿保留候选与可选来源，仅经人工校对与勾选后保存和关联', async () => {
  let systemId = '',
    documentId = '';
  const { agent, events, store, imports, seenRequests } = await createHarness({
    scriptedBodies: [
      () =>
        toolStep('host__ledger__draft', {
          systemId,
          documentId,
          candidates: [{ kind: 'service', name: '示例服务' }],
        }),
    ],
  });
  systemId = store.mutate({ type: 'system.save', name: '示例' }).createdId!;
  documentId = store.mutate({
    type: 'document.create',
    context: {},
    initial: {
      title: '来源笔记',
      markdown: '资料',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const { id } = await agent.createSession();
  const turn = agent.sendMessage({ sessionId: id, content: '整理草稿' });
  await agent.respondApproval((await waiting(events))[0].token, true);
  const out = await turn;
  expect(out.messages[1].approvals?.[0].error).toBeFalsy();
  expect(store.snapshot().services).toHaveLength(0);
  const job = imports.snapshot().job!;
  expect(job?.phase).toBe('review');
  const card = out.messages[1].uiCards?.find((c) => c.actionId === 'host.ledger.draft');
  expect(card).toBeDefined();
  expect(JSON.stringify(await agent.getSession(id))).not.toContain('示例服务');
  expect(seenRequests.length).toBeGreaterThan(1);
  expect(JSON.stringify(seenRequests[1].messages)).not.toContain('示例服务');
  expect(await agent.activateUiCard(id, card!.id)).toEqual({
    opened: false,
    reviewSystemId: systemId,
  });
  expect(job.origins).toContainEqual(expect.objectContaining({ documentId, label: '来源笔记' }));
  const input = {
    id: job.id,
    candidates: job.candidates,
    passwordEdits: {},
    linkDocumentIds: [documentId],
  };
  expect(() => imports.commit(input)).toThrow();
  imports.commit({
    ...input,
    candidates: job.candidates.map((c) => ({ ...c, reviewed: true, environmentIds: [] })),
  });
  const service = store.snapshot().services[0];
  expect(service.name).toBe('示例服务');
  const { documentIds } = await import('../electron/ledger-details');
  expect(documentIds(store.db, 'service', service.id)).toEqual([documentId]);
  await expect(agent.activateUiCard(id, card!.id)).rejects.toThrow(/失效/);
});
test('任务在线微调、计划筛选与重试确认保留写入', async () => {
  const { agent, events, broker, store } = await createHarness({
    scriptedBodies: [
      toolStep('host__tasks__create', {
        title: '测试',
        dueAt: '2022-01-01',
        urgentAt: '2021-12-30',
      }),
    ],
  });
  const { id } = await agent.createSession();
  const turn = agent.sendMessage({ sessionId: id, content: '记一条任务' });
  const [card] = await waiting(events);
  await agent.respondApproval(card.token, true, undefined, {
    ...card.editable,
    title: '调整后的任务',
  });
  const result = await turn;
  expect(
    await broker.invoke(broker.agentCaller(), 'host.tasks.list', { timing: 'overdue' }),
  ).toMatchObject([{ title: '调整后的任务', dueAt: { value: '2022-01-01' } }]);
  const msg = result.messages[0];
  await expect(agent.retryMessage(id, msg.id, '重试', false)).rejects.toThrow(/保留/);
  await agent.retryMessage(id, msg.id, '重试', true);
  expect(store.snapshot().tasks[0].title).toBe('调整后的任务');
});
test('Git 只读预览限当前 ZIP 源和授权目录，拒绝符号链接逃逸', async () => {
  const { agent, dir, store, broker } = await createHarness();
  const { execFileSync } = await import('node:child_process');
  const { selectZipDirectory } = await import('../electron/agent/git');
  const source = path.join(dir, 'sample');
  fs.mkdirSync(source);
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args]);
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(source, 'note.md'), 'git');
  git('add', 'note.md');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('commit', '-q', '-m', '测试变更');
  const run = (name: string, input: Record<string, unknown> = {}) =>
    broker.invoke(broker.agentCaller(), 'tool.zip-text.git-' + name, input);
  await expect(run('branches', { source })).rejects.toThrow(/目录/);
  const spaceId = store.knowledge.spaces.get().id;
  const root = store.knowledge.spaces.root(spaceId);
  fs.symlinkSync(source, path.join(root, 'escape'), 'junction');
  await expect(run('branches', { source: 'escape', spaceId })).rejects.toThrow(/目录/);
  selectZipDirectory(source);
  try {
    const { branch } = (await run('branches')) as { branch: string };
    const commits = (await run('commits', { branch, keyword: '测试' })) as { sha: string }[];
    expect(commits).toHaveLength(1);
    expect(await run('preview', { commits: [commits[0].sha] })).toMatchObject({
      available: ['note.md'],
    });
    await agent.updateSettings({ capabilities: { builtinTools: false } });
    await expect(run('branches')).rejects.toThrow();
  } finally {
    selectZipDirectory();
  }
});

test('知识目录和行号仅对授权资料开放，文本句柄跨工具传递，撤权即失效', async () => {
  let id = '',
    ref = '',
    fileRef = '';
  const extract = (body: any) =>
    String(body.messages.at(-1).content).match(/"\$ref":"([^"]+)"/)?.[1] ?? '';
  const { store, agent, broker, events, seenRequests } = await createHarness({
    scriptedBodies: [
      () => toolStep('host__documents__get', { id }, 'read'),
      (body) =>
        toolStep(
          'tool__config-diff__compare',
          { left: { $ref: (ref = extract(body)) }, right: 'other' },
          'cmp',
        ),
      sseOpenAI([{ content: '比对完毕' }]),
      () => toolStep('tool__config-diff__compare', { left: { $ref: ref }, right: 'other' }, 'cmp2'),
      sseOpenAI([{ content: '无法比对' }]),
      (body) =>
        toolStep(
          'tool__table-data__convert',
          { input: { $ref: (fileRef = extract(body)) } },
          'convert',
        ),
      sseOpenAI([{ content: '转换完毕' }]),
      () => toolStep('host__documents__metadata', { id, tags: ['旧标签'] }),
    ],
  });
  const kb = store.knowledge,
    space = kb.spaces.get(),
    root = kb.spaces.root(space.id);
  const markdown = '# 手册\n流程一\n流程二\n' + '说明文字'.repeat(1900);
  const file = path.join(root, '手册.md');
  fs.writeFileSync(file, markdown);
  await kb.refresh();
  await kb.parsePending();
  id = store.snapshot().documents.find((d) => d.relativePath === '手册.md')!.id;
  const caller = broker.agentCaller();
  const spaces = await broker.invoke(caller, 'host.documents.spaces', {});
  expect(JSON.stringify(spaces)).not.toContain(root);
  expect(spaces).toMatchObject([{ id: space.id, count: 1 }]);
  expect(
    await broker.invoke(caller, 'host.documents.grep', { id, query: '流程[二]', regex: true }),
  ).toMatchObject({ hits: [{ line: 3, column: 1 }] });
  const sessionId = (await agent.createSession()).id;
  const one = await agent.sendMessage({ sessionId, content: '比较' });
  expect(ref).toBeTruthy();
  expect(one.messages[1].toolCalls?.at(-1)).toMatchObject({
    status: 'completed',
    output: { added: 1 },
  });
  expect(seenRequests.length).toBeGreaterThan(1);
  await agent.setExcluded('document', id, true);
  await expect(
    broker.invoke(caller, 'host.documents.grep', { id, query: '流程' }),
  ).rejects.toThrow();
  const two = await agent.sendMessage({ sessionId, content: '复用' });
  expect(two.messages.at(-1)?.toolCalls?.[0].status).toBe('failed');
  const fileToken = await agent.attach(sessionId, 'log.csv', Buffer.from('key,value\nrow,42\n'));
  const three = await agent.sendMessage({
    sessionId,
    content: '转换',
    attachmentIds: [fileToken.id],
  });
  expect(fileRef).toBeTruthy();
  expect(three.messages.at(-1)?.toolCalls?.[0]).toMatchObject({
    status: 'completed',
    output: { rows: 1 },
  });
  await agent.setExcluded('document', id, false);
  const turn = agent.sendMessage({ sessionId, content: '打标签' });
  const [card] = await waiting(events);
  await agent.respondApproval(card.token, true, undefined, { id, tags: ['新标签'] });
  await turn;
  expect(store.document(id).tags).toContain('新标签');
  expect(fs.readFileSync(file, 'utf8')).toBe(markdown);
});

test('轻量辅助模型单独生成标题，删除后回到对话模型', async () => {
  const { agent, provider, seenRequests } = await createHarness({
    scriptedBodies: [
      sseOpenAI([{ content: '回答' }]),
      sseOpenAI([{ content: '独立标题' }]),
      sseOpenAI([{ content: '完成' }]),
      sseOpenAI([{ content: '回退标题' }]),
    ],
  });
  const helper = await agent.saveProvider({
    name: '标题服务',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:18120/v1',
    models: ['title-mini'],
    defaultModel: 'title-mini',
  });
  await agent.updateSettings({
    defaultProviderId: provider.id,
    defaultModel: 'gpt-test',
    helper: { providerId: helper.id, model: 'title-mini' },
  });
  const first = await agent.createSession();
  expect((await agent.sendMessage({ sessionId: first.id, content: '测试辅助服务' })).title).toBe(
    '独立标题',
  );
  expect(seenRequests.map((m) => m.model)).toEqual(['gpt-test', 'title-mini']);
  await agent.deleteProvider(helper.id);
  const second = await agent.createSession();
  expect(
    (
      await agent.sendMessage({
        sessionId: second.id,
        content: '测试未配置辅助模型时的标题处理'.repeat(4),
      })
    ).title,
  ).toBe('回退标题');
  expect(seenRequests.slice(-2).map((m) => m.model)).toEqual(['gpt-test', 'gpt-test']);
});

test('任务元数据经审批后可联动标签、计划、归属、完成和重开，正文保持不变', async () => {
  const { emptyContent } = await import('../src/domain');
  let id = '',
    systemId = '';
  const finish = sseOpenAI([{ content: '完成' }]);
  const { store, agent, broker, events } = await createHarness({
    scriptedBodies: [
      () =>
        toolStep(
          'host__tasks__update',
          {
            id,
            systemId,
            tags: ['发布'],
            status: 'completed',
            dueAt: '2024-05-01',
            urgentAt: '2024-04-29',
          },
          'done',
        ),
      finish,
      () => toolStep('host__tasks__update', { id, status: 'open' }, 'reopen'),
      finish,
    ],
  });
  systemId = store.mutate({ type: 'system.save', name: '目标系统' }).createdId!;
  store.mutate({ type: 'task-tag.save', name: '发布', color: 'blue' });
  id = store.mutate({
    type: 'task.create',
    draft: { title: '计划', content: emptyContent(), markdown: '部署说明', projectId: null },
  }).createdId!;
  const sessionId = (await agent.createSession()).id;
  for (const [index, status] of ['completed', 'open'].entries()) {
    const turn = agent.sendMessage({ sessionId, content: status });
    const cards = await waiting(events, index + 1);
    await agent.respondApproval(cards[index].token, true);
    const out = await turn;
    expect(out.messages.at(-1)?.approvals?.[0].error).toBeFalsy();
    expect(
      await broker.invoke(broker.agentCaller(), 'host.tasks.list', {
        tag: '发布',
        status,
        from: 0,
        to: Date.now() + 1000,
      }),
    ).toMatchObject([
      {
        id,
        systemId,
        status,
        tags: ['发布'],
        dueAt: { value: '2024-05-01' },
        urgentAt: { value: '2024-04-29' },
      },
    ]);
    expect(store.task(id).markdown).toBe('部署说明');
  }
});
test('单条台账修改保留未提及字段，审批期间有并发修改则拒绝落盘', async () => {
  let id = '',
    systemId = '';
  const change = () =>
    toolStep('host__ledger__upsert', { id, systemId, kind: 'service', fields: { name: '修订后' } });
  const { store, agent, events } = await createHarness({
    scriptedBodies: [change, sseOpenAI([{ content: '已修改' }]), change],
  });
  systemId = store.mutate({ type: 'system.save', name: '支付' }).createdId!;
  id = store.mutate({
    type: 'service.save',
    name: '原名称',
    systemId,
    repository: 'repo-example',
    notes: '重要信息',
  }).createdId!;
  const sessionId = (await agent.createSession()).id;
  const first = agent.sendMessage({ sessionId, content: '调整名称' });
  const [card] = await waiting(events);
  expect(JSON.stringify(card.diffLines)).toContain('原名称');
  await agent.respondApproval(card.token, true);
  await first;
  expect(store.snapshot().services[0]).toMatchObject({
    name: '修订后',
    notes: '重要信息',
    repository: 'repo-example',
  });
  await agent.undoLedger(sessionId, card.token);
  expect(store.snapshot().services[0].name).toBe('原名称');
  const second = agent.sendMessage({ sessionId, content: '再改' });
  const next = (await waiting(events, 2))[1];
  store.mutate({ type: 'service.save', id, systemId, name: '并发修改' });
  await agent.respondApproval(next.token, true);
  const out = await second;
  expect(out.messages.at(-1)?.approvals?.[0].error).toMatch(/变化/);
  expect(store.snapshot().services[0].name).toBe('并发修改');
});
