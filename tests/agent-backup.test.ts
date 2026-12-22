import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
      apiKey: 'sk-ant-portable-key-777',
      confirmCloudConsent: true,
    });
    await src.agent.updateSettings({
      allowedExternalTools: ['jwt-codec'],
      maxSteps: 8,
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

    // Create local chat session & knowledge index in source generation
    const session = await src.agent.createSession({ title: '源设备私密对话' });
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
    expect(restoredState.settings.maxSteps).toBe(8);
    expect(restoredState.settings.embedding.hasApiKey).toBe(true);

    if (mode === 'password') {
      expect(() => dst.vault.modelProviderKey(provider.id)).toThrow(/解锁/);
      await dst.vault.unlock('dst-master-pass');
    }
    expect(dst.vault.modelProviderKey(provider.id)).toBe('sk-ant-portable-key-777');
    expect(dst.vault.agentSecret('embedding-custom')).toBe('sk-embed-portable-888');

    // Local-only sessions & knowledge index were NOT copied from source AND old destination generation is isolated!
    expect(await dst.agent.listSessions()).toEqual([]);
    expect(restoredState.indexStatus.chunkCount).toBe(0);
    expect(restoredState.indexStatus.vectorCount).toBe(0);
  },
);

test('历史 v13/v14 备份恢复时平滑迁移至 v15 并初始化默认保守 Agent 策略', async () => {
  const target = createDevice();
  const info = await target.backups.inspect(
    'tests/fixtures/marketplace/baseline-v13.cwb',
    'v13-migration-fixture',
  );
  await target.backups.restore(info.token);
  target.agent.resetForGeneration();
  expect(target.store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(15);
  const state = await target.agent.state();
  expect(state.providers).toEqual([]);
  expect(state.settings.allowedExternalTools).toEqual([]);
  expect(state.settings.maxSteps).toBe(12);
  expect(state.settings.embedding.enabled).toBe(false);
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

  // 2. Corrupting agent_secrets ciphertext also fails verifyVaultIntegrity on backup inspect!
  const archiveBadAgent = path.join(src.dir, 'bad-agent.cwb');
  const origAgent = src.store.db
    .prepare('SELECT value FROM agent_secrets WHERE scope=?')
    .get('embedding-custom') as { value: string };
  const parsedAgent = JSON.parse(origAgent.value);
  const agentBytes = Buffer.from(parsedAgent.ciphertext, 'base64');
  agentBytes[0] ^= 0xff;
  parsedAgent.ciphertext = agentBytes.toString('base64');
  src.store.db
    .prepare('UPDATE agent_secrets SET value=? WHERE scope=?')
    .run(JSON.stringify(parsedAgent), 'embedding-custom');
  await src.backups.create(archiveBadAgent);
  await expect(dstCheck.backups.inspect(archiveBadAgent, 'bkp-pass')).rejects.toThrow(
    /凭据|校验|解密|损坏|秘密/,
  );
  src.store.db
    .prepare('UPDATE agent_secrets SET value=? WHERE scope=?')
    .run(origAgent.value, 'embedding-custom');

  // 3. guardConfigWrite blocks Agent config writes while backup/restore or update freeze is busy
  let busy = true;
  const guardedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-guard-'));
  const guardedStore = new Store(guardedDir);
  const guardedVault = new Vault(guardedStore);
  const guardedRegistry = new ActionRegistry();
  const guardedUi = new ActionUI(() => {});
  const guardedHost = new HostActions(guardedStore, guardedRegistry, guardedUi, async (m) =>
    loadMarkdown(m).content,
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
    getGuidance: async () => null,
    guardConfigWrite: () => {
      if (busy) throw new Error('正在执行备份或更新，请稍后再试。');
    },
    sendFetch: async (_url, init) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"进行中"}}]}\n\n'));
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

  await expect(
    guardedAgent.updateSettings({ maxSteps: 6 }),
  ).rejects.toThrow(/备份或更新/);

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
