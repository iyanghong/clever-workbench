import { afterEach, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Store, schemaVersion } from '../electron/store';
import { Vault, validateVault } from '../electron/vault';
import {
  embedProviderTexts,
  ModelProviderStore,
  streamProviderChat,
  type EmbedCompatibilityMode,
} from '../electron/agent/providers';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-agent-prov-'));
  const store = new Store(dir);
  cleanup.push(() => {
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

test('SQLite 升级至 v15 并保留默认保守 Agent 策略，高版本数据库明确拒绝', () => {
  const { dir, store } = tempStore();
  expect(schemaVersion).toBe(15);
  expect(store.db.prepare('PRAGMA user_version').get()?.user_version).toBe(15);
  const tables = store.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => String(r.name));
  expect(tables).toEqual(
    expect.arrayContaining(['model_providers', 'model_provider_secrets', 'agent_settings']),
  );
  store.db.exec('PRAGMA user_version=16');
  store.close();
  expect(() => new Store(dir)).toThrow(/更新版本/);
});

test('模型服务 API Key 经 Vault AAD 加密保存，支持锁定拦截、主密码轮换且不泄露明文', async () => {
  const { store } = tempStore();
  const vault = new Vault(store);
  await vault.initialize('master-pass-1');
  const providers = new ModelProviderStore(store, vault, fetch);

  const created = providers.save({
    name: '团队网关',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.invalid/v1',
    models: ['gpt-4.1', 'gpt-4.1-mini'],
    defaultModel: 'gpt-4.1',
    apiKey: 'sk-super-secret-value-1234',
    confirmCloudConsent: true,
  });

  expect(created.hasApiKey).toBe(true);
  expect(JSON.stringify(created)).not.toContain('sk-super-secret-value-1234');
  expect(JSON.stringify(providers.list())).not.toContain('sk-super-secret-value-1234');

  const rawRow = store.db
    .prepare('SELECT value FROM model_provider_secrets WHERE providerId=?')
    .get(created.id) as { value: string };
  expect(rawRow.value).not.toContain('sk-super-secret-value-1234');
  expect(() => validateVault(store.db)).not.toThrow();
  expect(vault.modelProviderKey(created.id)).toBe('sk-super-secret-value-1234');

  // Lock prevents reading API key
  vault.lock();
  expect(() => vault.modelProviderKey(created.id)).toThrow(/解锁/);

  // Rotate master password re-encrypts model_provider_secrets transparently
  await vault.rotate('master-pass-1', 'master-pass-2');
  await vault.unlock('master-pass-2');
  expect(vault.modelProviderKey(created.id)).toBe('sk-super-secret-value-1234');

  // Invalid URLs with credentials or non-HTTPS remote are rejected
  expect(() =>
    providers.save({
      name: '非法地址',
      protocol: 'openai-compatible',
      baseUrl: 'http://remote.example.invalid/v1',
      models: ['m1'],
      defaultModel: 'm1',
    }),
  ).toThrow(/HTTPS/);
  expect(() =>
    providers.save({
      name: '带密钥地址',
      protocol: 'openai-compatible',
      baseUrl: 'https://user:pass@api.example.invalid/v1',
      models: ['m1'],
      defaultModel: 'm1',
    }),
  ).toThrow(/HTTPS|密钥/);
});

test('OpenAI 兼容与 Anthropic Messages 流式解析、Tool Calling、拒绝重定向与错误脱敏', async () => {
  // 1. OpenAI SSE with text deltas + tool_calls
  const openaiSse = [
    'data: {"choices":[{"delta":{"content":"正在"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"检查。"}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"tool__data_format__process","arguments":"{\\"input\\":"}}]}}]}\n\n',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"{}\\"}"}}]}}]}\n\n',
    'data: {"choices":[{"finish_reason":"tool_calls"}]}\n\n',
    'data: [DONE]\n\n',
  ].join('');

  const deltas: string[] = [];
  let seenInit: RequestInit | undefined;
  const openaiRes = await streamProviderChat(
    {
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'sk-openai-secret',
      model: 'gpt-4.1',
      messages: [{ role: 'user', content: '格式化' }],
      tools: [
        {
          name: 'tool__data_format__process',
          description: '格式化 JSON',
          inputSchema: { type: 'object', properties: { input: { type: 'string' } } },
        },
      ],
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d),
    },
    async (_url, init) => {
      seenInit = init;
      return new Response(openaiSse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  );
  expect(seenInit).toMatchObject({ redirect: 'error', credentials: 'omit' });
  expect(deltas.join('')).toBe('正在检查。');
  expect(openaiRes.content).toBe('正在检查。');
  expect(openaiRes.toolCalls).toEqual([
    { id: 'call_1', name: 'tool__data_format__process', arguments: { input: '{}' } },
  ]);

  // 2. Anthropic Messages SSE with text + tool_use
  const anthropicSse = [
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"分析完成"}} \n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"host__documents__get","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"id\\":\\"doc-1\\"}"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');

  const aDeltas: string[] = [];
  const anthropicRes = await streamProviderChat(
    {
      protocol: 'anthropic',
      baseUrl: 'https://anthropic.example.invalid',
      apiKey: 'sk-ant-secret',
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: '读文档' }],
      tools: [
        {
          name: 'host__documents__get',
          description: '读文档',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
      signal: new AbortController().signal,
      onDelta: (d) => aDeltas.push(d),
    },
    async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-api-key')).toBe('sk-ant-secret');
      expect(headers.get('anthropic-version')).toBeTruthy();
      return new Response(anthropicSse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  );
  expect(aDeltas.join('')).toBe('分析完成');
  expect(anthropicRes.toolCalls).toEqual([
    { id: 'toolu_1', name: 'host__documents__get', arguments: { id: 'doc-1' } },
  ]);

  // 3. Error sanitization: remote body containing API key must NOT leak in error message
  await expect(
    streamProviderChat(
      {
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.invalid/v1',
        apiKey: 'sk-never-echo-me',
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal,
      },
      async () => new Response('invalid key sk-never-echo-me raw details', { status: 401 }),
    ),
  ).rejects.toThrow(/HTTP 401/);
  try {
    await streamProviderChat(
      {
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.invalid/v1',
        apiKey: 'sk-never-echo-me',
        model: 'gpt-4.1',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        signal: new AbortController().signal,
      },
      async () => new Response('invalid key sk-never-echo-me raw details', { status: 401 }),
    );
  } catch (err) {
    expect(String(err)).not.toContain('sk-never-echo-me');
    expect(String(err)).not.toContain('raw details');
  }
});

test('本地回环 HTTP 模拟服务可端到端完成连接测试并支持中止', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => server.close());
  const port = (server.address() as { port: number }).port;

  const { store } = tempStore();
  const vault = new Vault(store);
  const providers = new ModelProviderStore(store, vault, fetch);
  const result = await providers.test({
    name: '本地回环',
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    models: ['mock-model'],
    defaultModel: 'mock-model',
    apiKey: 'test-key',
  });
  expect(result.ok).toBe(true);
  expect(result.replyPreview).toContain('OK');
});

