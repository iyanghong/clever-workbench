import { expect, test, afterEach } from 'vitest';
import { Store } from '../electron/store';
import { Vault } from '../electron/vault';
import { ActionRegistry, ActionBroker, hostCaller } from '../electron/marketplace/actions';
import { ActionUI } from '../electron/marketplace/action-ui';
import { HostActions } from '../electron/marketplace/host-actions';
import { toolFixture } from './tool-package-fixture';
import { inspectToolPackage } from '../electron/marketplace/package';
import { ToolRepository } from '../electron/marketplace/repository';
import type { ActionMessage } from '../src/marketplace-types';
import { loadMarkdown } from '../src/shared/markdown';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const roots: Store[] = [];
afterEach(() => {
  for (const store of roots.splice(0)) {
    store.close();
    fs.rmSync(store.root, { recursive: true, force: true });
  }
});

async function setup() {
  const store = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'action-host-')));
  roots.push(store);
  const registry = new ActionRegistry(),
    repo = new ToolRepository(store);
  const state = { allow: false, generation: store.generation, change: false };
  const messages: ActionMessage[] = [];
  const ui = new ActionUI((message) => {
    messages.push(message);
    if (message.kind === 'confirm') {
      if (state.change) state.generation = 'changed';
      ui.respond(message.token, state.allow);
    }
  });
  const host = new HostActions(
    store,
    registry,
    ui,
    async (markdown) => loadMarkdown(markdown).content,
  );
  const broker = new ActionBroker({
    registry,
    generation: () => state.generation,
    guard: (gen) => {
      if (gen !== state.generation) throw Error('代次已变化');
    },
    open: () => ({ opened: true }),
    host: (action, input, ctx) => host.execute(action, input, ctx),
    external: (_action, input, ctx) => ctx.invoke(String(input.id), input.body),
  });
  const permissions = [
    'host:tasks:read',
    'host:tasks:write',
    'host:documents:write',
    'host:documents:read',
    'host:ledger:read',
    'host:search:read',
  ];
  const actions = [
    {
      name: 'forward',
      mode: 'headless',
      effect: 'read',
      title: '转交',
      description: '转交',
      inputSchema: { type: 'object' },
    },
  ];
  for (const [id, grants] of [
    ['limited', ['tool:relay:*']],
    ['relay', permissions],
    ['allowed', [...permissions, 'tool:relay:*']],
  ] as const) {
    await repo.install(
      await inspectToolPackage(
        await toolFixture({ name: id, id, permissions: grants, actions }, '<p>示例</p>', [
          ['dist/actions.js', 'export default {}'],
        ]),
      ),
    );
  }
  registry.replaceTools(repo.installed());
  const call = (id: string, body: unknown = {}, caller = 'allowed') =>
    broker.invoke(broker.caller(caller), id, body);
  return { store, call, state, messages, broker };
}
test('工作台按字段筛选普通资料，不暴露凭据、私钥、偏好和已删除对象', async () => {
  const { store, call } = await setup();
  const systemId = store.mutate({ type: 'system.save', name: '生产平台' }).createdId!;
  const environmentId = store.mutate({
    type: 'environment.save',
    systemId,
    name: '生产',
  }).createdId!;
  const accountId = store.mutate({
    type: 'account.save',
    name: '生产管理员',
    username: 'test-hidden-username',
    environmentId,
  }).createdId!;
  const vault = new Vault(store);
  await vault.initialize('fixture-master');
  for (const kind of ['password', 'token', 'privateKey'] as const)
    vault.save(accountId, kind, 'test-hidden-' + kind);
  vault.lock();
  const taskId = store.mutate({
    type: 'task.create',
    draft: {
      title: '生产复核',
      content: { type: 'doc' },
      projectId: null,
      systemId,
      markdown: 'test-hidden-body',
    },
  }).createdId!;
  const doc = store.mutate({ type: 'document.create' }).createdId!;
  await store.knowledge.trash(doc, (filename) => fs.promises.unlink(filename));
  const summary = await call('host.ledger.system-summary', { systemId });
  expect(summary).toMatchObject({
    accounts: [{ id: accountId, name: '生产管理员' }],
    environments: [{ id: environmentId }],
  });
  const tasks = await call('host.tasks.list', {
    status: 'open',
    keyword: '复核',
    systemId,
    limit: 1,
  });
  expect(tasks).toMatchObject([{ title: '生产复核' }]);
  const search = await call('host.search.query', { query: '生产' });
  expect(JSON.stringify([summary, tasks, search])).not.toContain('test-hidden');
  expect(await call('host.search.query', { query: 'test-hidden-password' })).toEqual([]);
  expect(await call('host.documents.list')).toEqual([]);
  await expect(call('host.documents.get', { id: doc })).rejects.toThrow(/文档/);
  store.mutate({ type: 'task.delete', id: taskId });
  expect(await call('host.tasks.list')).toEqual([]);
  await expect(call('host.tasks.list', { limit: 101 })).rejects.toThrow(/limit/);
});
test('禁止借高权限工具读取或创建工作台资料，用户可拒绝，确认后单次提交并保留草稿', async () => {
  const { call, state, messages, store } = await setup();
  const via = (id: string, body: unknown, caller = 'allowed') =>
    call('tool.relay.forward', { id, body }, caller);
  await expect(via('host.tasks.list', {}, 'limited')).rejects.toThrow(/权限/);
  await expect(via('host.tasks.create', { title: '不可创建' }, 'limited')).rejects.toThrow(/权限/);
  expect(messages).toEqual([]);
  const draft = { title: '记录', markdown: '检查结果' };
  await expect(via('host.documents.create', draft)).rejects.toThrow(/取消/);
  expect(store.snapshot().documents).toEqual([]);
  expect(messages[0]).toMatchObject({ kind: 'confirm', subject: '记录', markdown: '检查结果' });
  expect(JSON.stringify(messages[0])).toMatch(/allowed.*relay.*创建技术文档/);
  state.allow = true;
  const result = (await via('host.documents.create', draft)) as { id: string };
  expect(await call('host.documents.get', { id: result.id })).toMatchObject(draft);
  expect(messages.at(-1)).toMatchObject({ kind: 'refresh', module: 'documents' });
  store.saveDraft({ title: '未完成', projectId: null, markdown: '', content: { type: 'doc' } });
  await call('host.tasks.create', { title: '已创建' });
  expect(store.snapshot().draft?.title).toBe('未完成');
  expect(await call('host.tasks.list')).toMatchObject([{ title: '已创建' }]);
  state.change = true;
  await expect(call('host.tasks.create', { title: '代次变化' })).rejects.toThrow(/代次/);
  expect(store.snapshot().tasks).toHaveLength(1);
});
test('主体导航只接受已知页面与有效资料，不能借通用导航打开特定工具', async () => {
  const { broker } = await setup();
  await expect(
    broker.invoke(hostCaller, 'host.ui.navigate', { module: 'tools', objectId: 'relay' }),
  ).rejects.toThrow('导航');
  await expect(
    broker.invoke(hostCaller, 'host.ui.navigate', { module: 'settings' }),
  ).rejects.toThrow('参数');
});

