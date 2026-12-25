import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Store } from '../electron/store';
import { Vault } from '../electron/vault';
import { Backups } from '../electron/backup';
import { LocalLedgerImports } from '../electron/ledger-import';

let workers: string;
const cleanup: (() => Promise<void>)[] = [];
beforeAll(async () => {
  workers = await fs.mkdtemp(path.join(os.tmpdir(), 'cwb-import-worker-'));
  // Match the PDF.js runtime layout of the production Electron workers.
  for (const filename of ['pdf.mjs', 'pdf.worker.mjs'])
    await fs.copyFile(
      path.resolve('node_modules/pdfjs-dist/legacy/build', filename),
      path.join(workers, filename),
    );
  for (const folder of ['cmaps', 'standard_fonts'])
    await fs.cp(
      path.resolve('node_modules/pdfjs-dist', folder),
      path.join(workers, 'pdf-assets', folder),
      { recursive: true },
    );
  await build({
    entryPoints: ['electron/ledger-import-worker.ts'],
    outfile: path.join(workers, 'worker.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
  });
});
afterAll(async () => {
  await fs.rm(workers, { recursive: true, force: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0)) await dispose();
});
async function setup(systemMode = false) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cwb-import-controller-'));
  const store = new Store(path.join(root, 'data'));
  const key = randomBytes(32);
  const system = systemMode
    ? {
        available: () => true,
        encrypt(value: string) {
          const iv = randomBytes(12),
            cipher = createCipheriv('aes-256-gcm', key, iv);
          const bytes = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
          return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
        },
        decrypt(value: Buffer) {
          const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
          decipher.setAuthTag(value.subarray(12, 28));
          return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString();
        },
      }
    : undefined;
  let controller: LocalLedgerImports;
  const readyBusy: boolean[] = [];
  const vault = new Vault(
    store,
    (status) => {
      if (!status.unlocked) controller?.onVaultLocked();
    },
    system,
  );
  const request = vi.fn(
    async (
      _url: unknown,
      _init?: RequestInit,
    ): Promise<ReturnType<typeof output> & { tool_calls?: unknown[] }> => output(),
  );
  const raster = vi.fn(async (url: string, page: number) => {
    const response = controller.gate.rasterResource(url);
    expect(response.status).toBe(200);
    expect((await response.text()).startsWith('%PDF')).toBe(true);
    expect(controller.gate.rasterResource(url + '-invalid').status).toBe(404);
    return Buffer.from('controlled-page-' + page);
  });
  const visual = vi.fn(async () =>
    Response.json({ choices: [{ message: { content: '扫描网关\n密码：raster-secret' } }] }),
  );
  const sendFetch: typeof fetch = async (url, init) => {
    if (String(url).startsWith('https://vlm.invalid/')) return visual();
    if (String(url).startsWith('https://parse.invalid'))
      return Response.json({
        document: { md_content: '服务器号 1234\n密码：ocr-password-marker' },
      });
    const response = await request(url, init);
    if (String(url).endsWith('/messages'))
      return Response.json({
        content: [{ type: 'text', text: response.content }],
        stop_reason: 'end_turn',
      });
    if (String(url).endsWith('/api/chat'))
      return new Response(
        JSON.stringify({ message: { role: 'assistant', content: response.content }, done: true }) +
          '\n',
        { headers: { 'content-type': 'application/x-ndjson' } },
      );
    const delta =
      'tool_calls' in response
        ? { tool_calls: response.tool_calls }
        : { content: response.content };
    return new Response(
      'data: ' +
        JSON.stringify({
          choices: [{ delta, finish_reason: 'tool_calls' in response ? 'tool_calls' : 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  };
  controller = new LocalLedgerImports(
    store,
    vault,
    path.join(workers, 'worker.cjs'),
    { sendFetch, raster },
    () => {
      if (controller.snapshot().job?.phase === 'ready') readyBusy.push(controller.busy);
    },
  );
  cleanup.push(async () => {
    controller.dispose();
    vault.lock();
    store.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const systemId = store.mutate({ type: 'system.save', name: '合成系统' }).createdId!;
  const filename = path.join(root, '合成.csv');
  await fs.writeFile(
    filename,
    '名称,环境,IP,用户名,密码\n合成服务器,生产,192.0.2.99,ops,fixture-controller-secret\n',
  );
  const state = controller.choose(filename, { systemId, kind: 'server' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'));
  const { id: providerId } = controller.providers.save({
    name: '本机模型',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    models: ['qwen3:4b'],
    defaultModel: 'qwen3:4b',
  });
  return {
    root,
    store,
    vault,
    controller,
    id: state.job!.id,
    systemId,
    readyBusy,
    raster,
    visual,
    request,
    providerId,
  };
}
const output = () => ({
  content: JSON.stringify({
    candidates: [
      {
        key: 'server1',
        kind: 'server',
        name: { source: 's6', value: '合成服务器' },
        address: { source: 's8', value: '192.0.2.99' },
        accounts: [{ username: { source: 's9', value: 'ops' }, passwordSource: 's10' }],
      },
    ],
  }),
  seconds: 0,
  inputTokens: 1,
  outputTokens: 1,
});

test('the parser completion event permits immediate analysis without waiting for worker exit', async () => {
  const { readyBusy } = await setup();
  expect(readyBusy[0]).toBe(false);
});

test('an unchecked candidate with invalid edited fields is outside the submitted batch', async () => {
  const { store, vault, controller, id, request, providerId } = await setup();
  await vault.initialize('fixture-selected-only-master');
  const response = output();
  const raw = JSON.parse(response.content);
  raw.candidates.push({ ...raw.candidates[0], key: 'skipped-server' });
  request.mockResolvedValue({
    ...response,
    content: JSON.stringify(raw),
  });
  controller.analyze({ id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  const candidates = controller.snapshot().job!.candidates.map((candidate, index) => ({
    ...candidate,
    environmentIds: [],
    reviewed: true,
    selected: index === 0,
    fields: index ? { 用途: '合成'.repeat(2000) } : candidate.fields,
  }));
  controller.commit({ id, candidates, passwordEdits: {} });
  expect(store.snapshot().resources).toHaveLength(1);
  expect(controller.snapshot().job?.created).toBe(1);
});

test('real parser worker keeps raw passwords out of snapshots, previews and inference input; cancelled model results cannot return', async () => {
  const { controller, id, request, providerId } = await setup();
  expect(JSON.stringify(controller.snapshot())).not.toContain('fixture-controller-secret');
  expect(JSON.stringify(controller.sources(id, ['s10']))).not.toContain(
    'fixture-controller-secret',
  );
  let finish!: (value: ReturnType<typeof output>) => void;
  const chat = request.mockImplementation(async (_model, messages) => {
    expect(JSON.stringify(messages)).not.toContain('fixture-controller-secret');
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  controller.analyze({ id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(chat).toHaveBeenCalled());
  controller.cancel(id);
  finish(output());
  await vi.waitFor(() => expect(controller.busy).toBe(false));
  expect(controller.snapshot().job?.phase).toBe('cancelled');
  expect(controller.snapshot().job?.candidates).toEqual([]);
});

test('an actual backup restore invalidates in-flight analysis and prevents old commits', async () => {
  const { root, store, vault, controller, id, request, providerId } = await setup();
  await vault.initialize('fixture-restore-master');
  const backups = new Backups(store, () => vault);
  const filename = path.join(root, 'backup.cwb');
  await backups.create(filename);
  const prepared = await backups.inspect(filename, 'fixture-restore-master');
  let finish!: (value: ReturnType<typeof output>) => void;
  request.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  controller.analyze({ id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(request).toHaveBeenCalled());
  const generation = store.generation;
  await backups.restore(prepared.token);
  expect(store.generation).not.toBe(generation);
  finish(output());
  await vi.waitFor(() => expect(controller.snapshot().job).toBeNull());
  expect(() => controller.commit({ id, candidates: [], passwordEdits: {} })).toThrow('资料已切换');
  expect(store.snapshot().resources).toHaveLength(0);
});

test('an expired system credential session cannot auto-unlock and submit candidates cancelled by the lock callback', async () => {
  const { store, vault, controller, id, request, providerId } = await setup(true);
  vault.unlockSystem();
  request.mockResolvedValue(output());
  controller.analyze({ id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  const candidates = controller
    .snapshot()
    .job!.candidates.map((item) => ({ ...item, reviewed: true, environmentIds: [] }));
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
  expect(() => controller.commit({ id, candidates, passwordEdits: {} })).toThrow();
  expect(store.snapshot().resources).toHaveLength(0);
});

test('credential expiry also cancels a pending submission containing a manually entered password', async () => {
  const { root, store, vault, controller, id, systemId, request, providerId } = await setup(true);
  controller.discard(id);
  const filename = path.join(root, '普通资料.csv');
  await fs.writeFile(filename, '名称,用户名\n普通服务器,ops\n');
  const next = controller.choose(filename, { systemId, kind: 'server' }).job!.id;
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'));
  vault.unlockSystem();
  request.mockResolvedValue({
    ...output(),
    content: JSON.stringify({
      candidates: [
        {
          key: 'server1',
          kind: 'server',
          name: { source: 's3', value: '普通服务器' },
          accounts: [{ username: { source: 's4', value: 'ops' } }],
        },
      ],
    }),
  });
  controller.analyze({ id: next, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  const candidates = controller
    .snapshot()
    .job!.candidates.map((item) => ({ ...item, reviewed: true, environmentIds: [] }));
  const accountId = candidates[0].accounts[0].id;
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
  expect(() =>
    controller.commit({
      id: next,
      candidates,
      passwordEdits: { [accountId]: 'manual-fixture-password' },
    }),
  ).toThrow();
  expect(store.snapshot().resources).toHaveLength(0);
});

test('从知识库提取 Word、Excel 和 CSV 时保留逐文件授权与原件版本，未确认不写入台账', async () => {
  const { controller, store, id, systemId, request, providerId } = await setup();
  controller.discard(id);
  const { samples } = await import('./fixtures/knowledge-samples');
  const kb = store.knowledge;
  const root = kb.spaces.root(kb.spaces.get().id);
  await samples(root);
  await kb.refresh();
  await kb.parsePending();
  const find = (name: string) => store.snapshot().documents.find((d) => d.relativePath === name)!;
  const chat = request;
  const send = (fileId: string) => controller.plan({ id: fileId, providerId, model: 'qwen3:4b' });
  for (const name of ['手册.docx', '配置.xlsx', '交接.csv']) {
    const doc = find(name);
    const target = path.join(root, name);
    const original = await fs.readFile(target);
    const job = controller.chooseKnowledge(doc.id, systemId).job!;
    await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'), {
      timeout: 6000,
    });
    const status = controller.snapshot().job!;
    expect(status).toMatchObject({ filename: name, systemId, kind: 'all' });
    expect(status.sourceCount).toBeGreaterThan(0);
    expect(JSON.stringify(status)).not.toContain(root);
    expect(await fs.readFile(target)).toEqual(original);
    if (name === '交接.csv') {
      expect(doc.sensitivityStatus).toBe('pending-review');
      expect(() => send(job.id)).toThrow('待审');
      expect(JSON.stringify(status)).not.toContain('fictional-test-marker');
    } else {
      expect(() => send(job.id)).toThrow(/授权|待审/);
      await fs.appendFile(target, '外部已改稿');
      expect(() => send(job.id)).toThrow();
      await fs.writeFile(target, original);
    }
    controller.discard(job.id);
    expect(controller.snapshot().job).toBeNull();
  }
  const docs = ['备份.pdf', '演示.pptx', '手册.docx'].map((name) => find(name).id);
  const draft = controller.chooseKnowledge(docs, systemId).job!;
  await vi.waitFor(() => expect(controller.snapshot().job?.origins).toHaveLength(docs.length), {
    timeout: 6000,
  });
  const refs = controller.sources(
    draft.id,
    Array.from({ length: 50 }, (_, n) => 's' + (n + 1)),
  );
  expect(refs).toContainEqual(
    expect.objectContaining({
      location: expect.stringContaining('备份.pdf · 第 2 页'),
      text: expect.stringContaining('Rollback playbook'),
    }),
  );
  expect(refs).toContainEqual(
    expect.objectContaining({
      location: expect.stringContaining('演示.pptx · 幻灯片 2 · 讲稿'),
      text: 'speaker-note-bravo',
    }),
  );
  expect(chat).not.toHaveBeenCalled();
  expect(store.snapshot().accessEntries).toHaveLength(0);
});

test('多份临时资料与粘贴文本统一预检，密码只留引用，查询凭据不作为密码', async () => {
  const { controller, systemId, id, root } = await setup();
  controller.discard(id);
  const note = path.join(root, '运维.md');
  await fs.writeFile(note, '# 数据库\n| 名称 | 密码 |\n| --- | --- |\n| 库一 | private-table |\n');
  const input = controller.prepare(
    {
      systemId,
      kind: 'all',
      text: '业务服务\nDB_PASSWORD="private-inline"\nhttps://example.org/?password=private-query\n"api_key": "private-api"\n-----BEGIN PRIVATE KEY-----\nprivate-pem\n-----END PRIVATE KEY-----',
    },
    [note],
  );
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'), { timeout: 5000 });
  const job = controller.snapshot().job!;
  expect(job.passwordSources).toHaveLength(2);
  expect(new Set(job.passwordSources.map((s) => s.id)).size).toBe(2);
  const sources = controller.sources(
    input.job!.id,
    Array.from({ length: job.sourceCount }, (_, i) => 's' + (i + 1)),
  );
  expect(JSON.stringify([job, sources])).not.toContain('private-');
  expect(JSON.stringify(sources)).toContain('业务服务');
  expect(job.warnings.join('')).toContain('Token');
});

test('远端确认绑定服务版本和系统授权，未确认或更改服务时不发请求', async () => {
  const { controller, store, id, root, request } = await setup();
  const providers = controller.providers;
  const draft = {
    name: '测试模型',
    protocol: 'openai-compatible' as const,
    models: ['model'],
    defaultModel: 'model',
    baseUrl: 'https://model.invalid/v1',
    confirmCloudConsent: true,
  };
  const provider = providers.save(draft);
  const selection = { id, providerId: provider.id, model: 'model' };
  const plan = controller.plan(selection);
  expect(plan.remote).toBe(true);
  expect(() => controller.analyze(selection)).toThrow(/确认/);
  providers.save({ ...draft, id: provider.id, baseUrl: 'https://new.invalid/v1' });
  expect(() => controller.analyze({ ...selection, consent: plan.token })).toThrow(/确认/);
  const renewed = controller.plan(selection);
  const filename = path.join(root, '合成.csv');
  const original = await fs.readFile(filename);
  await fs.appendFile(filename, '更改内容');
  expect(() => controller.analyze({ ...selection, consent: renewed.token })).toThrow(/更改/);
  await fs.writeFile(filename, original);
  controller.policy.setExcluded('system', store.snapshot().systems[0].id, true);
  expect(() => controller.plan(selection)).toThrow(/排除/);
  expect(request).not.toHaveBeenCalled();
  const local = providers.save({
    name: '本机回环',
    protocol: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    models: ['local'],
    defaultModel: 'local',
  });
  controller.analyze({ id, providerId: local.id, model: 'local' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  expect(request.mock.calls.map(([url]) => String(url))).toEqual([
    'http://127.0.0.1:11434/api/chat',
  ]);
});

test('远端图片解析需独立确认，增强解析结果先脱敏再送模型', async () => {
  const { controller, providerId, id, systemId, root, request } = await setup();
  controller.discard(id);
  const filename = path.join(root, '交接.png');
  await fs.writeFile(
    filename,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgqPr/HwAEcAJ5Qhlc0gAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  controller.policy.saveParser({
    enabled: true,
    kind: 'docling',
    model: '',
    providerId: null,
    baseUrl: 'https://parse.invalid',
    confirmCloudConsent: true,
  });
  const job = controller.choose(filename, { systemId, kind: 'all' }).job!;
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'));
  const selection = { id: job.id, providerId, model: 'qwen3:4b' };
  const plan = controller.plan(selection);
  expect(() => controller.analyze({ ...selection, consent: plan.token })).toThrow(/二次确认/);
  expect(request).not.toHaveBeenCalled();
  controller.analyze({ ...selection, consent: plan.token, riskConsent: plan.riskToken });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'), {
    timeout: 4000,
  });
  expect(controller.snapshot().job!.passwordSources).toHaveLength(1);
  expect(JSON.stringify(request.mock.calls)).not.toContain('ocr-password-marker');
});

test('锁定保留校对稿和位置，重读仅接受原文件，恢复后可保存密码', async () => {
  const { controller, id, providerId, vault, store, root } = await setup();
  await vault.initialize('test-master-lock');
  controller.analyze({ id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  const before = controller.snapshot().job!;
  vault.lock();
  const after = controller.snapshot().job!;
  expect(after.candidates).toEqual(before.candidates);
  expect(after.lockedRefs).toEqual(['s10']);
  const candidates = after.candidates.map((c) => ({ ...c, reviewed: true }));
  await vault.unlock('test-master-lock');
  expect(() => controller.commit({ id, candidates, passwordEdits: {} })).toThrow(/锁定时已清除/);
  const file = path.join(root, '合成.csv'),
    bytes = await fs.readFile(file);
  await fs.appendFile(file, '已变更');
  await expect(controller.recover(id)).rejects.toThrow(/文件已更改/);
  await fs.writeFile(file, bytes);
  await controller.recover(id);
  controller.commit({ id, candidates, passwordEdits: {} });
  expect(vault.read(store.snapshot().accounts[0].id, 'password')).toBe('fixture-controller-secret');
});

test('Agent 渐进读取脱敏来源、同回合建环境改名和撤销，普通对话库保持原状', async () => {
  const { controller, id, providerId, request, store } = await setup();
  const { AgentLocalDb } = await import('../electron/agent/local-db');
  const local = new AgentLocalDb(store.directory);
  cleanup.push(async () => local.close());
  const calls = (name: string, args: unknown) => ({
    tool_calls: [
      {
        index: 0,
        id: 'cmd-' + name,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  });
  request.mockResolvedValueOnce({ ...output(), ...calls('read_import', { start: 1, limit: 10 }) });
  controller.analyze({ id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  const before = controller.snapshot().job!.candidates;
  request.mockResolvedValueOnce({
    ...output(),
    ...calls('edit_draft', {
      action: 'change',
      ids: [before[0].id],
      name: '合成服务器北区',
      newEnvironment: '联调',
      tags: ['需复查'],
    }),
  });
  request.mockResolvedValueOnce({ ...output(), content: '已调整。' });
  await controller.refine({
    id,
    revision: 0,
    candidates: before,
    newEnvironments: [],
    command: '改成北区，放到新环境联调',
  });
  const after = controller.snapshot().job!;
  expect(after.candidates[0]).toMatchObject({
    name: '合成服务器北区',
    tags: ['需复查'],
    reviewed: false,
  });
  expect(after.environments?.[0].name).toBe('联调');
  expect(after.candidates[0].environmentIds).toEqual([after.environments![0].tempId]);
  expect(after.undoToken).toBeTruthy();
  controller.undo(id, after.undoToken!);
  expect(controller.snapshot().job!.candidates).toEqual(before);
  expect(controller.snapshot().job!.environments).toEqual([]);
  expect(() => controller.undo(id, after.undoToken!)).toThrow();
  expect(JSON.stringify(request.mock.calls)).not.toContain('fixture-controller-secret');
  expect(store.snapshot().resources).toHaveLength(0);
  expect(local.listSessions()).toEqual([]);
});

test('旧服务须显式迁移，忽略后不再提示，不删除本机模型，凭据通过完整备份恢复', async () => {
  const { LegacyImportModel } = await import('../electron/legacy-import-model');
  const { root, controller, vault, store } = await setup();
  const { root: other, vault: destination, store: second, controller: restored } = await setup();
  const legacy = path.join(root, 'analysis-models.json');
  const directory = path.join(root, 'local-models');
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, 'model'), 'kept');
  const config = {
    name: '旧模型',
    model: 'sample',
    endpoint: 'https://models.invalid/v1',
    revision: 'v1',
    secret: Buffer.from('fake-encrypted').toString('base64'),
  };
  await fs.writeFile(legacy, JSON.stringify({ service: config }));
  const decrypt = vi.fn(() => 'fixture-migrated-secret');
  const importer = new LegacyImportModel(root, controller.providers, decrypt);
  const info = importer.status();
  expect(info.directory).toBe(directory);
  expect(info.service?.name).toBe('旧模型');
  expect(JSON.stringify(info)).not.toContain(config.secret);
  expect(decrypt).not.toHaveBeenCalled();
  expect(controller.providers.list()).toHaveLength(1);
  await vault.initialize('backup-fixture-password');
  expect(() => importer.apply('migrate', 'stale')).toThrow();
  importer.apply('migrate', info.service!.token);
  expect(importer.status().service).toBeUndefined();
  expect(() => importer.apply('migrate', info.service!.token)).toThrow();
  const saved = controller.providers.list().find((p) => p.name === config.name)!;
  expect(saved).toMatchObject({ hasApiKey: true, cloudConsentAt: null });
  expect(JSON.stringify(saved)).not.toContain('fixture-migrated-secret');
  expect(await fs.readFile(path.join(directory, 'model'), 'utf8')).toBe('kept');
  const archive = path.join(other, 'portable.cwb');
  await new Backups(store, () => vault).create(archive);
  await destination.initialize('fixture-destination');
  const backups = new Backups(second, () => destination);
  const preview = await backups.inspect(archive, 'backup-fixture-password');
  await backups.restore(preview.token);
  await destination.unlock('fixture-destination');
  expect(restored.providers.resolveCredentials(saved.id).apiKey).toBe('fixture-migrated-secret');
  await fs.writeFile(legacy, JSON.stringify({ service: { ...config, revision: 'v2' } }));
  importer.apply('ignore', importer.status().service!.token);
  expect(
    new LegacyImportModel(root, controller.providers, decrypt).status().service,
  ).toBeUndefined();
  expect(decrypt).toHaveBeenCalledOnce();
});

test.each(['anthropic', 'ollama'] as const)('统一服务 %s 也只能读取脱敏来源', async (protocol) => {
  const { controller, id, request } = await setup();
  const provider = controller.providers.save({
    name: protocol,
    protocol,
    baseUrl: 'http://127.0.0.1:11434',
    models: ['demo'],
    defaultModel: 'demo',
  });
  const selection = { id, providerId: provider.id, model: 'demo' };
  expect(controller.plan(selection).remote).toBe(false);
  controller.analyze(selection);
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  expect(controller.snapshot().job?.candidates[0].accounts[0].passwordRef).toBe('s10');
  expect(JSON.stringify(request.mock.calls)).not.toContain('fixture-controller-secret');
});
test('跨文档重复出现密码时，正文、来源位置、读取工具和目标系统摘要都不泄漏已知秘密', async () => {
  const { controller, id, systemId, root, providerId, store, request } = await setup();
  controller.discard(id);
  store.mutate({
    type: 'resource.save',
    kind: 'server',
    systemId,
    environmentId: null,
    name: '目标摘要 DB_PASSWORD=ordinary-leak',
  });
  store.mutate({
    type: 'resource.save',
    kind: 'server',
    systemId,
    environmentId: null,
    name: '历史资料 fixture-controller-secret',
  });
  const file = path.join(root, '复制.md');
  await fs.writeFile(file, '服务器说明中重复的 fixture-controller-secret');
  const job = controller.prepare({ systemId, kind: 'all' }, [
    file,
    path.join(root, '合成.csv'),
  ]).job!;
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'));
  expect(JSON.stringify(controller.sources(job.id, ['s1']))).not.toContain(
    'fixture-controller-secret',
  );
  controller.analyze({ id: job.id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(request).toHaveBeenCalled());
  expect(JSON.stringify(request.mock.calls)).not.toMatch(/fixture-controller-secret|ordinary-leak/);
});
test('粘贴带引号的 CSV 密码列、初始口令和独立密钥均在本机隔离', async () => {
  const { controller, id, systemId, providerId, request } = await setup();
  controller.discard(id);
  const job = controller.prepare({
    systemId,
    kind: 'all',
    text: '名称,用户名,初始密码,说明\n结算,api,"value,private",sk-synthetic-123456789',
  }).job!;
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'));
  expect(controller.snapshot().job?.passwordSources).toHaveLength(1);
  controller.analyze({ id: job.id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(request).toHaveBeenCalled());
  expect(JSON.stringify(request.mock.calls)).not.toMatch(/value,private|sk-synthetic/);
});

test('扫描 PDF 只在双重确认后逐页栅格化，凭据二次隔离，临时页面访问及时失效', async () => {
  const { controller, id, systemId, root, providerId, request, raster, visual } = await setup();
  controller.discard(id);
  const { pdfFixture } = await import('./fixtures/knowledge-samples');
  const file = path.join(root, '扫描.pdf');
  await fs.writeFile(file, pdfFixture(['', '']));
  const service = controller.providers.save({
    name: '视觉',
    protocol: 'openai-compatible',
    baseUrl: 'https://vlm.invalid/v1',
    models: ['v'],
    defaultModel: 'v',
    confirmCloudConsent: true,
  });
  controller.policy.saveParser({
    enabled: true,
    kind: 'vlm',
    baseUrl: service.baseUrl,
    model: 'v',
    providerId: service.id,
    confirmCloudConsent: true,
  });
  const job = controller.choose(file, { systemId, kind: 'all' }).job!;
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'), { timeout: 6000 });
  const input = { id: job.id, providerId, model: 'qwen3:4b' };
  const plan = controller.plan(input);
  expect(plan.riskToken).toBeTruthy();
  expect(() => controller.analyze({ ...input, consent: plan.token })).toThrow(/二次确认/);
  expect(raster).not.toHaveBeenCalled();
  controller.analyze({ ...input, consent: plan.token, riskConsent: plan.riskToken });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'), {
    timeout: 5000,
  });
  expect(raster.mock.calls.map((c) => c[1])).toEqual([1, 2]);
  for (const [url] of raster.mock.calls)
    expect(controller.gate.rasterResource(url).status).toBe(404);
  expect(visual).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(request.mock.calls)).not.toContain('raster-secret');
  expect(controller.snapshot().job?.passwordSources).toHaveLength(2);
});

test('跨文件主备连接、多账号保留原行引用，分拆再合并，伪造密码引用与跨系统引用都被拒绝', async () => {
  const { controller, id, systemId, root, providerId, request, store } = await setup();
  controller.discard(id);
  const paths = ['主库', '备库'].map((n) => path.join(root, n + '.csv'));
  for (const [i, f] of paths.entries())
    await fs.writeFile(
      f,
      '名称,连接名称,地址,用户名,密码\n业务库,' +
        (i ? '备用' : '主用') +
        ',db-' +
        i +
        ',reader-' +
        i +
        ',synthetic-db-pass-' +
        i +
        '\n',
    );
  const job = controller.prepare({ systemId, kind: 'all' }, paths).job!;
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'));
  const ref = (n: number, value: string) => ({ source: 's' + n, value });
  const item = {
    key: 'db',
    kind: 'database',
    name: ref(6, '业务库'),
    connections: [0, 1].map((i) => ({
      label: ref(7 + 10 * i, i ? '备用' : '主用'),
      address: ref(8 + 10 * i, 'db-' + i),
    })),
    accounts: [0, 1].map((i) => ({
      username: ref(9 + 10 * i, 'reader-' + i),
      passwordSource: 's' + (10 + 10 * i),
    })),
  };
  request.mockResolvedValueOnce({ ...output(), content: JSON.stringify({ candidates: [item] }) });
  controller.analyze({ id: job.id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  const initial = controller.snapshot().job!.candidates[0];
  expect(initial.connections.map((c) => c.address)).toEqual(['db-0', 'db-1']);
  expect(initial.accounts.map((c) => c.passwordRef)).toEqual(['s10', 's20']);
  const refs = controller.sources(job.id, initial.sourceIds);
  expect(refs.some((r) => r.location.includes('主库.csv'))).toBe(true);
  expect(refs.some((r) => r.location.includes('备库.csv'))).toBe(true);
  const edit = async (args: object) => {
    const current = controller.snapshot().job!;
    request.mockResolvedValueOnce({
      ...output(),
      tool_calls: [
        {
          index: 0,
          id: 'adjust',
          type: 'function',
          function: { name: 'edit_draft', arguments: JSON.stringify(args) },
        },
      ],
    });
    request.mockResolvedValueOnce({ ...output(), content: '已调整' });
    return (
      await controller.refine({
        id: job.id,
        revision: current.revision ?? 0,
        candidates: current.candidates,
        newEnvironments: [],
        command: '按主备调整',
      })
    ).job!.candidates;
  };
  const split = await edit({
    action: 'split',
    ids: [initial.id],
    name: '备用',
    partIds: [initial.connections[1].id, initial.accounts[1].id],
  });
  expect(split).toHaveLength(2);
  const merged = await edit({ action: 'merge', ids: split.map((c) => c.id) });
  expect(merged).toHaveLength(1);
  expect(merged[0].accounts).toEqual(initial.accounts);
  expect(merged[0].connections).toEqual(initial.connections);
  expect(merged[0].sourceIds).toEqual(initial.sourceIds);
  const fake = structuredClone(merged);
  const input = {
    id: job.id,
    candidates: fake,
    newEnvironments: [],
    command: '按主备调整',
    revision: 2,
  };
  fake[0].accounts[0].passwordRef = 's1';
  await expect(controller.refine(input)).rejects.toThrow(/密码引用/);
  fake[0].accounts[0].passwordRef = 's10';
  const other = store.mutate({ type: 'system.save', name: '其他系统' }).createdId!;
  const server = store.mutate({
    type: 'resource.save',
    kind: 'server',
    name: '外部节点',
    systemId: other,
    environmentId: null,
  }).createdId!;
  fake[0].connections[0].server = { existing: server };
  await expect(controller.refine(input)).rejects.toThrow(/关联对象/);
  expect(JSON.stringify(request.mock.calls)).not.toContain('synthetic-db-pass');
});

test('首轮仅允许推荐已授权的同类已有对象，推荐不能自动确认或选择更新', async () => {
  const { controller, id, systemId, store, request, providerId } = await setup();
  const target = store.mutate({
    type: 'resource.save',
    kind: 'server',
    systemId,
    environmentId: null,
    name: '原合成服务器',
    address: '192.0.2.99',
  }).createdId!;
  const result = JSON.parse(output().content);
  result.candidates[0].suggestUpdateId = target;
  request.mockResolvedValue({ ...output(), content: JSON.stringify(result) });
  controller.analyze({ id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  const candidate = controller.snapshot().job!.candidates[0];
  expect(candidate.advice?.targetId).toBe(target);
  expect(candidate.update).toBeUndefined();
  expect(candidate.reviewed).toBe(false);
  expect(store.snapshot().resources[0].name).toBe('原合成服务器');
  controller.discard(id);
  controller.policy.update({ capabilities: { ledgerDetailRead: false } });
  const job = controller.prepare({ systemId, kind: 'all', text: '服务器' }).job!;
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'));
  controller.analyze({ id: job.id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  expect(controller.snapshot().job!.candidates[0].advice?.targetId).toBeUndefined();
  expect(JSON.stringify(request.mock.calls.at(-1))).not.toContain('原合成服务器');
});

test('首轮未识别时可用原文补建候选并撤销，空批次仍然禁止提交', async () => {
  const { controller, id, providerId, request } = await setup();
  request.mockResolvedValueOnce({ ...output(), content: '{"candidates":[]}' });
  controller.analyze({ id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  expect(controller.snapshot().job!.candidates).toHaveLength(0);
  request.mockResolvedValueOnce({
    ...output(),
    tool_calls: [
      {
        index: 0,
        id: 'create',
        type: 'function',
        function: {
          name: 'edit_draft',
          arguments: JSON.stringify({ action: 'create', records: output().content }),
        },
      },
    ],
  });
  request.mockResolvedValueOnce({ ...output(), content: '已补录' });
  const result = (
    await controller.refine({
      id,
      revision: 0,
      command: '从表格补录服务器',
      candidates: [],
      newEnvironments: [],
    })
  ).job!;
  expect(result.candidates[0].accounts[0].passwordRef).toBe('s10');
  expect(result.candidates[0].reviewed).toBe(false);
  expect(controller.undo(id, result.undoToken!).job!.candidates).toEqual([]);
  expect(() => controller.commit({ id, candidates: [], passwordEdits: {} })).toThrow();
});
test('大文档按完整记录分页，工具结果可直接解析并继续读取下一页', async () => {
  const { controller, id, systemId, providerId, request } = await setup();
  controller.discard(id);
  const job = controller.prepare({
    systemId,
    kind: 'all',
    text: Array.from({ length: 50 }, (_, i) => '资料' + i + ' ' + '段'.repeat(800)).join('\n'),
  }).job!;
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('ready'));
  request.mockResolvedValue({ ...output(), content: '{"candidates":[]}' });
  request.mockResolvedValueOnce({
    ...output(),
    tool_calls: [
      {
        index: 0,
        id: 'read',
        type: 'function',
        function: { name: 'read_import', arguments: '{"limit":100}' },
      },
    ],
  });
  controller.analyze({ id: job.id, providerId, model: 'qwen3:4b' });
  await vi.waitFor(() => expect(controller.snapshot().job?.phase).toBe('review'));
  const body = JSON.parse(String(request.mock.calls[1][1]!.body));
  const result = body.messages.at(-1);
  expect(result.role).toBe('tool');
  const data = JSON.parse(result.content);
  expect(result.content.length).toBeLessThanOrEqual(30000);
  expect(data.items[0].text).toBe('资料0 ' + '段'.repeat(800));
  expect(data.nextStart).toBe(data.items.length + 1);
  expect(data.nextStart).toBeLessThanOrEqual(data.total);
});
