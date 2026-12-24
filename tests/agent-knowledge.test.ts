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

async function setupKnowledge(authorize=true) {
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

  if (authorize)
    await agent.updateSettings({ authorizedSpaces: { [store.knowledge.spaces.get().id]: 'all' } });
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

  await agent.updateSettings({ authorizedSpaces: { [store.knowledge.spaces.get().id]: 'all' } });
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
  await store.knowledge.trash(docId, (filename) => fs.promises.unlink(filename));
  agent.onDocumentPurged(docId);
  expect((await agent.state()).settings.excludedDocumentIds).not.toContain(docId);
  await agent.setExcluded('document', 'already-gone-doc', false);
});

test('结构感知分块跳过代码块井号、返回长文档多段证据，并按实体粒度建台账块附零 Token 上下文头', async () => {
  const { store, broker, agent } = await setupKnowledge();
  const sysId = store.mutate({
    type: 'system.save',
    name: '数字运营平台',
    notes: '核心业务底座',
  }).createdId!;
  const envId = store.mutate({
    type: 'environment.save',
    systemId: sysId,
    name: '生产',
  }).createdId!;
  store.mutate({
    type: 'resource.save',
    systemId: sysId,
    environmentId: envId,
    kind: 'database',
    name: '核心业务库',
    address: '172.16.160.165',
    port: '3306',
    notes: '存放账号表 top_employee',
  });
  const docId = store.mutate({
    type: 'document.create',
    context: { systemId: sysId },
    initial: {
      title: '被锁账号解锁',
      markdown: [
        '# 一、排查锁定原因',
        '```bash',
        '# 代码块中的井号注释绝不能变成章节标题',
        'mysql -h 172.16.160.165 -u admin',
        '```',
        '账号被锁通常因为连续输错密码触发风控锁定标志 islock。',
        '',
        '# 二、执行解锁语句',
        '确认工单后更新 top_employee 表中对应用户的锁定标志 islock，并检查回滚语句。',
      ].join('\n'),
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;

  await agent.rebuildIndex();
  const agentCaller = broker.agentCaller('workbench-chat');

  // 1. Multi-section evidence from the SAME document, without `# comment` becoming a fake heading!
  const res = (await broker.invoke(agentCaller, 'host.knowledge.search', {
    query: 'islock 解锁',
    kind: 'document',
    limit: 10,
  })) as any;
  const docHits = res.hits.filter((h: any) => h.objectId === docId);
  expect(docHits.length).toBeGreaterThanOrEqual(2);
  expect(docHits.map((h: any) => h.section)).toEqual(
    expect.arrayContaining(['一、排查锁定原因', '二、执行解锁语句']),
  );
  expect(docHits.some((h: any) => String(h.section).includes('代码块中的井号注释'))).toBe(false);
  expect(docHits[0].systemName).toBe('数字运营平台');

  // 2. Zero-Token structured context header allows finding a doc by its system name even when doc body lacks it!
  const bySystemRes = (await broker.invoke(agentCaller, 'host.knowledge.search', {
    query: '数字运营平台 top_employee',
    kind: 'document',
  })) as any;
  expect(bySystemRes.hits.some((h: any) => h.objectId === docId)).toBe(true);

  // 3. Per-entity ledger chunks exist independently (overview + resource)
  const ledgerRes = (await broker.invoke(agentCaller, 'host.knowledge.search', {
    query: '172.16.160.165 核心业务库',
    kind: 'ledger',
  })) as any;
  expect(
    ledgerRes.hits.some((h: any) => h.objectId === sysId && h.title.includes('核心业务库')),
  ).toBe(true);
});

test('分块结构升级后本地文本免费重建；云端 Embedding 不静默扣费并提示重算，本机 Ollama 自动重算', async () => {
  const { store, agent, embeddedTexts } = await setupKnowledge();
  store.mutate({
    type: 'document.create',
    initial: {
      title: '缓存雪崩应急手册',
      markdown: '检查 Redis 缓存击穿与热点 key 过期时间。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  });

  // Cloud Embedding enabled with legacy v1 chunk schema marker
  await agent.saveEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'https://cloud-embed.example.invalid/v1',
    model: 'cloud-embed-v1',
    apiKey: 'sk-cloud-123',
    confirmCloudConsent: true,
  });
  await agent.index.whenIdle();
  // Simulate pre-existing legacy v1 chunks + vectors stored before upgrade
  agent.localDb.setMeta('chunkSchemaVersion', '1');
  embeddedTexts.length = 0;

  // Reading state triggers free local schema upgrade WITHOUT firing any cloud embedding request!
  // Also verify this holds even when Vault is LOCKED (cloud deferral runs before decrypting API key).
  const { vault } = await (async () => {
    const { store: s2, vault: v2, agent: a2, embeddedTexts: emb2 } = await setupKnowledge();
    s2.mutate({
      type: 'document.create',
      initial: {
        title: '锁库降级验证',
        markdown: '验证锁定凭据时升级索引结构仍设置 needsVectorRebuild。',
        content: { type: 'doc', content: [{ type: 'paragraph' }] },
      },
    });
    await a2.saveEmbedding({
      enabled: true,
      source: 'custom',
      providerId: null,
      baseUrl: 'https://cloud-locked.example.invalid/v1',
      model: 'cloud-embed-v1',
      apiKey: 'sk-locked-cloud',
      confirmCloudConsent: true,
    });
    await a2.index.whenIdle();
    a2.localDb.setMeta('chunkSchemaVersion', '1');
    emb2.length = 0;
    v2.lock();
    const lockedState = await a2.state();
    expect(emb2).toHaveLength(0);
    expect(lockedState.indexStatus.needsVectorRebuild).toBe(true);
    expect(lockedState.indexStatus.mode).toBe('keyword');
    return { vault: v2 };
  })();
  expect(vault.status().unlocked).toBe(false);

  const upgradedState = await agent.state();
  expect(embeddedTexts).toHaveLength(0);
  expect(upgradedState.indexStatus.needsVectorRebuild).toBe(true);
  expect(upgradedState.indexStatus.mode).toBe('keyword');
  expect(upgradedState.indexStatus.chunkCount).toBeGreaterThan(0);
  expect(upgradedState.indexStatus.vectorCount).toBe(0);

  // Explicit rebuildIndex recomputes cloud vectors and clears needsVectorRebuild
  const rebuilt = await agent.rebuildIndex();
  expect(embeddedTexts.length).toBeGreaterThan(0);
  expect(rebuilt.needsVectorRebuild).toBe(false);
  expect(rebuilt.mode).toBe('hybrid');

  // Local loopback Ollama auto-recomputes vectors on schema upgrade!
  await agent.saveEmbedding({
    enabled: true,
    source: 'ollama',
    providerId: null,
    baseUrl: 'http://127.0.0.1:11434',
    model: 'bge-m3',
  });
  await agent.index.whenIdle();
  agent.localDb.setMeta('chunkSchemaVersion', '1');
  const ollamaUpgraded = await agent.state();
  expect(ollamaUpgraded.indexStatus.needsVectorRebuild).toBe(false);
  expect(ollamaUpgraded.indexStatus.chunkSchemaVersion).toBe(3);
});

test('host.tasks.get、host.ledger.search-assets 与 host.documents.references 遵守权控隔离、排除名单与无明文凭据红线', async () => {
  const { store, vault, registry, repo, broker, agent } = await setupKnowledge();
  const sysA = store.mutate({ type: 'system.save', name: '数字运营系统' }).createdId!;
  const sysB = store.mutate({ type: 'system.save', name: '公共数据底座' }).createdId!;
  const sysSecret = store.mutate({ type: 'system.save', name: '高敏资金系统' }).createdId!;

  const envB = store.mutate({ type: 'environment.save', systemId: sysB, name: '生产' }).createdId!;
  const envSec = store.mutate({
    type: 'environment.save',
    systemId: sysSecret,
    name: '生产',
  }).createdId!;

  const dbB = store.mutate({
    type: 'resource.save',
    systemId: sysB,
    environmentId: envB,
    kind: 'database',
    name: '共享运营主库',
    address: '172.16.160.165',
    port: '3306',
    notes: '含 top_employee 账号表',
  }).createdId!;
  store.mutate({
    type: 'resource.save',
    systemId: sysSecret,
    environmentId: envSec,
    kind: 'database',
    name: '高敏资金库',
    address: '172.16.160.165',
    port: '3306',
  });
  const acctB = store.mutate({
    type: 'account.save',
    environmentId: envB,
    resourceId: dbB,
    name: '运维只读',
    username: 'ops_reader',
    notes: '排障专用',
  }).createdId!;
  vault.save(acctB, 'password', 'NEVER_LEAK_CROSS_SYS_PASS_123');

  const docId = store.mutate({
    type: 'document.create',
    context: { systemId: null },
    initial: {
      title: '通用 MySQL 解锁手册',
      markdown: '通用操作步骤',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  store.mutate({
    type: 'service.save',
    systemId: sysA,
    name: 'digital-ops-api',
    documentIds: [docId],
  });
  store.mutate({
    type: 'service.save',
    systemId: sysSecret,
    name: 'fund-core-api',
    documentIds: [docId],
  });

  const taskId = store.mutate({
    type: 'task.create',
    draft: {
      title: '排查 172.16.160.165 锁账号问题',
      projectId: null,
      systemId: sysA,
      markdown: '完整 SQL 步骤：`SELECT * FROM top_employee` ![截图](workbench-asset://img-1.png)',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const secretTaskId = store.mutate({
    type: 'task.create',
    draft: {
      title: '资金系统秘密任务',
      projectId: null,
      systemId: sysSecret,
      markdown: '绝密内容',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;

  await agent.setExcluded('system', sysSecret, true);

  // External tool holding ONLY host:ledger:read CANNOT invoke search-assets or references!
  const extPkg = await inspectToolPackage(
    await toolFixture({
      id: 'ext-min-ledger',
      name: '最小台账读取',
      permissions: ['host:ledger:read', 'host:documents:read'],
    }),
  );
  await repo.install(extPkg);
  registry.replaceTools(repo.installed());
  await expect(
    broker.invoke(broker.caller('ext-min-ledger'), 'host.ledger.search-assets', {
      address: '172.16.160.165',
    }),
  ).rejects.toThrow(/权限/);
  await expect(
    broker.invoke(broker.caller('ext-min-ledger'), 'host.documents.references', { id: docId }),
  ).rejects.toThrow(/权限/);

  const agentCaller = broker.agentCaller('workbench-chat');

  // 1. host.tasks.get reads full task Markdown with local image stripped; blocks excluded system task
  const taskDetail = (await broker.invoke(agentCaller, 'host.tasks.get', { id: taskId })) as any;
  expect(taskDetail.systemName).toBe('数字运营系统');
  expect(taskDetail.markdown).toContain('SELECT * FROM top_employee');
  expect(taskDetail.markdown).not.toContain('workbench-asset://');
  expect(taskDetail.markdown).toContain('[图片：截图]');
  await expect(broker.invoke(agentCaller, 'host.tasks.get', { id: secretTaskId })).rejects.toThrow(
    /禁止/,
  );

  // 2. host.ledger.search-assets finds shared DB across systems with systemName, skips excluded system, NEVER leaks Vault password
  const dbHits = (await broker.invoke(agentCaller, 'host.ledger.search-assets', {
    kind: 'database',
    address: '172.16.160.165',
  })) as any[];
  expect(dbHits).toHaveLength(1);
  expect(dbHits[0]).toMatchObject({
    name: '共享运营主库',
    systemId: sysB,
    systemName: '公共数据底座',
  });
  const acctHits = (await broker.invoke(agentCaller, 'host.ledger.search-assets', {
    kind: 'account',
    username: 'ops_reader',
  })) as any[];
  expect(acctHits).toHaveLength(1);
  expect(acctHits[0]).toMatchObject({
    username: 'ops_reader',
    systemName: '公共数据底座',
    secretKinds: ['password'],
  });
  expect(JSON.stringify(acctHits)).not.toContain('NEVER_LEAK_CROSS_SYS_PASS_123');

  // 3. host.documents.references returns non-excluded service reference only & requires BOTH documentsRead + ledgerDetailRead
  const refs = (await broker.invoke(agentCaller, 'host.documents.references', {
    id: docId,
  })) as any;
  expect(refs.referencedBy).toHaveLength(1);
  expect(refs.referencedBy[0]).toMatchObject({
    ownerKind: 'service',
    ownerName: 'digital-ops-api',
    systemId: sysA,
    systemName: '数字运营系统',
  });
  await agent.updateSettings({ capabilities: { documentsRead: true, ledgerDetailRead: false } });
  await expect(
    broker.invoke(agentCaller, 'host.documents.references', { id: docId }),
  ).rejects.toThrow(/授权|权限/);
  await agent.updateSettings({ capabilities: { ledgerDetailRead: true } });
});

test('可选解耦 Reranker 精排生效、远端强制外发确认、切换不重建向量、异常静默降级至本地混合评分', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-rerank-'));
  const store = new Store(dir);
  const vault = new Vault(store);
  await vault.initialize('master-pass');
  const registry = new ActionRegistry();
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

  let rerankShouldFail = false;
  let rerankCalls = 0;
  let embedCalls = 0;
  const seenAuths: Array<{ url: string; auth: string | null }> = [];
  const sendFetch: typeof fetch = async (url, init) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body ?? '{}'));
    const headers = init?.headers as Record<string, string> | undefined;
    seenAuths.push({ url: u, auth: headers?.Authorization ?? null });
    if (u.endsWith('/embeddings')) {
      embedCalls++;
      const inputs: string[] = Array.isArray(body.input) ? body.input : [String(body.input)];
      return new Response(
        JSON.stringify({
          data: inputs.map((t, index) => ({ index, embedding: fakeVector(t) })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (u.endsWith('/rerank')) {
      rerankCalls++;
      if (rerankShouldFail) return new Response('upstream error', { status: 503 });
      const docs: string[] = body.documents;
      // Rank document mentioning "真因" highest regardless of initial order
      const results = docs.map((d, index) => ({
        index,
        relevance_score: d.includes('真因') ? 0.99 : 0.1,
      }));
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  };

  const agent = new AgentService({
    store,
    vault,
    registry,
    broker,
    ui,
    hostActions,
    getGuidance: async () => null,
    sendFetch,
  });
  cleanup.push(() => {
    agent.dispose();
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await agent.updateSettings({ authorizedSpaces: { [store.knowledge.spaces.get().id]: 'all' } });
  const docNoise = store.mutate({
    type: 'document.create',
    initial: {
      title: '超时超时超时泛泛讨论',
      markdown: '超时问题常见现象：网络抖动超时。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const docTarget = store.mutate({
    type: 'document.create',
    initial: {
      title: '连接池配置说明',
      markdown: '核心真因：数据库超时是由连接池队列阻塞触发。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;

  // Build vectors first
  await agent.saveEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'http://127.0.0.1:18088/v1',
    model: 'embed-v1',
  });
  await agent.rebuildIndex();
  const embedsAfterBuild = embedCalls;

  // 1. Remote https:// reranker requires cloud consent
  await expect(
    agent.saveReranker({
      enabled: true,
      source: 'custom',
      providerId: null,
      baseUrl: 'https://rerank.example.invalid/v1',
      model: 'bge-reranker',
      apiKey: 'sk-rerank-key',
      confirmCloudConsent: false,
    }),
  ).rejects.toThrow(/外发/);

  // 2. Saving reranker does NOT trigger vector rebuild!
  await agent.saveReranker({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'https://rerank.example.invalid/v1',
    model: 'bge-reranker',
    apiKey: 'sk-rerank-key',
    confirmCloudConsent: true,
  });
  expect(embedCalls).toBe(embedsAfterBuild);
  expect((await agent.state()).indexStatus.vectorCount).toBeGreaterThan(0);

  // 3. Changing baseUrl in testReranker must NOT leak stored Vault API Key
  seenAuths.length = 0;
  await agent.testReranker({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'https://other-rerank.example.invalid/v1',
    model: 'bge-reranker',
  });
  expect(seenAuths.at(-1)).toEqual({
    url: 'https://other-rerank.example.invalid/v1/rerank',
    auth: null,
  });

  // 4. Reranker promotes the "真因" document to #1!
  const agentCaller = broker.agentCaller('workbench-chat');
  const rerankedRes = (await broker.invoke(agentCaller, 'host.knowledge.search', {
    query: '超时',
    kind: 'document',
    limit: 5,
  })) as any;
  expect(rerankCalls).toBeGreaterThan(0);
  expect(rerankedRes.hits[0].objectId).toBe(docTarget);
  expect(rerankedRes.hits.some((h: any) => h.objectId === docNoise)).toBe(true);

  // 5. Reranker failure gracefully degrades to local improved hybrid scoring without throwing!
  rerankShouldFail = true;
  const fallbackRes = (await broker.invoke(agentCaller, 'host.knowledge.search', {
    query: '超时',
    kind: 'document',
    limit: 5,
  })) as any;
  expect(fallbackRes.hits.length).toBeGreaterThanOrEqual(2);
});

test('本地零 Token 知识库体检准确识别 5 类结构问题并严格跳过敏感排除与回收站对象', async () => {
  const { store, agent, embeddedTexts } = await setupKnowledge();
  embeddedTexts.length = 0;

  // 1. Healthy system (has backup op + referenced doc)
  const sysHealthy = store.mutate({ type: 'system.save', name: '健康系统' }).createdId!;
  const docHealthy = store.mutate({
    type: 'document.create',
    context: { systemId: sysHealthy },
    initial: {
      title: '健康系统运维手册',
      markdown:
        '这里记录了完整的健康系统日常巡检、故障切换与数据库恢复验证操作步骤，确保超过三十字。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  store.mutate({
    type: 'operation.save',
    value: {
      systemId: sysHealthy,
      kind: 'backup',
      name: '每日全量备份',
      frequency: '每日 02:00',
      status: 'active',
      environmentId: null,
      serviceId: null,
      resourceId: null,
      documentId: docHealthy,
      notes: '',
      fields: {},
    },
  });

  // 2. System missing operations AND missing docs
  const sysBare = store.mutate({ type: 'system.save', name: '裸奔新系统' }).createdId!;

  // 3. Excluded system (also bare, MUST NOT appear in audit!)
  const sysExcluded = store.mutate({ type: 'system.save', name: '高敏排除系统' }).createdId!;
  await agent.setExcluded('system', sysExcluded, true);

  // 4. Orphan general doc + empty/short doc + duplicate title docs + trashed doc
  const docOrphanShort = store.mutate({
    type: 'document.create',
    context: { systemId: null },
    initial: {
      title: '零散草稿',
      markdown: '待补',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const docDup1 = store.mutate({
    type: 'document.create',
    context: { systemId: sysHealthy },
    initial: {
      title: '重名排查手册',
      markdown: '第一份重名排查手册的正文内容足够长，不会触发短文档检查，用于验证重名发现。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const docDup2 = store.mutate({
    type: 'document.create',
    context: { systemId: sysHealthy },
    initial: {
      title: '重名排查手册',
      markdown: '第二份重名排查手册的正文内容也足够长，用于验证两篇同名文档都能被检出。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  const docTrashed = store.mutate({
    type: 'document.create',
    context: { systemId: null },
    initial: {
      title: '回收站空文档',
      markdown: '',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  await store.knowledge.trash(docTrashed, (filename) => fs.promises.unlink(filename));

  // 5. Completed long troubleshooting task without matching doc
  const longTaskId = store.mutate({
    type: 'task.create',
    draft: {
      title: '排查 Redis 集群脑裂故障',
      projectId: null,
      systemId: sysHealthy,
      markdown:
        '线上 Redis 哨兵切换期间出现短暂写入异常，排查发现主从复制超时参数过短且客户端未开启只读重试。最终通过调整 repl-timeout、升级连接池配置并补齐压测验证完成修复，附带验证命令与回滚步骤。',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    },
  }).createdId!;
  store.mutate({ type: 'task.complete', id: longTaskId, complete: true });

  const report = await agent.runLocalAudit();
  // Strictly zero network / embedding calls
  expect(embeddedTexts).toHaveLength(0);
  expect(report.scanned.systems).toBe(2); // sysHealthy + sysBare (sysExcluded skipped)

  // All 5 categories detected accurately
  expect(
    report.items.some((i) => i.category === 'missing_operations' && i.target.id === sysBare),
  ).toBe(true);
  expect(
    report.items.some((i) => i.category === 'missing_documents' && i.target.id === sysBare),
  ).toBe(true);
  expect(
    report.items.some(
      (i) => i.category === 'orphan_general_docs' && i.target.id === docOrphanShort,
    ),
  ).toBe(true);
  expect(
    report.items.some(
      (i) => i.category === 'empty_or_duplicate_docs' && i.target.id === docOrphanShort,
    ),
  ).toBe(true);
  expect(
    report.items.filter(
      (i) =>
        i.category === 'empty_or_duplicate_docs' &&
        (i.target.id === docDup1 || i.target.id === docDup2),
    ),
  ).toHaveLength(2);
  expect(
    report.items.some(
      (i) => i.category === 'uncaptured_completed_tasks' && i.target.id === longTaskId,
    ),
  ).toBe(true);

  // Healthy system has NO missing_operations/missing_documents; excluded & trashed objects NEVER appear!
  expect(report.items.some((i) => i.target.id === sysHealthy)).toBe(false);
  expect(report.items.some((i) => i.target.id === sysExcluded)).toBe(false);
  expect(report.items.some((i) => i.target.id === docTrashed)).toBe(false);
});

test('知识空间默认阻断 Agent，精确授权不跨目录，敏感文件不入向量，撤销即时生效', async () => {
  const { store, agent, broker, embeddedTexts } = await setupKnowledge(false);
  const kb = store.knowledge,
    spaceId = kb.spaces.get().id,
    root = kb.spaces.root(spaceId);
  const { samples } = await import('./fixtures/knowledge-samples');
  await samples(path.join(root, '授权区'));
  fs.mkdirSync(path.join(root, '授权区备份'));
  fs.writeFileSync(path.join(root, '授权区备份', '隔离.md'), 'SECRET_DIRECTORY_MARKER');
  await kb.refresh();
  await kb.parsePending();
  const find = (name: string) =>
    store.snapshot().documents.find((row) => row.relativePath === name)!;
  const pdf = find('授权区/备份.pdf'),
    csv = find('授权区/交接.csv');
  const caller = broker.agentCaller('workbench-chat');
  const list = async (input = {}) =>
    (await broker.invoke(caller, 'host.documents.list', input)) as { id: string }[];
  expect(await list()).toEqual([]);
  expect(store.globalSearch('Rollback playbook').some((h) => h.id === pdf.id)).toBe(true);
  await expect(broker.invoke(caller, 'host.documents.get', { id: pdf.id })).rejects.toThrow();
  await agent.saveEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'https://embed.example.invalid/v1',
    model: 'embed-v1',
    confirmCloudConsent: true,
  });
  await agent.rebuildIndex();
  expect(embeddedTexts.join(' ')).not.toMatch(
    /Rollback playbook|SECRET_DIRECTORY_MARKER|fictional-test-marker/,
  );
  for (const prefix of ['../授权区', '/Users/demo', '授权区/../', ''])
    await expect(
      agent.updateSettings({ authorizedSpaces: { [spaceId]: [prefix] } }),
    ).rejects.toThrow();
  await agent.updateSettings({ authorizedSpaces: { [spaceId]: ['授权区'] } });
  expect((await list()).map((d) => d.id)).toContain(pdf.id);
  expect((await list()).map((d) => d.id)).not.toContain(csv.id);
  await agent.rebuildIndex();
  expect(embeddedTexts.join(' ')).toContain('Rollback playbook');
  expect(embeddedTexts.join(' ')).not.toMatch(/SECRET_DIRECTORY_MARKER|fictional-test-marker/);
  kb.approve(csv.id, csv.contentHash!);
  expect((await list()).map((d) => d.id)).toContain(csv.id);
  await agent.rebuildIndex();
  const withApproval = (await agent.state()).indexStatus.vectorCount;
  fs.writeFileSync(path.join(root, '授权区', '交接.csv'), '名称,密码\n禁止外发,SUBSEQUENT_REVIEW');
  await expect(broker.invoke(caller, 'host.documents.get', { id: csv.id })).rejects.toThrow();
  await kb.refresh();
  await kb.parsePending();
  expect((await list()).map((d) => d.id)).not.toContain(csv.id);
  agent.onWorkspaceMutated();
  const previous = (await agent.state()).indexStatus.vectorCount;
  expect(previous).toBeLessThan(withApproval);
  expect(embeddedTexts.join(' ')).not.toContain('SUBSEQUENT_REVIEW');
  await agent.updateSettings({ authorizedSpaces: {} });
  expect((await agent.state()).indexStatus.vectorCount).toBeLessThan(previous);
  expect(await list()).toEqual([]);
  expect(
    (await agent.index.search('Rollback playbook')).hits.some((h) => h.objectId === pdf.id),
  ).toBe(false);
});

test('本地体检列出失联、敏感待审、疑似扫描件和待整理资料，二进制文件不作为空文档', async () => {
  const { store, agent, embeddedTexts } = await setupKnowledge(false);
  const kb = store.knowledge,
    root = kb.spaces.root(kb.spaces.get().id);
  const { samples } = await import('./fixtures/knowledge-samples');
  await samples(root);
  await kb.refresh();
  await kb.parsePending();
  fs.unlinkSync(path.join(root, '备份.pdf'));
  await kb.refresh();
  const items = (await agent.runLocalAudit()).items;
  const categories = (file: string) => {
    const doc = store.snapshot().documents.find((d) => d.relativePath === file)!;
    return items.filter((i) => i.target.id === doc.id).map((i) => i.category);
  };
  expect(categories('备份.pdf')).toContain('missing_file');
  expect(categories('交接.csv')).toContain('sensitive_file');
  expect(categories('扫描件.pdf')).toContain('unenhanced_scan');
  expect(categories('配置.xlsx')).toContain('missing_metadata');
  expect(categories('配置.xlsx')).not.toContain('empty_or_duplicate_docs');
  expect(JSON.stringify(items)).not.toContain('fictional-test-marker');
  expect(embeddedTexts).toEqual([]);
});

test('向量索引中途失败后保留已落库批次，rebuildIndex({ resume: true }) 仅补算剩余缺失分块', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-resume-'));
  const store = new Store(dir);
  const vault = new Vault(store);
  await vault.initialize('master-pass');
  const registry = new ActionRegistry();
  const ui = new ActionUI(() => {});
  const hostActions = new HostActions(store, registry, ui, async (md) => loadMarkdown(md).content);
  const broker = new ActionBroker({
    registry,
    generation: () => store.generation,
    guard: () => {},
    open: () => ({ opened: true }),
    host: (a, i, c) => hostActions.execute(a, i, c),
    external: () => ({ ok: true }),
  });

  let batchCall = 0;
  let shouldFailSecondBatch = true;
  const embeddedInputs: string[] = [];
  const agent = new AgentService({
    store,
    vault,
    registry,
    broker,
    ui,
    hostActions,
    getGuidance: async () => null,
    sendFetch: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/embeddings')) {
        batchCall++;
        const body = JSON.parse(String(init?.body ?? '{}'));
        const inputs: string[] = Array.isArray(body.input) ? body.input : [String(body.input)];
        if (shouldFailSecondBatch && batchCall >= 2) {
          return new Response(
            JSON.stringify({ error: { code: 'TempUnavailable', message: 'simulated failure' } }),
            { status: 503, headers: { 'Content-Type': 'application/json' } },
          );
        }
        embeddedInputs.push(...inputs);
        return new Response(
          JSON.stringify({
            data: inputs.map((t, index) => ({ index, embedding: fakeVector(t) })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });
  cleanup.push(() => {
    agent.dispose();
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await agent.updateSettings({
    authorizedSpaces: { [store.knowledge.spaces.get().id]: 'all' },
  });
  // Create 14 distinct documents -> 14 chunks -> 2 batches (10 + 4)
  for (let i = 1; i <= 14; i++) {
    store.mutate({
      type: 'document.create',
      initial: {
        title: `续算测试文档-${i}`,
        markdown: `这是第 ${i} 篇用于验证断点续算的独立技术文档内容。`,
        content: { type: 'doc', content: [{ type: 'paragraph' }] },
      },
    });
  }

  await agent.saveEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'http://127.0.0.1:18095/v1',
    model: 'embed-resume',
  });
  const firstRun = await agent.rebuildIndex();
  expect(firstRun.state).toBe('error');
  expect(firstRun.chunkCount).toBe(14);
  expect(firstRun.vectorCount).toBe(10);
  expect(embeddedInputs).toHaveLength(10);

  // Resume only embeds the remaining 4 chunks without re-sending the first 10!
  shouldFailSecondBatch = false;
  embeddedInputs.length = 0;
  const resumed = await agent.rebuildIndex({ resume: true });
  expect(resumed.state).toBe('idle');
  expect(resumed.error).toBeNull();
  expect(resumed.chunkCount).toBe(14);
  expect(resumed.vectorCount).toBe(14);
  expect(embeddedInputs).toHaveLength(4);
});