test('原有外部工具权限只读普通 Markdown，不能借列表、搜索、直接 ID 或转调读取新文件类型与敏感待审文件', async () => {
  const { store, call } = await setup(),
    kb = store.knowledge;
  const space = kb.spaces.get();
  kb.folder(space.id, '内部目录');
  const add = (name: string, text: string) =>
    kb.importFile(space.id, '内部目录', name, Buffer.from(text));
  const note = add('说明.md', '# 可见说明\n常规内容');
  const forbidden = [
    add('内网配置.json', '{"address":"专属服务器"}'),
    add('部署表.csv', '主机,端口\n专属服务器,443'),
    add('交付.md', 'password: fictional-sensitive'),
    add('参数.txt', '专属服务器'),
  ];
  await kb.parsePending();
  const list = await call('host.documents.list');
  expect(list).toEqual([{ id: note, title: '说明', updatedAt: expect.any(Number) }]);
  const detail = await call('host.documents.get', { id: note });
  expect(detail).toEqual({
    id: note,
    title: '说明',
    markdown: '# 可见说明\n常规内容',
    updatedAt: expect.any(Number),
  });
  expect(await call('host.search.query', { query: '专属服务器' })).toEqual([]);
  expect(await call('host.search.query', { query: 'fictional-sensitive' })).toEqual([]);
  for (const id of forbidden) {
    for (const action of [
      'host.documents.get',
      'host.documents.outline',
      'host.documents.read-section',
    ]) {
      await expect(call(action, { id })).rejects.toThrow(/文档/);
    }
    await expect(
      call('tool.relay.forward', { id: 'host.documents.get', body: { id } }),
    ).rejects.toThrow(/文档/);
  }
});
