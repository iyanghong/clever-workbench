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
  const repo = new ToolRepository(store);
  const globalUiMessages: ActionMessage[] = [];
  const ui = new ActionUI((msg) => {
    globalUiMessages.push(msg);
    if (msg.kind === 'navigate') ui.respond(msg.token, true);
    if (msg.kind === 'confirm') ui.respond(msg.token, false);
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
  };
}

test('多轮流式对话、代次本机持久化、会话搜索/重命名/清理与云端外发告知拦截', async () => {
  const { agent, dir, seenRequests } = await createHarness({
    scriptedBodies: [
      sseOpenAI([{ content: '第一句，' }, { content: '第二句。', finish: 'stop' }]),
    ],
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
  await expect(
    agent.sendMessage({ sessionId: cloudSession.id, content: '你好' }),
  ).rejects.toThrow(/外发告知/);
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
  await repo.install(
    await makeTool('chain-writer', ['host:documents:write'], 'run', 'write'),
  );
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
