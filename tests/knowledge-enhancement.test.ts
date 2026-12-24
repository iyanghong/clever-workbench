import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../electron/store';
import { Vault } from '../electron/vault';
import { ModelProviderStore } from '../electron/agent/providers';
import { AgentPolicyStore } from '../electron/agent/policy';
import { EnhancedParser } from '../electron/knowledge/enhanced';
import { samples } from './fixtures/knowledge-samples';
import type { EnhancedParserDraft, ParseProgress } from '../src/knowledge-types';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const local: EnhancedParserDraft = {
  enabled: true,
  kind: 'docling',
  model: '',
  providerId: null,
  baseUrl: 'http://127.0.0.1:5001',
};
const remote = { ...local, baseUrl: 'https://parse.invalid', apiKey: 'independent-parser-secret' };
async function harness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-enhance-')),
    folder = path.join(root, 'files');
  const store = new Store(path.join(root, 'db'), { defaultSpace: folder }),
    vault = new Vault(store);
  const requests: { url: string; options: RequestInit }[] = [],
    progress: ParseProgress[] = [];
  let reply: (request: RequestInit) => Response | Promise<Response> = () =>
    Response.json({ document: { md_content: '第一段\n<!-- page -->\n第二段' } });
  const send: typeof fetch = async (input, options = {}) => {
    requests.push({ url: String(input), options });
    return reply(options);
  };
  const providers = new ModelProviderStore(store, vault, send),
    policy = new AgentPolicyStore(store, vault, providers);
  const parser = new EnhancedParser(store, policy, {
    send,
    raster: async () => new Uint8Array(fs.readFileSync(path.join(folder, '图片.png'))),
    notify: (p) => progress.push(p),
  });
  cleanup.push(() => {
    parser.abortAll();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  await vault.initialize('test-master');
  await samples(folder);
  await store.knowledge.refresh();
  await store.knowledge.parsePending();
  const find = (file: string) => store.snapshot().documents.find((d) => d.relativePath === file)!;
  return {
    parser,
    policy,
    vault,
    store,
    providers,
    folder,
    find,
    requests,
    progress,
    reply: (fn: typeof reply) => (reply = fn),
  };
}
test('增强解析需要端点专属同意，密钥随主密码重加密，拒绝跨端点复用与敏感外发', async () => {
  const { store, vault, policy, parser, find, requests } = await harness();
  for (const baseUrl of [
    'http://parse.invalid',
    'https://me:pwd@parse.invalid',
    'https://parse.invalid?token=bad',
    'file:///tmp/1',
    'http://127.0.0.1@remote.invalid',
  ])
    expect(() => policy.saveParser({ ...remote, baseUrl, confirmCloudConsent: true })).toThrow();
  expect(() => policy.saveParser(remote)).toThrow(/外发/);
  policy.saveParser({ ...remote, confirmCloudConsent: true });
  expect(JSON.stringify(policy.get())).not.toContain(remote.apiKey);
  expect(JSON.stringify(store.db.prepare('SELECT * FROM agent_secrets').all())).not.toContain(
    remote.apiKey,
  );
  expect(JSON.stringify(store.db.prepare('SELECT * FROM agent_settings').all())).not.toContain(
    remote.apiKey,
  );
  await vault.rotate('test-master', 'next-master');
  vault.lock();
  await vault.unlock('next-master');
  expect(vault.agentSecret('parser-custom')).toBe(remote.apiKey);
  await expect(parser.run(find('交接.csv').id)).rejects.toThrow(/敏感/);
  expect(requests).toHaveLength(0);
  await parser.run(find('扫描件.pdf').id);
  const { url, options } = requests[0];
  expect(url).toBe('https://parse.invalid/v1/convert/file');
  expect(new Headers(options.headers).get('X-Api-Key')).toBe(remote.apiKey);
  expect((options.body as FormData).get('files')).toBeInstanceOf(Blob);
  expect(options.redirect).toBe('manual');
  expect(() =>
    policy.saveParser({ ...remote, baseUrl: 'https://other.invalid', apiKey: '' }),
  ).toThrow(/外发/);
  policy.saveParser(local);
  expect(vault.agentSecret('parser-custom')).toBe('');
});
test('Docling 解析保留页码和原文件，另存笔记不覆盖，MinerU 可接替，取消和网络异常保留原缓存', async () => {
  const { store, parser, find, policy, requests, reply, folder, progress } = await harness();
  const file = find('备份.pdf'),
    kb = store.knowledge,
    original = fs.readFileSync(path.join(folder, '备份.pdf'));
  policy.saveParser(local);
  reply(
    () =>
      new Response('untrusted-key', { status: 302, headers: { Location: 'https://sink.invalid' } }),
  );
  await expect(parser.run(file.id)).rejects.toThrow(/重定向/);
  expect(kb.parsed(file.id)?.parserKind).toBe('pure-js');
  expect(requests).toHaveLength(1);
  reply(() => new Response('refused', { headers: { 'Content-Length': String(30 * 1024 * 1024) } }));
  await expect(parser.run(file.id)).rejects.toThrow(/过大|超/);
  reply(() => Response.json({ document: { md_content: '第一段\n<!-- page -->\n第二段' } }));
  await parser.run(file.id);
  expect(progress.at(-1)?.phase).toBe('done');
  expect(kb.parsed(file.id)?.sections[1]).toMatchObject({
    locator: { type: 'page', anchor: '2' },
    text: '第二段',
  });
  expect(store.globalSearch('第二段').some((h) => h.id === file.id)).toBe(true);
  expect(fs.readFileSync(path.join(folder, '备份.pdf'))).toEqual(original);
  fs.writeFileSync(path.join(folder, '备份.解析稿.md'), '已有稿件');
  const note = parser.saveNote(file.id);
  expect(store.document(note)).toMatchObject({
    relativePath: '备份.解析稿 (2).md',
    markdown: expect.stringContaining('第二段'),
  });
  expect(fs.readFileSync(path.join(folder, '备份.解析稿.md'), 'utf8')).toBe('已有稿件');
  policy.saveParser({ ...local, kind: 'mineru' });
  reply(() =>
    Response.json({
      results: {
        file: {
          md_content: '识别输出',
          content_list: JSON.stringify([{ type: 'text', text: '识别输出', page_idx: 1 }]),
        },
      },
    }),
  );
  await parser.run(file.id);
  expect(requests.at(-1)?.url).toBe(local.baseUrl + '/file_parse');
  expect(kb.parsed(file.id)).toMatchObject({
    parserKind: 'mineru',
    sections: [{ locator: { type: 'page', anchor: '2' } }],
  });
  reply(
    async (options) =>
      new Promise((_, reject) =>
        options.signal?.addEventListener('abort', () => reject(Error('never-display-secret'))),
      ),
  );
  const waiting = parser.run(file.id);
  await new Promise((resolve) => setTimeout(resolve, 10));
  parser.cancel(file.id);
  await expect(waiting).rejects.toThrow(/取消/);
  expect(kb.parsed(file.id)?.parserKind).toBe('mineru');
  expect(JSON.stringify(progress)).not.toContain('never-display-secret');
});
test.each(['openai-compatible', 'anthropic'] as const)(
  'VLM %s 逐页处理并拒绝保存过时结果',
  async (protocol) => {
    const { store, parser, policy, providers, find, requests, reply, folder } = await harness();
    const provider = providers.save({
      protocol,
      baseUrl: 'https://vlm.invalid/v1',
      name: '视觉',
      models: ['vision'],
      defaultModel: 'vision',
      apiKey: 'provider-key',
      confirmCloudConsent: true,
    });
    const draft = {
      ...local,
      kind: 'vlm' as const,
      providerId: provider.id,
      baseUrl: '',
      model: 'vision',
    };
    expect(() => policy.saveParser(draft)).toThrow(/外发/);
    policy.saveParser({ ...draft, confirmCloudConsent: true });
    const doc = find('扫描件.pdf');
    const result = () =>
      Response.json(
        protocol === 'anthropic'
          ? { content: [{ type: 'text', text: '控制台截图' }] }
          : { choices: [{ message: { content: '控制台截图' } }] },
      );
    reply(result);
    await parser.run(doc.id);
    expect(requests).toHaveLength(2);
    expect(requests[0].url).toBe(
      'https://vlm.invalid/v1/' + (protocol === 'anthropic' ? 'messages' : 'chat/completions'),
    );
    expect(requests[0].options.body).toContain(
      protocol === 'anthropic' ? 'image/png' : 'data:image/png;base64,',
    );
    expect(store.knowledge.parsed(doc.id)?.sections.map((s) => s.locator.anchor)).toEqual([
      '1',
      '2',
    ]);
    reply(() => {
      fs.writeFileSync(path.join(folder, '扫描件.pdf'), 'changed');
      return result();
    });
    await expect(parser.run(doc.id)).rejects.toThrow(/修改|变化/);
  },
);

test('自动增强只提交获准目录中的新 PDF 和扫描件，敏感、不相邻、重复对账及撤权后不提交', async () => {
  const { store, requests, policy, parser, find, folder } = await harness();
  const { pdfFixture } = await import('./fixtures/knowledge-samples');
  const kb = store.knowledge,
    space = kb.spaces.get();
  policy.saveParser({ ...remote, confirmCloudConsent: true });
  const update = (automatic: string[]) =>
    policy.configureSpace({
      type: 'configure',
      spaceId: space.id,
      name: space.name,
      accessMode: 'read-write',
      isDefault: true,
      rules: { agent: [], automatic },
    });
  update(['收件']);
  expect(policy.get().authorizedSpaces).toEqual({});
  kb.onExtracted = (id) => parser.enqueue(id);
  for (const dir of ['收件/项目', '收件箱'])
    fs.mkdirSync(path.join(folder, dir), { recursive: true });
  const put = (file: string, data: Buffer) => fs.writeFileSync(path.join(folder, file), data);
  put('收件/项目/保密.pdf', pdfFixture(['password: fake-example', '']));
  put('收件箱/同名.pdf', pdfFixture());
  put('收件/项目/部署.pdf', pdfFixture());
  put('收件/项目/流程.png', fs.readFileSync(path.join(folder, '图片.png')));
  put('收件/项目/正文.txt', Buffer.from('普通资料'));
  await kb.refresh();
  await kb.parsePending();
  await expect.poll(() => kb.parsed(find('收件/项目/流程.png').id)?.parserKind).toBe('docling');
  await expect.poll(() => kb.parsed(find('收件/项目/部署.pdf').id)?.parserKind).toBe('docling');
  expect(find('收件/项目/保密.pdf').sensitivityStatus).toBe('pending-review');
  expect(requests).toHaveLength(2);
  await kb.refresh();
  await kb.parsePending();
  update([]);
  put('收件/项目/后续.pdf', pdfFixture());
  await kb.refresh();
  await kb.parsePending();
  expect(kb.parsed(find('收件/项目/后续.pdf').id)?.parserKind).toBe('pure-js');
  expect(requests).toHaveLength(2);
});

test('自动增强在发出每一页前复核目录权限，撤销后不再提交余页或写入部分结果', async () => {
  const { parser, policy, providers, find, requests, reply, store } = await harness();
  const provider = providers.save({
    protocol: 'openai-compatible',
    baseUrl: 'https://vlm.invalid/v1',
    name: '视觉',
    models: ['vision'],
    defaultModel: 'vision',
    apiKey: 'provider-key',
    confirmCloudConsent: true,
  });
  policy.saveParser({
    ...local,
    kind: 'vlm',
    providerId: provider.id,
    baseUrl: '',
    model: 'vision',
    confirmCloudConsent: true,
  });
  const space = store.knowledge.spaces.get(),
    id = find('扫描件.pdf').id;
  const automatic = (allow: boolean) =>
    policy.configureSpace({
      type: 'configure',
      spaceId: space.id,
      name: space.name,
      accessMode: 'read-write',
      isDefault: true,
      rules: { agent: [], automatic: allow ? 'all' : [] },
    });
  automatic(true);
  reply(() => {
    automatic(false);
    return Response.json({ choices: [{ message: { content: '第一页结果' } }] });
  });
  parser.enqueue(id);
  await expect.poll(() => parser.busy).toBe(false);
  expect(requests).toHaveLength(1);
  expect(parser.status(id)?.message).toContain('授权');
  expect(store.knowledge.parsed(id)?.parserKind).toBe('pure-js');
});
