import { expect, test } from 'vitest';
import { ActionRegistry, ActionBroker, hostCaller } from '../electron/marketplace/actions';
import type { InstalledTool, ToolAction } from '../src/marketplace-types';
import { fixtureManifest } from './tool-package-fixture';

function external(id: string, permissions: string[], names: string[] = []): InstalledTool {
  return {
    ...fixtureManifest,
    id,
    name: id,
    permissions,
    actions: names.map(
      (name) =>
        ({
          name,
          title: name,
          description: '测试',
          mode: 'headless',
          effect: 'read',
          inputSchema: { type: 'object' },
        }) satisfies ToolAction,
    ),
    sdkVersion: 1,
    schemaVersion: 1,
    tags: [],
    installedAt: 1,
    updatedAt: 1,
    sourceId: null,
    sourceName: '本地',
    packageHash: id,
    packageSize: 1,
  };
}
function create() {
  const registry = new ActionRegistry();
  const guard = { generation: 'v1', frozen: false };
  const broker = new ActionBroker({
    registry,
    generation: () => guard.generation,
    guard: (gen) => {
      if (guard.frozen || gen !== guard.generation) throw Error('已冻结或切换');
    },
    open: async () => ({ opened: true }),
    external: async (_action, input, ctx) => {
      const ids = String(input.rest ?? '')
        .split(',')
        .filter(Boolean);
      if (input.switch) guard.generation = 'v2';
      if (input.sensitive) broker.requireCapability(ctx.caller, 'clipboard');
      if (ids.length) return ctx.invoke(ids.shift()!, { rest: ids.join(',') });
      return { ok: true };
    },
  });
  return { registry, broker, guard };
}
test('自动登记五组内置动作，计算与各工具页面共用逻辑，同一份 Schema 描述打开参数', async () => {
  const { broker } = create();
  const list = broker.list(hostCaller, { provider: 'builtin-tool' });
  expect(list).toHaveLength(10);
  expect(list.filter((a) => a.mode === 'ui')).toHaveLength(5);
  for (const item of list)
    expect(item).toMatchObject({
      inputSchema: { type: 'object' },
      requiredPermission: item.id.split('.').join(':'),
    });
  const call = (action: string, input: unknown) =>
    broker.invoke(hostCaller, 'tool.' + action, input);
  expect(await call('data-format.process', { input: '{ "a": 1 }', operation: 'minify' })).toBe(
    '{"a":1}',
  );
  expect(await call('config-diff.compare', { left: 'x', right: 'y' })).toMatchObject({
    added: 1,
    removed: 1,
  });
  expect(await call('table-data.convert', { input: 'a,b\n1,2' })).toMatchObject({
    rows: 1,
    columns: 2,
  });
  expect(
    await call('text-transform.transform', { input: 'abc\nabc', operation: 'dedupe' }),
  ).toMatchObject({ text: 'abc' });
  expect(await call('time-cron.inspect', { input: '123', cron: '* * * * *' })).toMatchObject({
    seconds: 123,
    runs: expect.any(Array),
  });
  for (const nowInput of [{}, { input: '' }, { input: 'now' }, { input: 'NOW', cron: ' ' }]) {
    expect(await call('time-cron.inspect', nowInput)).toMatchObject({
      iso: expect.any(String),
      seconds: expect.any(Number),
    });
  }
  await expect(call('config-diff.open', { left: 1 })).rejects.toThrow(/参数/);
  await expect(call('data-format.process', { operation: 'format' })).rejects.toThrow(/input/);
  await expect(call('data-format.process', { input: '{}', operation: 'exec' })).rejects.toThrow(
    /operation/,
  );
  await expect(call('data-format.process', { input: '{}', caller: 'host' })).rejects.toThrow(
    /参数/,
  );
  await expect(call('text-transform.open', { options: { pattern: 42 } })).rejects.toThrow(
    /pattern/,
  );
  await expect(call('text-transform.open', { input: '中'.repeat(710000) })).rejects.toThrow(/2 MB/);
  await expect(call('zip-text.open', {})).rejects.toThrow(/不存在/);
});
test('权限精确匹配，按授权过滤列表，升级撤销旧权限，Agent 默认拒绝', async () => {
  const { registry, broker, guard } = create();
  const t = external('source-tool', ['tool:config-diff:*', 'tool:data-format:process']);
  registry.replaceTools([t]);
  const caller = broker.caller(t.id);
  expect(
    broker
      .list(caller)
      .map((a) => a.id)
      .sort(),
  ).toEqual(['tool.config-diff.compare', 'tool.config-diff.open', 'tool.data-format.process']);
  await expect(broker.invoke(caller, 'tool.data-format.open', {})).rejects.toThrow(/权限/);
  expect(broker.list({ ...hostCaller, kind: 'agent' })).toEqual([]);
  registry.replaceTools([{ ...t, permissions: ['tools:invoke'], packageHash: 'new' }]);
  expect(() => broker.list(caller)).toThrow(/变化/);
  const updated = broker.caller(t.id);
  expect(broker.list(updated)).toHaveLength(10);
  guard.frozen = true;
  await expect(broker.invoke(updated, 'tool.config-diff.open', {})).rejects.toThrow(/冻结/);
});
test('同一动作不得重入，第五层调用拒绝，逐跳携带原始权限并复查代次', async () => {
  const { registry, broker } = create();
  const t = external('target', ['tools:invoke', 'clipboard'], ['a', 'b', 'c', 'd', 'e']);
  registry.replaceTools([external('source', ['tools:invoke']), t]);
  const call = (input: unknown) => broker.invoke(broker.caller('source'), 'tool.target.a', input);
  await expect(call({ rest: 'tool.target.b,tool.target.c,tool.target.d' })).resolves.toEqual({
    ok: true,
  });
  await expect(
    call({ rest: 'tool.target.b,tool.target.c,tool.target.d,tool.target.e' }),
  ).rejects.toThrow(/4/);
  await expect(call({ rest: 'tool.target.b,tool.target.a' })).rejects.toThrow(/环路/);
  await expect(call({ sensitive: true })).rejects.toThrow(/权限/);
  await expect(call({ switch: true })).rejects.toThrow(/切换/);
});
