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
import { readBundledGuidance } from '../electron/guidance';
import { loadMarkdown } from '../src/shared/markdown';
import { AgentService } from '../electron/agent/service';
import { toolFixture } from './tool-package-fixture';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

// Deterministic semantic mock embedding: maps topics to orthogonal basis vectors
function fakeVector(text: string): number[] {
  const s = text.toLowerCase();
  return [
    /超时|timeout|慢查询|排查|卡顿/.test(s) ? 0.95 : 0.05,
    /redis|缓存|哨兵/.test(s) ? 0.95 : 0.05,
    /mysql|数据库|主从|从库/.test(s) ? 0.95 : 0.05,
    /备份|恢复|加密/.test(s) ? 0.95 : 0.05,
  ];
}

async function setupKnowledge() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-rag-'));
  const store = new Store(dir);
  const vault = new Vault(store);
  await vault.initialize('master-pass');
  const registry = new ActionRegistry();
  const repo = new ToolRepository(store);
  const ui = new ActionUI(() => {});
  const hostActions = new HostActions(store, registry, ui, async (md) => loadMarkdown(md).content);
  const broker = new ActionBroker({
    registry,
    generation: () => store.generation,
    guard: (gen) => {
      if (gen !== store.generation) throw Error('代次已变化');
    },
    open: () => ({ opened: true }),
    host: (action, input, ctx) => hostActions.execute(action, input, ctx),
    external: () => ({ ok: true }),
  });

  const embeddedTexts: string[] = [];
  const sendFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (u.endsWith('/embeddings')) {
      const inputs: string[] = Array.isArray(body.input) ? body.input : [String(body.input)];
      embeddedTexts.push(...inputs);
      return new Response(
        JSON.stringify({
          data: inputs.map((t, index) => ({ index, embedding: fakeVector(t) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const guidance = await readBundledGuidance(path.resolve('content/guidance'));
  const agent = new AgentService({
    store,
    vault,
    registry,
    broker,
    ui,
    hostActions,
    getGuidance: async () => guidance,
    sendFetch,
  });

  cleanup.push(() => {
    agent.dispose();
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { store, vault, registry, repo, broker, agent, embeddedTexts };
}

test('host:ledger:detail 与外部工具 host:ledger:read 隔离，返回非凭据详情并严禁暴露 Vault 明文', async () => {
  const { store, vault, registry, repo, broker } = await setupKnowledge();
  const sysId = store.mutate({
    type: 'system.save',
    name: '订单核心系统',
    url: 'https://order.internal',
    notes: '核心交易链路',
  }).createdId!;
  const envId = store.mutate({ type: 'environment.save', systemId: sysId, name: '生产' }).createdId!;
  store.mutate({
    type: 'service.save',
    systemId: sysId,
    name: 'order-api',
    repository: 'git@git.internal:core/order-api.git',
    notes: 'Java 21',
  });
  store.mutate({
    type: 'resource.save',
    systemId: sysId,
    environmentId: envId,
    kind: 'database',
    name: '订单主库',
    address: '10.20.30.40',
    port: '3306',
    notes: '从库用于报表',
  });
  const accountId = store.mutate({
    type: 'account.save',
    environmentId: envId,
    name: '只读账号',
    username: 'order_ro',
    notes: '仅允许查询',
  }).createdId!;
  vault.save(accountId, 'password', 'SUPER_SECRET_DB_PASS_999');
  vault.save(accountId, 'token', 'SUPER_SECRET_TOKEN_888');

  // External tool holding ONLY host:ledger:read CANNOT invoke host.ledger.system-detail
  const extPkg = await inspectToolPackage(
    await toolFixture({ id: 'ext-reader', name: '外部读取', permissions: ['host:ledger:read'] }),
  );
  await repo.install(extPkg);
  registry.replaceTools(repo.installed());

  const extCaller = broker.caller('ext-reader');
  await expect(
    broker.invoke(extCaller, 'host.ledger.system-detail', { systemId: sysId }),
  ).rejects.toThrow(/权限/);
  const extSummary = await broker.invoke(extCaller, 'host.ledger.system-summary', {
    systemId: sysId,
  });
  expect(JSON.stringify(extSummary)).not.toContain('10.20.30.40');
  expect(JSON.stringify(extSummary)).not.toContain('order_ro');

  // Agent with host:ledger:detail sees rich non-secret details + account username/secretKinds, NEVER plaintext secret
  const agentCaller = broker.agentCaller('workbench-chat');
  const detail = (await broker.invoke(agentCaller, 'host.ledger.system-detail', {
    systemId: sysId,
  })) as any;
  expect(detail.services[0].repository).toBe('git@git.internal:core/order-api.git');
  expect(detail.resources[0].address).toBe('10.20.30.40');
  expect(detail.accounts[0]).toMatchObject({
    name: '只读账号',
    username: 'order_ro',
    notes: '仅允许查询',
    secretKinds: expect.arrayContaining(['password', 'token']),
  });
  expect(JSON.stringify(detail)).not.toContain('SUPER_SECRET_DB_PASS_999');
  expect(JSON.stringify(detail)).not.toContain('SUPER_SECRET_TOKEN_888');
});

test('技术文档大纲/分段读取（跳过本地图片）、内置操作指引查询与敏感对象彻底排除', async () => {
  const { store, broker, agent } = await setupKnowledge();
  const visibleSys = store.mutate({ type: 'system.save', name: '公开订单系统' }).createdId!;
  const secretSys = store.mutate({ type: 'system.save', name: '高敏清算系统' }).createdId!;

  const assetFile = 'a'.repeat(64) + '.png';
  fs.writeFileSync(path.join(store.directory, 'assets', assetFile), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const longDoc = store.mutate({
    type: 'document.create',
    context: { systemId: visibleSys },
    initial: {
      title: '线上排障手册',
      markdown:
        '# 一、现象\n接口返回 ERR_CONN_REFUSED\n![架构图](workbench-asset://image/' +
        assetFile +
        ')\n# 二、处理步骤\n重启连接池并检查 10.20.30.40',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const excludedDoc = store.mutate({
    type: 'document.create',
    context: { systemId: visibleSys },
    initial: {
      title: '机密临时记录',
      markdown: 'ONLY_IN_EXCLUDED_DOC',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const secretSysDoc = store.mutate({
    type: 'document.create',
    context: { systemId: secretSys },
    initial: {
      title: '清算系统拓扑',
      markdown: 'ONLY_IN_SECRET_SYS',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  store.mutate({
    type: 'task.create',
    draft: {
      title: '清算敏感任务',
      projectId: null,
      systemId: secretSys,
      markdown: 'SECRET_TASK_BODY',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  });

  await agent.setExcluded('system', secretSys, true);
  await agent.setExcluded('document', excludedDoc, true);

  const caller = broker.agentCaller('workbench-chat');

  // Outline & section read replace local workbench-asset image with placeholder
  const outline = (await broker.invoke(caller, 'host.documents.outline', { id: longDoc })) as any;
  expect(outline.sections).toHaveLength(2);
  const sec0 = (await broker.invoke(caller, 'host.documents.read-section', {
    id: longDoc,
    sectionIndex: 0,
  })) as any;
  expect(sec0.text).toContain('[图片：架构图]');
  expect(sec0.text).not.toContain('workbench-asset://');

  // Builtin operation guidance is readable
  const guides = (await broker.invoke(caller, 'host.guidance.list', { keyword: '备份' })) as any[];
  expect(guides.length).toBeGreaterThan(0);
  const guideDetail = (await broker.invoke(caller, 'host.guidance.get', {
    id: guides[0].id,
  })) as any;
  expect(guideDetail.steps.length).toBeGreaterThan(0);

  // Excluded system & excluded doc are completely invisible across EVERY Agent host read action!
  const systems = (await broker.invoke(caller, 'host.ledger.systems', {})) as any[];
  expect(systems.map((s) => s.id)).toEqual([visibleSys]);
  await expect(
    broker.invoke(caller, 'host.ledger.system-detail', { systemId: secretSys }),
  ).rejects.toThrow(/禁止/);
  await expect(broker.invoke(caller, 'host.documents.get', { id: excludedDoc })).rejects.toThrow(
    /禁止/,
  );
  await expect(broker.invoke(caller, 'host.documents.get', { id: secretSysDoc })).rejects.toThrow(
    /禁止/,
  );
  const docs = (await broker.invoke(caller, 'host.documents.list', {})) as any[];
  expect(docs.map((d) => d.id)).toEqual([longDoc]);
  const tasks = (await broker.invoke(caller, 'host.tasks.list', {})) as any[];
  expect(tasks).toEqual([]);
  const search = (await broker.invoke(caller, 'host.search.query', { query: '清算' })) as any[];
  expect(search).toEqual([]);
});

test('解耦 Embedding 配置、关键词降级、混合 RRF 检索、排除对象不外发与换模型重建', async () => {
  const { store, broker, agent, embeddedTexts } = await setupKnowledge();
  const sysId = store.mutate({ type: 'system.save', name: '支付网关' }).createdId!;
  const secretSys = store.mutate({ type: 'system.save', name: '绝密风控' }).createdId!;

  const timeoutDoc = store.mutate({
    type: 'document.create',
    context: { systemId: sysId },
    initial: {
      title: '支付网关慢查询复盘',
      markdown: '上游网关响应缓慢，调整连接池参数解决。错误码 ERR_GW_504，节点 10.99.88.77。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  store.mutate({
    type: 'document.create',
    context: { systemId: secretSys },
    initial: {
      title: '绝密风控规则',
      markdown: 'NEVER_SEND_TO_EMBEDDING_API',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  });
  await agent.setExcluded('system', secretSys, true);

  const caller = broker.agentCaller('workbench-chat');

  // 1. Before configuring Embedding, search gracefully degrades to keyword mode and finds exact error code
  const kwRes = (await broker.invoke(caller, 'host.knowledge.search', {
    query: 'ERR_GW_504',
  })) as any;
  expect(kwRes.mode).toBe('keyword');
  expect(kwRes.hits[0].objectId).toBe(timeoutDoc);
  expect(kwRes.hits[0].snippet).toContain('ERR_GW_504');

  // 2. Anthropic provider cannot be chosen as Embedding provider
  const anthropic = await agent.saveProvider({
    name: 'Claude',
    protocol: 'anthropic',
    baseUrl: 'https://anthropic.example.invalid',
    models: ['claude-sonnet-4-5'],
    defaultModel: 'claude-sonnet-4-5',
    confirmCloudConsent: true,
  });
  await expect(
    agent.saveEmbedding({
      enabled: true,
      source: 'provider',
      providerId: anthropic.id,
      model: 'text-embedding-3-small',
      confirmCloudConsent: true,
    }),
  ).rejects.toThrow(/Anthropic/);

  // 3. Remote custom Embedding requires explicit cloud consent
  await expect(
    agent.saveEmbedding({
      enabled: true,
      source: 'custom',
      providerId: null,
      baseUrl: 'https://embed.example.invalid/v1',
      model: 'embed-v1',
      apiKey: 'sk-embed',
    }),
  ).rejects.toThrow(/外发告知/);

  // 4. Enable decoupled Embedding (loopback), rebuild index -> hybrid semantic search works & excluded doc NEVER sent!
  await agent.saveEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'http://127.0.0.1:18081/v1',
    model: 'embed-v1',
    apiKey: 'sk-embed',
  });
  const status = await agent.rebuildIndex();
  expect(status.mode).toBe('hybrid');
  expect(status.vectorCount).toBeGreaterThan(0);
  expect(embeddedTexts.join('\n')).not.toContain('NEVER_SEND_TO_EMBEDDING_API');

  // Pure semantic query ("卡顿 timeout" does NOT appear literally in doc, matched via vector!)
  const hybridRes = (await broker.invoke(caller, 'host.knowledge.search', {
    query: '卡顿 timeout',
  })) as any;
  expect(hybridRes.mode).toBe('hybrid');
  expect(hybridRes.hits.some((h: any) => h.objectId === timeoutDoc)).toBe(true);
  expect(hybridRes.hits.some((h: any) => h.title.includes('绝密'))).toBe(false);

  // 5. Pause degrades to keyword mode immediately
  await agent.pauseIndex(true);
  const pausedRes = (await broker.invoke(caller, 'host.knowledge.search', {
    query: '10.99.88.77',
  })) as any;
  expect(pausedRes.mode).toBe('keyword');
  expect(pausedRes.hits[0].objectId).toBe(timeoutDoc);

  // 6. Switch Embedding model clears stale vectors and rebuilds under new model
  await agent.pauseIndex(false);
  await agent.saveEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'http://127.0.0.1:18081/v1',
    model: 'embed-v2',
  });
  const rebuilt = await agent.rebuildIndex();
  expect(rebuilt.embeddingModel).toBe('embed-v2');
  expect(rebuilt.vectorCount).toBeGreaterThan(0);
});

test('host:knowledge:read 隔离外部工具、search 遵循分域开关、无空格中文自然句检索、代码块 # 不误判标题、排除即清、清除回收站后可清理、换地址不泄露旧密钥', async () => {
  const seenEmbedAuthHeaders: Array<{ url: string; auth: string | null }> = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-rag-edge-'));
  const store = new Store(dir);
  const vault = new Vault(store);
  await vault.initialize('master-pass');
  const registry = new ActionRegistry();
  const repo = new ToolRepository(store);
  const ui = new ActionUI(() => {});
  const hostActions = new HostActions(store, registry, ui, async (md) => loadMarkdown(md).content);
  const broker = new ActionBroker({
    registry,
    generation: () => store.generation,
    guard: (gen) => {
      if (gen !== store.generation) throw Error('代次已变化');
    },
    open: () => ({ opened: true }),
    host: (action, input, ctx) => hostActions.execute(action, input, ctx),
    external: () => ({ ok: true }),
  });
  const agent = new AgentService({
    store,
    vault,
    registry,
    broker,
    ui,
    hostActions,
    getGuidance: async () => null,
    sendFetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      seenEmbedAuthHeaders.push({ url: String(url), auth: headers.get('authorization') });
      const body = JSON.parse(String(init?.body ?? '{}'));
      const inputs: string[] = Array.isArray(body.input) ? body.input : [String(body.input)];
      return new Response(
        JSON.stringify({
          data: inputs.map((t, index) => ({ index, embedding: fakeVector(t) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  cleanup.push(() => {
    agent.dispose();
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sysId = store.mutate({ type: 'system.save', name: '交易网关' }).createdId!;
  const docId = store.mutate({
    type: 'document.create',
    context: { systemId: sysId },
    initial: {
      title: '支付网关慢查询排查记录',
      markdown: [
        '# 一、现象描述',
        '```bash',
        '# 这行是代码块里的注释，不是 Markdown 标题',
        'curl -I https://example.internal',
        '```',
        '上次支付网关慢查询是因为连接池被打满导致超时。',
        '# 二、恢复方案',
        '扩容连接池并重启实例。',
      ].join('\n'),
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  store.mutate({
    type: 'task.create',
    draft: {
      title: '跟进交易网关超时',
      projectId: null,
      systemId: sysId,
      markdown: '核查慢查询指标',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  });

  // 1. External tool holding host:search:read CANNOT call host.knowledge.search!
  const extPkg = await inspectToolPackage(
    await toolFixture({
      id: 'ext-search',
      name: '外部搜索工具',
      permissions: ['host:search:read', 'host:ledger:read', 'host:documents:read'],
    }),
  );
  await repo.install(extPkg);
  registry.replaceTools(repo.installed());
  await expect(
    broker.invoke(broker.caller('ext-search'), 'host.knowledge.search', { query: '慢查询' }),
  ).rejects.toThrow(/权限/);

  // 2. Outline skips `# comment` inside fenced code block
  const agentCaller = broker.agentCaller('workbench-chat');
  const outline = (await broker.invoke(agentCaller, 'host.documents.outline', { id: docId })) as any;
  expect(outline.sections.map((s: any) => s.title)).toEqual(['一、现象描述', '二、恢复方案']);

  // 3. Unspaced Chinese natural sentence hits in keyword fallback mode
  const kwNatural = (await broker.invoke(agentCaller, 'host.knowledge.search', {
    query: '上次支付网关慢查询是怎么排查的',
  })) as any;
  expect(kwNatural.mode).toBe('keyword');
  expect(kwNatural.hits.some((h: any) => h.objectId === docId)).toBe(true);

  // 4. host.search.query respects category toggles (documentsRead / tasksRead)
  await agent.updateSettings({ capabilities: { documentsRead: false, tasksRead: false } });
  const filteredSearch = (await broker.invoke(agentCaller, 'host.search.query', {
    query: '网关',
  })) as any[];
  expect(filteredSearch.some((r) => r.kind === 'document' || r.kind === 'task')).toBe(false);
  expect(filteredSearch.some((r) => r.kind === 'system')).toBe(true);
  await agent.updateSettings({ capabilities: { documentsRead: true, tasksRead: true } });

  // 5. Immediate exclusion removes existing chunks/vectors before rebuild
  await agent.saveEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'http://127.0.0.1:18085/v1',
    model: 'embed-v1',
    apiKey: 'sk-saved-embed-secret',
  });
  await agent.rebuildIndex();
  await agent.setExcluded('document', docId, true);
  const afterExclude = (await broker.invoke(agentCaller, 'host.knowledge.search', {
    query: '支付网关慢查询',
  })) as any;
  expect(afterExclude.hits.some((h: any) => h.objectId === docId)).toBe(false);

  // 6. Changing baseUrl in testEmbedding MUST NOT leak stored Vault API Key!
  seenEmbedAuthHeaders.length = 0;
  await agent.testEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'http://127.0.0.1:18086/v1',
    model: 'embed-v1',
  });
  expect(seenEmbedAuthHeaders).toEqual([
    { url: 'http://127.0.0.1:18086/v1/embeddings', auth: null },
  ]);

  // 7. Purging excluded document cleans up ID; removing non-existent ID from excluded list also works
  store.mutate({ type: 'document.delete', id: docId });
  store.mutate({ type: 'document.purge', id: docId });
  agent.onDocumentPurged(docId);
  expect((await agent.state()).settings.excludedDocumentIds).not.toContain(docId);
  await agent.setExcluded('document', 'already-gone-doc', false);
});