test('支持 OpenAI Responses API、真实流式中止、302 重定向拒绝、停用主密码重加密与远端 Ollama 外发告知校验', async () => {
  // 1. OpenAI Responses API SSE (/responses)
  const responsesSse = [
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"已解析"}\n\n',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"fc_1","call_id":"call_resp_1","type":"function_call","name":"host__documents__get","arguments":""}}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\\"id\\":\\"doc-9\\"}"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
  ].join('');
  const respRes = await streamProviderChat(
    {
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.invalid/v1/responses',
      apiKey: 'sk-resp-key',
      model: 'gpt-4.1',
      messages: [
        { role: 'system', content: '系统指令' },
        { role: 'user', content: '查文档' },
      ],
      tools: [
        {
          name: 'host__documents__get',
          description: '读文档',
          inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
      signal: new AbortController().signal,
    },
    async (url, init) => {
      expect(String(url)).toBe('https://api.example.invalid/v1/responses');
      const body = JSON.parse(String(init?.body ?? '{}'));
      expect(body.instructions).toBe('系统指令');
      expect(body.input).toEqual([{ role: 'user', content: '查文档' }]);
      return new Response(responsesSse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  );
  expect(respRes.content).toBe('已解析');
  expect(respRes.toolCalls).toEqual([
    { id: 'call_resp_1', name: 'host__documents__get', arguments: { id: 'doc-9' } },
  ]);

  // 2. Real HTTP redirect (302) rejected + real mid-stream AbortController abort
  let slowRes: http.ServerResponse | null = null;
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect/chat/completions') {
      res.writeHead(302, { Location: 'http://127.0.0.1/evil' }).end();
      return;
    }
    if (req.url === '/slow/chat/completions') {
      slowRes = res;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"前半"}}]}\n\n');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => {
    try {
      slowRes?.end();
    } catch {}
    server.close();
  });
  const port = (server.address() as { port: number }).port;

  await expect(
    streamProviderChat({
      protocol: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}/redirect`,
      apiKey: 'sk-do-not-follow',
      model: 'mock',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(/网络|请求|连接/);

  const ac = new AbortController();
  const seenChunks: string[] = [];
  const abortPromise = streamProviderChat({
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${port}/slow`,
    apiKey: 'sk-abort-secret',
    model: 'mock',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    signal: ac.signal,
    onDelta: (d) => {
      seenChunks.push(d);
      ac.abort();
    },
  });
  await expect(abortPromise).rejects.toThrow(/取消|中止/);
  expect(seenChunks).toEqual(['前半']);

  // 3. Vault disableMaster() re-encrypts model_provider_secrets & agent_secrets transparently
  const { store } = tempStore();
  const keys = new Map<string, string>();
  const vault = new Vault(store, () => {}, {
    available: () => true,
    encrypt(plain) {
      const buf = Buffer.from(`sys:${plain}`, 'utf8');
      keys.set(buf.toString('hex'), plain);
      return buf;
    },
    decrypt(buf) {
      const val = keys.get(buf.toString('hex'));
      if (!val) throw new Error('missing key');
      return val;
    },
  });
  await vault.initialize('master-pass-x');
  const providers = new ModelProviderStore(store, vault, fetch);
  const p = providers.save({
    name: '远端 Ollama',
    protocol: 'ollama',
    baseUrl: 'https://ollama.remote.invalid',
    models: ['llama3'],
    defaultModel: 'llama3',
    apiKey: 'sk-remote-ollama',
  });
  // Remote https:// Ollama must NOT bypass cloud consent!
  expect(p.cloudConsentAt).toBeNull();
  const sealedAgent = vault.sealAgentSecret('embedding-custom', 'sk-embed-disable-master');
  store.db
    .prepare(
      'INSERT INTO agent_secrets(scope, value, updatedAt) VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET value=excluded.value, updatedAt=excluded.updatedAt',
    )
    .run('embedding-custom', sealedAgent, Date.now());
  await vault.disableMaster('master-pass-x');
  expect(vault.modelProviderKey(p.id)).toBe('sk-remote-ollama');
  expect(vault.agentSecret('embedding-custom')).toBe('sk-embed-disable-master');
  expect(() => validateVault(store.db)).not.toThrow();
});

