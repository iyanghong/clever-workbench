import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { oldLayout, legacyDocument } from './fixtures/legacy-documents';
import { fixtureZip } from './tool-package-fixture';
import { encryptArchive } from '../electron/encrypted-archive';
import { sha256 } from '../electron/marketplace/package';
import { randomBytes } from 'node:crypto';
import { Store } from '../electron/store';
import { Vault } from '../electron/vault';
import { Backups } from '../electron/backup';
import { ActionBroker, ActionRegistry } from '../electron/marketplace/actions';
import { ActionUI } from '../electron/marketplace/action-ui';
import { HostActions } from '../electron/marketplace/host-actions';
import { loadMarkdown } from '../src/shared/markdown';
import { AgentService } from '../electron/agent/service';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function createDevice() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-bkp-'));
  const store = new Store(dir);
  const keys = new Map<string, string>();
  const vault = new Vault(store, () => {}, {
    available: () => true,
    encrypt(plain) {
      const key = randomBytes(48);
      keys.set(key.toString('hex'), plain);
      return key;
    },
    decrypt(key) {
      const value = keys.get(key.toString('hex'));
      if (!value) throw Error('未知设备');
      return value;
    },
  });
  const backups = new Backups(store, () => vault);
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
  const agent = new AgentService({
    store,
    vault,
    registry,
    broker,
    ui,
    hostActions,
    mcpDevice: {
      encrypt: () => randomBytes(64),
      decrypt: () => {
        throw Error('未绑定');
      },
      bridge: '',
      copy: async () => {},
    },
    getGuidance: async () => null,
    sendFetch: async () =>
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  cleanup.push(() => {
    agent.dispose();
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, vault, backups, agent };
}

test.each([16, 17])('历史 v%i 加密备份恢复为 v18 且本机服务默认关闭', async (version) => {
  const dst = createDevice();
  const file = path.resolve('tests/fixtures/backups/agent-v' + version + '.cwb');
  const preview = await dst.backups.inspect(file, 'kb-migration-fixture-only');
  await dst.backups.restore(preview.token);
  dst.agent.resetForGeneration();
  expect(dst.store.snapshot().systems.map((s) => s.name)).toContain('版本迁移验证' + version);
  expect(dst.store.db.prepare('pragma user_version').get()?.user_version).toBe(18);
  expect((await dst.agent.state()).mcpRunning).toBe(false);
});

test.each(['system', 'password'] as const)(
  '%s 模式下完整加密备份迁移模型服务、Vault 加密 API Key 与 Agent 授权策略，且会话与知识索引不进备份并按代次隔离',
  async (mode) => {
    const src = createDevice();
    if (mode === 'password') await src.vault.initialize('src-master-pass');
    await src.vault.configureBackup('portable-backup-pass');

    const sysId = src.store.mutate({ type: 'system.save', name: '支付系统' }).createdId!;
    const provider = await src.agent.saveProvider({
      name: '主力 Claude',
      protocol: 'anthropic',
      baseUrl: 'https://anthropic.example.invalid',
      models: ['claude-sonnet-4-5'],
      defaultModel: 'claude-sonnet-4-5',
      capabilities: {
        'claude-sonnet-4-5': { vision: true, cache: true, effort: 'high', thinking: true },
      },
      apiKey: 'sk-ant-portable-key-777',
      confirmCloudConsent: true,
    });
    const v2 = {
      helper: { providerId: provider.id, model: 'claude-sonnet-4-5' },
      commands: [{ trigger: '/check', name: '复核', template: '核对输出' }],
      mcp: { port: 48871, write: true },
      actionGrants: { 'tool.jwt-codec.base64': 'read' as const },
    };
    await src.agent.updateSettings({
      ...v2,
      allowedExternalTools: ['jwt-codec'],
      maxSteps: 8,
      capabilities: { hostEdit: false, ledgerWrite: false },
      preferences: {
        guidelines: '先给结论与风险提醒',
        conventions: [
          { id: 'conv-1', category: '术语别名', content: '「数运」指数字运营系统', createdAt: 100 },
        ],
      },
    });
    await src.agent.setExcluded('system', sysId, true);
    await src.agent.saveEmbedding({
      enabled: true,
      source: 'custom',
      providerId: null,
      baseUrl: 'http://127.0.0.1:18082/v1',
      model: 'embed-portable',
      apiKey: 'sk-embed-portable-888',
    });
    await src.agent.saveReranker({
      enabled: true,
      source: 'custom',
      providerId: null,
      baseUrl: 'https://rerank.example.invalid/v1',
      model: 'BAAI/bge-reranker-v2-m3',
      apiKey: 'sk-rerank-portable-999',
      confirmCloudConsent: true,
    });

    await src.agent.mcpControl('rotate');
    expect(fs.existsSync(path.join(src.dir, 'mcp-device.bin'))).toBe(true);
    // Create local chat session & knowledge index in source generation
    const session = await src.agent.createSession({ title: '源设备私密对话' });
    await src.agent.attach(session.id, 'local.log', Buffer.from('do not back up'));
    expect(fs.existsSync(path.join(src.store.directory, 'agent-attachments', session.id))).toBe(
      true,
    );
    src.agent.localDb.appendMessage({
      sessionId: session.id,
      role: 'user',
      content: 'LOCAL_ONLY_CHAT_MESSAGE_SHOULD_NOT_BACKUP',
    });
    await src.agent.rebuildIndex();
    expect(fs.existsSync(src.agent.localDb.filePath)).toBe(true);

    const archiveFile = path.join(src.dir, 'portable.cwb');
    await src.backups.create(archiveFile);
    const archiveBytes = fs.readFileSync(archiveFile);
    expect(archiveBytes.includes(Buffer.from('sk-ant-portable-key-777'))).toBe(false);
    expect(archiveBytes.includes(Buffer.from('sk-rerank-portable-999'))).toBe(false);
    expect(archiveBytes.includes(Buffer.from('LOCAL_ONLY_CHAT_MESSAGE_SHOULD_NOT_BACKUP'))).toBe(
      false,
    );

    // Restore onto a brand-new device with its own pre-existing session
    const dst = createDevice();
    if (mode === 'password') await dst.vault.initialize('dst-master-pass');
    const oldDstSession = await dst.agent.createSession({ title: '目标设备旧代次对话' });
    expect((await dst.agent.listSessions()).map((s) => s.id)).toEqual([oldDstSession.id]);

    const preview = await dst.backups.inspect(archiveFile, 'portable-backup-pass');
    await dst.backups.restore(preview.token);
    dst.agent.resetForGeneration();

    // Portable items migrated intact!
    const restoredState = await dst.agent.state();
    expect(restoredState.providers).toHaveLength(1);
    expect(restoredState.providers[0]).toMatchObject({
      id: provider.id,
      name: '主力 Claude',
      hasApiKey: true,
    });
    expect(restoredState.settings.allowedExternalTools).toEqual(['jwt-codec']);
    expect(restoredState.settings.excludedSystemIds).toEqual([sysId]);
    expect(restoredState.mcpRunning).toBe(false);
    expect(restoredState.settings).toMatchObject(v2);
    expect(restoredState.settings.capabilities.ledgerWrite).toBe(false);
    expect(restoredState.providers[0].capabilities).toEqual(provider.capabilities);
    expect(fs.existsSync(path.join(dst.dir, 'mcp-device.bin'))).toBe(false);
    expect(fs.existsSync(path.join(dst.store.directory, 'agent-attachments'))).toBe(false);
    expect(restoredState.settings.maxSteps).toBe(8);
    expect(restoredState.settings.capabilities.hostEdit).toBe(false);
    expect(restoredState.settings.preferences).toMatchObject({
      guidelines: '先给结论与风险提醒',
      conventions: [{ id: 'conv-1', category: '术语别名', content: '「数运」指数字运营系统' }],
    });
    expect(restoredState.settings.embedding.hasApiKey).toBe(true);
    expect(restoredState.settings.reranker).toMatchObject({
      enabled: true,
      source: 'custom',
      model: 'BAAI/bge-reranker-v2-m3',
      hasApiKey: true,
    });

    if (mode === 'password') {
      expect(() => dst.vault.modelProviderKey(provider.id)).toThrow(/解锁/);
      await dst.vault.unlock('dst-master-pass');
    }
    expect(dst.vault.modelProviderKey(provider.id)).toBe('sk-ant-portable-key-777');
    expect(dst.vault.agentSecret('embedding-custom')).toBe('sk-embed-portable-888');
    expect(dst.vault.agentSecret('reranker-custom')).toBe('sk-rerank-portable-999');

    // Local-only sessions & knowledge index were NOT copied from source AND old destination generation is isolated!
    expect(await dst.agent.listSessions()).toEqual([]);
    expect(restoredState.indexStatus.chunkCount).toBe(0);
    expect(restoredState.indexStatus.vectorCount).toBe(0);
  },
);

test('历史 v13/v14 与 v15 备份恢复时平滑迁移至 v18 并初始化默认保守 Agent 策略', async () => {
  const target = createDevice();
  const info = await target.backups.inspect(
    'tests/fixtures/marketplace/baseline-v13.cwb',
    'v13-migration-fixture',
  );
  await target.backups.restore(info.token);
  target.agent.resetForGeneration();
  expect(target.store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(18);
  const state = await target.agent.state();
  expect(state.providers).toEqual([]);
  expect(state.settings.allowedExternalTools).toEqual([]);
  expect(state.settings.maxSteps).toBe(12);
  expect(state.settings.embedding.enabled).toBe(false);
  expect(state.settings.reranker.enabled).toBe(false);
  expect(state.settings.capabilities.hostEdit).toBe(true);
  expect(state.settings.preferences).toEqual({ guidelines: '', conventions: [] });

  // Also verify v15 database migrates smoothly to v18 preserving existing settings
  const v15Src = createDevice();
  await v15Src.vault.configureBackup('v15-bkp-pass');
  await v15Src.agent.updateSettings({ maxSteps: 9 });
  v15Src.store.db.exec('PRAGMA user_version=15');
  const v15Archive = path.join(v15Src.dir, 'v15.cwb');
  await v15Src.backups.create(v15Archive);

  const dstV15 = createDevice();
  const v15Preview = await dstV15.backups.inspect(v15Archive, 'v15-bkp-pass');
  await dstV15.backups.restore(v15Preview.token);
  dstV15.agent.resetForGeneration();
  expect(dstV15.store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(18);
  const dstState = await dstV15.agent.state();
  expect(dstState.settings.maxSteps).toBe(9);
  expect(dstState.settings.reranker.enabled).toBe(false);
  expect(dstState.settings.capabilities.hostEdit).toBe(true);
});

test('备份预检拦截 model_provider_secrets 与 agent_secrets 密文篡改，且锁定/切代次中止运行中的任务并受忙碌保护拦截', async () => {
  const src = createDevice();
  await src.vault.initialize('src-pass');
  await src.vault.configureBackup('bkp-pass');

  const provider = await src.agent.saveProvider({
    name: '被检验服务',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:18090/v1',
    models: ['m1'],
    defaultModel: 'm1',
    apiKey: 'sk-tamper-provider',
  });
  await src.agent.saveEmbedding({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'http://127.0.0.1:18090/v1',
    model: 'emb-1',
    apiKey: 'sk-tamper-agent',
  });
  await src.agent.saveReranker({
    enabled: true,
    source: 'custom',
    providerId: null,
    baseUrl: 'http://127.0.0.1:18090/v1',
    model: 'rr-1',
    apiKey: 'sk-tamper-rerank',
  });

  // 1. Corrupting model_provider_secrets ciphertext causes backup inspect integrity failure
  const dstCheck = createDevice();
  const archiveBadProvider = path.join(src.dir, 'bad-provider.cwb');
  const origProv = src.store.db
    .prepare('SELECT value FROM model_provider_secrets WHERE providerId=?')
    .get(provider.id) as { value: string };
  const parsedProv = JSON.parse(origProv.value);
  const provBytes = Buffer.from(parsedProv.ciphertext, 'base64');
  provBytes[0] ^= 0xff;
  parsedProv.ciphertext = provBytes.toString('base64');
  src.store.db
    .prepare('UPDATE model_provider_secrets SET value=? WHERE providerId=?')
    .run(JSON.stringify(parsedProv), provider.id);
  await src.backups.create(archiveBadProvider);
  await expect(dstCheck.backups.inspect(archiveBadProvider, 'bkp-pass')).rejects.toThrow(
    /凭据|校验|解密|损坏|秘密/,
  );
  src.store.db
    .prepare('UPDATE model_provider_secrets SET value=? WHERE providerId=?')
    .run(origProv.value, provider.id);

  // 2. Corrupting agent_secrets (embedding-custom AND reranker-custom) fails verifyVaultIntegrity!
  for (const scope of ['embedding-custom', 'reranker-custom'] as const) {
    const archiveBadAgent = path.join(src.dir, `bad-agent-${scope}.cwb`);
    const origAgent = src.store.db
      .prepare('SELECT value FROM agent_secrets WHERE scope=?')
      .get(scope) as { value: string };
    const parsedAgent = JSON.parse(origAgent.value);
    const agentBytes = Buffer.from(parsedAgent.ciphertext, 'base64');
    agentBytes[0] ^= 0xff;
    parsedAgent.ciphertext = agentBytes.toString('base64');
    src.store.db
      .prepare('UPDATE agent_secrets SET value=? WHERE scope=?')
      .run(JSON.stringify(parsedAgent), scope);
    await src.backups.create(archiveBadAgent);
    await expect(dstCheck.backups.inspect(archiveBadAgent, 'bkp-pass')).rejects.toThrow(
      /凭据|校验|解密|损坏|秘密/,
    );
    src.store.db
      .prepare('UPDATE agent_secrets SET value=? WHERE scope=?')
      .run(origAgent.value, scope);
  }

  // 3. guardConfigWrite blocks Agent config writes while backup/restore or update freeze is busy
  let busy = true;
  const guardedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-guard-'));
  const guardedStore = new Store(guardedDir);
  const guardedVault = new Vault(guardedStore);
  const guardedRegistry = new ActionRegistry();
  const guardedUi = new ActionUI(() => {});
  const guardedHost = new HostActions(
    guardedStore,
    guardedRegistry,
    guardedUi,
    async (m) => loadMarkdown(m).content,
  );
  const guardedBroker = new ActionBroker({
    registry: guardedRegistry,
    generation: () => guardedStore.generation,
    guard: () => {},
    open: () => ({ opened: true }),
    host: (a, i, c) => guardedHost.execute(a, i, c),
    external: () => ({ ok: true }),
  });
  let slowRelease!: () => void;
  const guardedAgent = new AgentService({
    store: guardedStore,
    vault: guardedVault,
    registry: guardedRegistry,
    broker: guardedBroker,
    ui: guardedUi,
    hostActions: guardedHost,
    mcpDevice: {
      encrypt: () => randomBytes(64),
      decrypt: () => {
        throw Error('未绑定');
      },
      bridge: '',
      copy: async () => {},
    },
    getGuidance: async () => null,
    guardConfigWrite: () => {
      if (busy) throw new Error('正在执行备份或更新，请稍后再试。');
    },
    sendFetch: async (_url, init) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"进行中"}}]}\n\n'),
          );
          init?.signal?.addEventListener('abort', () => {
            try {
              controller.error(new DOMException('aborted', 'AbortError'));
            } catch {}
          });
          slowRelease = () => {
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
  cleanup.push(() => {
    slowRelease?.();
    guardedAgent.dispose();
    try {
      guardedStore.close();
    } catch {}
    fs.rmSync(guardedDir, { recursive: true, force: true });
  });

  await expect(guardedAgent.updateSettings({ maxSteps: 6 })).rejects.toThrow(/备份或更新/);

  // 4. Vault lock immediately aborts active Agent stream cleanly
  busy = false;
  await guardedVault.initialize('lock-test-pass');
  await guardedAgent.saveProvider({
    name: '锁定测试',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:18091/v1',
    models: ['m1'],
    defaultModel: 'm1',
    apiKey: 'sk-lock-test',
  });
  const sess = await guardedAgent.createSession();
  const activeRun = guardedAgent.sendMessage({ sessionId: sess.id, content: '请流式输出' });
  await new Promise((r) => setTimeout(r, 40));
  guardedVault.lock();
  guardedAgent.onVaultLocked();
  const afterLock = await activeRun;
  expect(afterLock.messages[1].status).toBe('stopped');
});

test('v18 换机只迁移知识空间业务数据与受保护配置，重绑原目录恢复标签、文档引用和授权', async () => {
  const src = createDevice(),
    dst = createDevice();
  const password = 'portable-test-pass';
  await src.vault.configureBackup(password);
  const { store, agent } = src;
  const kb = store.knowledge,
    spaceId = kb.spaces.get().id,
    root = kb.spaces.root(spaceId);
  fs.mkdirSync(path.join(root, '与系统关联'));
  const systemId = store.mutate({ type: 'system.save', name: '跨设备台账' }).createdId!;
  const markdown = 'cwb-body-must-stay-local-on-source-1234';
  const id = store.mutate({
    type: 'document.create',
    spaceId,
    directory: '与系统关联',
    tags: ['生产'],
    context: { systemId },
    initial: { title: '方案', markdown, content: { type: 'doc' } },
  }).createdId!;
  const serviceId = store.mutate({
    type: 'service.save',
    systemId,
    name: '归档',
    documentIds: [id],
  }).createdId!;
  await kb.refresh();
  await kb.parsePending();
  await agent.updateSettings({ authorizedSpaces: { [spaceId]: ['与系统关联'] } });
  await agent.setExcluded('document', id, true);
  await agent.saveParser({
    kind: 'docling',
    enabled: true,
    providerId: null,
    baseUrl: 'http://127.0.0.1:5001',
    model: '',
    apiKey: 'parser-fixture-789',
    autoScanDirectories: { [spaceId]: ['与系统关联'] },
  });
  const archive = path.join(src.dir, 'portable.cwb');
  store.set('backupDir', path.join(src.dir, 'local-folder-abc'));
  await src.backups.create(archive);
  const info = await dst.backups.inspect(archive, password);
  const prepared = dst.backups.prepared.get(info.token)!;
  expect(Object.keys(prepared.manifest.files)).toEqual(['database.sqlite']);
  expect(prepared.manifest.knowledge).toMatchObject({ spaces: 1, files: 1, tags: 1, tagLinks: 1 });
  const raw = fs.readFileSync(path.join(prepared.directory, 'database.sqlite'));
  for (const forbidden of [
    root,
    src.dir,
    markdown,
    'parser-fixture-789',
    'agent-local.sqlite',
    'knowledge-device.sqlite',
  ])
    expect(raw.includes(forbidden), forbidden).toBe(false);
  const old = dst.store.knowledge;
  old.monitor.start(() => {
    throw Error('旧代次监听器仍在回调');
  });
  const restored = await dst.backups.restore(info.token);
  dst.agent.resetForGeneration();
  await expect(old.refresh()).rejects.toThrow();
  expect(restored.knowledgeSpaces).toMatchObject([{ id: spaceId, bound: false, ready: false }]);
  expect(dst.store.document(id).fileError).toContain('绑定');
  const settings = (await dst.agent.state()).settings;
  expect(settings.authorizedSpaces).toEqual({ [spaceId]: ['与系统关联'] });
  expect(settings.enhancedParser.autoScanDirectories).toEqual({ [spaceId]: ['与系统关联'] });
  expect(settings.excludedDocumentIds).toContain(id);
  expect(dst.vault.agentSecret('parser-custom')).toBe('parser-fixture-789');
  const restoredRoot = path.join(dst.dir, '同步盘');
  fs.cpSync(root, restoredRoot, { recursive: true });
  dst.store.knowledge.rebind(spaceId, restoredRoot);
  await dst.store.knowledge.refresh();
  expect(dst.store.document(id)).toMatchObject({
    tags: ['生产'],
    systemId,
    relativePath: '与系统关联/方案.md',
    markdown,
  });
  expect(dst.store.snapshot().services.find((s) => s.id === serviceId)?.documentIds).toEqual([id]);
});

test.each([14, 15, 16] as const)(
  '旧 v%i 加密包还原时保留 SQLite 正文和图片，选择迁出后仅保留锚点',
  async (version) => {
    const { store, dir, vault } = createDevice();
    const password = 'historic-master-password';
    await vault.initialize(password);
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
      'base64',
    );
    const name = sha256(bytes) + '.png';
    const markdown = '资料迁出\n\n![历史图片](workbench-asset://image/' + name + ')';
    const id = legacyDocument(store, '故障复盘', markdown);
    const source = path.join(dir, 'historic.sqlite');
    await backup(store.db, source);
    const db = new DatabaseSync(source);
    oldLayout(db, version);
    db.close();
    const entries: [string, Buffer][] = [
      ['database.sqlite', fs.readFileSync(source)],
      ['assets/' + name, bytes],
    ];
    const manifest = {
      format: 'clever-workbench',
      version: 1,
      createdAt: new Date().toISOString(),
      tasks: 0,
      documents: 1,
      systems: 0,
      projects: 0,
      resources: 0,
      accounts: 0,
      secrets: 0,
      installedTools: 0,
      files: Object.fromEntries(
        entries.map(([k, b]) => [k, { size: b.length, sha256: sha256(b) }]),
      ),
    };
    const out = path.join(dir, 'old.cwb');
    await encryptArchive(
      Readable.from([await fixtureZip([['manifest.json', JSON.stringify(manifest)], ...entries])]),
      out,
      vault.config(),
    );
    const dst = createDevice();
    const info = await dst.backups.inspect(out, password);
    await dst.backups.restore(info.token);
    dst.agent.resetForGeneration();
    expect(dst.store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(18);
    expect(dst.store.snapshot().knowledgeSpaces).toEqual([]);
    expect(dst.store.document(id)).toMatchObject({ spaceId: null, markdown });
    const target = path.join(dst.dir, '迁出');
    fs.mkdirSync(target);
    dst.store.knowledge.migrate(target, 'export');
    expect(dst.store.document(id).markdown).toContain('./assets/' + name);
    expect(
      dst.store.db.prepare('SELECT markdown,content FROM documents WHERE id=?').get(id),
    ).toMatchObject({ markdown: '', content: '' });
    expect(fs.readFileSync(path.join(target, '通用', 'assets', name))).toEqual(bytes);
  },
);

test.each([14, 15])('恢复真实 v%i 加密备份后迁出笔记、原图和服务引用', async (v) => {
  const dst = createDevice();
  const archive = path.resolve('tests/fixtures/backups/knowledge-v' + v + '.cwb');
  const info = await dst.backups.inspect(archive, 'kb-migration-fixture-only');
  await dst.backups.restore(info.token);
  dst.agent.resetForGeneration();
  const before = dst.store.snapshot();
  const [doc] = before.documents;
  const original = dst.store.document(doc.id).markdown;
  expect(original).toContain('## 历史记录 v' + v);
  expect(original).toContain('workbench-asset://image/');
  const target = path.join(dst.dir, '恢复原文件');
  fs.mkdirSync(target);
  dst.store.knowledge.migrate(target, 'export');
  const after = dst.store.snapshot();
  expect(after.services[0].documentIds).toEqual([doc.id]);
  const markdown = original.replace('workbench-asset://image/', './assets/');
  expect(dst.store.document(doc.id)).toMatchObject({
    markdown,
    relativePath: '示例系统/部署说明.md',
    systemId: before.systems[0].id,
  });
  expect(fs.readFileSync(path.join(target, '示例系统', '部署说明.md'), 'utf8')).toBe(markdown);
  const hash = 'db33d263fe38f81f30fe18c4e065d3847a15940a33180e5bd46f28e063719f5e';
  const image = fs.readFileSync(path.join(target, '示例系统', 'assets', hash + '.png'));
  expect(sha256(image)).toBe(hash);
});

test('v18 加密备份要求知识清单，并拒绝越界路径、额外正文或伪装成审核提示的原文', async () => {
  const src = createDevice(),
    dst = createDevice();
  const password = 'local-knowledge-check-fixture';
  await src.vault.initialize(password);
  const id = src.store.mutate({
    type: 'document.create',
    tags: ['样例'],
    initial: {
      title: '值班说明',
      content: { type: 'doc' },
      markdown: '原文件仅在设备上',
    },
  }).createdId!;
  const counts = { spaces: 1, files: 1, tags: 1, tagLinks: 1 };
  const before = dst.store.snapshot(),
    generation = dst.store.generation;
  const cases = [
    ['valid', '', counts, null],
    ['outside', "relativePath='../outside.md'", counts, /相对路径/],
    ['absolute', "relativePath='/home/example.md'", counts, /相对路径/],
    ['duplicateBody', "markdown='should-never-be-portable'", counts, /正文/],
    [
      'unsafeWarning',
      'sensitivityFindingsJson=\'["第 1 行 · token=mock-leak"]\'',
      counts,
      /敏感提示/,
    ],
    ['mismatch', '', { ...counts, files: 2 }, /知识库清单/],
    ['absent', '', undefined, /知识库清单/],
    ['null', '', null, /知识库清单/],
    ['extra', '', { ...counts, root: '/not-a-device-binding' }, /知识库清单/],
  ] as const;
  for (const [kind, modification, knowledge, error] of cases) {
    const file = path.join(src.dir, kind + '.sqlite');
    await backup(src.store.db, file);
    const db = new DatabaseSync(file);
    if (modification) db.prepare('UPDATE documents SET ' + modification + ' WHERE id=?').run(id);
    db.close();
    const bytes = fs.readFileSync(file);
    const manifest = {
      format: 'clever-workbench',
      version: 1,
      createdAt: new Date().toISOString(),
      tasks: 0,
      documents: 1,
      systems: 0,
      projects: 0,
      resources: 0,
      accounts: 0,
      secrets: 0,
      installedTools: 0,
      knowledge,
      files: { 'database.sqlite': { size: bytes.length, sha256: sha256(bytes) } },
    };
    const archive = await fixtureZip([
      ['manifest.json', JSON.stringify(manifest)],
      ['database.sqlite', bytes],
    ]);
    const output = path.join(src.dir, kind + '.cwb');
    await encryptArchive(Readable.from([archive]), output, src.vault.config());
    if (error) {
      await expect(dst.backups.inspect(output, password), kind).rejects.toThrow(error);
    } else {
      const valid = await dst.backups.inspect(output, password);
      await dst.backups.discard(valid.token);
    }
    expect(dst.backups.prepared.size).toBe(0);
    expect(dst.store.generation).toBe(generation);
    expect(dst.store.snapshot()).toEqual(before);
  }
}, 30000);