test('Embedding 支持火山方舟多模态端点自动回退、显式 /embeddings/multimodal、单条降级与脱敏 HTTP 400 诊断', async () => {
  // 1. Volcengine Ark doubao-embedding-vision: /embeddings returns 400 -> auto-fallback to /embeddings/multimodal
  const seenUrls: string[] = [];
  const seenPayloads: any[] = [];
  let detectedMode: EmbedCompatibilityMode | undefined;
  const multimodalVecs = await embedProviderTexts(
    {
      protocol: 'openai-compatible',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
      apiKey: 'ark-secret-1234',
      model: 'doubao-embedding-vision',
      texts: ['文本一', '文本二', '文本三'],
      signal: new AbortController().signal,
      onModeDetected: (m) => {
        detectedMode = m;
      },
    },
    async (url, init) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body ?? '{}'));
      seenUrls.push(u);
      seenPayloads.push(body);
      if (u.endsWith('/embeddings')) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'InvalidParameter',
              message: 'the requested model doubao-embedding-vision does not support this api.',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (u.endsWith('/embeddings/multimodal')) {
        expect(Array.isArray(body.input)).toBe(true);
        expect(body.input[0]).toMatchObject({ type: 'text' });
        const idx = body.input[0].text === '文本一' ? 1 : body.input[0].text === '文本二' ? 2 : 3;
        return new Response(
          JSON.stringify({
            data: { object: 'embedding', embedding: [idx, idx * 10] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    },
  );
  expect(detectedMode).toBe('multimodal-path');
  expect(seenUrls[0]).toBe('https://ark.cn-beijing.volces.com/api/coding/v3/embeddings');
  expect(seenUrls.slice(1)).toEqual([
    'https://ark.cn-beijing.volces.com/api/coding/v3/embeddings/multimodal',
    'https://ark.cn-beijing.volces.com/api/coding/v3/embeddings/multimodal',
    'https://ark.cn-beijing.volces.com/api/coding/v3/embeddings/multimodal',
  ]);
  expect(multimodalVecs.map((v) => Array.from(v))).toEqual([
    [1, 10],
    [2, 20],
    [3, 30],
  ]);

  // 2. Subsequent call with modeHint skips failed /embeddings probe directly
  const hintedUrls: string[] = [];
  await embedProviderTexts(
    {
      protocol: 'openai-compatible',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
      apiKey: 'ark-secret-1234',
      model: 'doubao-embedding-vision',
      texts: ['后续批次'],
      signal: new AbortController().signal,
      modeHint: detectedMode,
    },
    async (url) => {
      hintedUrls.push(String(url));
      return new Response(JSON.stringify({ data: { embedding: [0.5, 0.5] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  );
  expect(hintedUrls).toEqual([
    'https://ark.cn-beijing.volces.com/api/coding/v3/embeddings/multimodal',
  ]);

  // 3. Explicit /embeddings/multimodal URL is NOT mangled into /embeddings/multimodal/embeddings
  const explicitUrls: string[] = [];
  const explicitRes = await embedProviderTexts(
    {
      protocol: 'openai-compatible',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal',
      apiKey: 'ark-secret-1234',
      model: 'doubao-embedding-vision-251215',
      texts: ['显式多模态地址'],
      signal: new AbortController().signal,
    },
    async (url) => {
      explicitUrls.push(String(url));
      return new Response(JSON.stringify({ data: { embedding: [0.25, 0.75] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  );
  expect(explicitUrls).toEqual(['https://ark.cn-beijing.volces.com/api/v3/embeddings/multimodal']);
  expect(Array.from(explicitRes[0])).toEqual([0.25, 0.75]);

  // 4. Batch-size 400 falls back to single-string input on /embeddings preserving order
  let singleMode: EmbedCompatibilityMode | undefined;
  const singleVecs = await embedProviderTexts(
    {
      protocol: 'openai-compatible',
      baseUrl: 'https://embed.example.invalid/v1',
      apiKey: 'sk-batch-limit',
      model: 'custom-text-embed',
      texts: ['A', 'B'],
      signal: new AbortController().signal,
      onModeDetected: (m) => {
        singleMode = m;
      },
    },
    async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (Array.isArray(body.input)) {
        return new Response(
          JSON.stringify({ error: { code: 'InvalidParameter', message: 'batch not allowed' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const val = body.input === 'A' ? 1 : 2;
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [val, 0] }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  );
  expect(singleMode).toBe('single-string');
  expect(singleVecs.map((v) => Array.from(v))).toEqual([
    [1, 0],
    [2, 0],
  ]);

  // 5. All fallbacks failing surfaces sanitized HTTP 400 diagnostic while scrubbing API key
  try {
    await embedProviderTexts(
      {
        protocol: 'openai-compatible',
        baseUrl: 'https://embed.example.invalid/v1',
        apiKey: 'sk-super-secret-embed-key',
        model: 'bad-model',
        texts: ['测试'],
        signal: new AbortController().signal,
      },
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'ModelNotFound',
              message: 'model bad-model rejected for sk-super-secret-embed-key',
            },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        ),
    );
    throw new Error('should have thrown');
  } catch (err) {
    const msg = String(err);
    expect(msg).toContain('HTTP 400');
    expect(msg).toContain('ModelNotFound');
    expect(msg).not.toContain('sk-super-secret-embed-key');
  }
});
