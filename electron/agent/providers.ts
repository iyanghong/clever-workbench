import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  isLoopbackEndpoint,
  isRemoteEndpointUrl,
  type ModelProvider,
  type ModelProviderDraft,
  type ModelProviderProtocol,
  type ModelProviderTestResult,
} from '../../src/agent-types';
import type { ActionSchema } from '../../src/marketplace-types';
import type { Store } from '../store';
import type { Vault } from '../vault';

const MAX_STREAM_BYTES = 16 * 1024 * 1024;
const MAX_EMBED_BYTES = 16 * 1024 * 1024;
const ANTHROPIC_VERSION = '2023-06-01';

export type ChatToolDef = {
  name: string;
  description: string;
  inputSchema: ActionSchema;
};

export type ChatToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

export type ProviderChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; images?: { mime: string; data: string }[] }
  | { role: 'assistant'; content: string; toolCalls?: ChatToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError?: boolean };

export type StreamChatRequest = {
  protocol: ModelProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  model: string;
  messages: ProviderChatMessage[];
  tools: ChatToolDef[];
  maxTokens?: number;
  temperature?: number;
  signal: AbortSignal;
  capabilities?: import('../../src/agent-v2').ModelCapabilities;
  onThinking?: (delta: string) => void;
  onDelta?: (delta: string) => void;
};

export type StreamChatResult = {
  usage?: { input: number; output: number; cached: number };
  content: string;
  toolCalls: ChatToolCall[];
  finishReason: string;
};

export type EmbedCompatibilityMode =
  'standard' | 'single-string' | 'multimodal-path' | 'multimodal-body';

export type EmbedRetryPolicy = {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  singleConcurrency?: number;
  minSingleIntervalMs?: number;
  perAttemptTimeoutMs?: number;
};

export type EmbedRateGate = {
  nextAllowedAt: number;
  cooldownUntil: number;
  extraIntervalMs: number;
};

export type EmbedRequest = {
  protocol: 'openai-compatible' | 'ollama';
  baseUrl: string;
  apiKey?: string;
  model: string;
  texts: string[];
  signal: AbortSignal;
  modeHint?: EmbedCompatibilityMode;
  onModeDetected?: (mode: EmbedCompatibilityMode) => void;
  retryPolicy?: EmbedRetryPolicy;
  rateGate?: EmbedRateGate;
};

export function isLoopbackUrl(raw: string): boolean {
  return isLoopbackEndpoint(raw);
}

export function validateProviderUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048 || /[\r\n\0]/.test(raw))
    throw new Error('请输入有效的服务接口地址。');
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error('服务接口地址格式无效。');
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new Error('接口地址应使用 HTTPS，本机回环服务可使用 HTTP；请勿在地址中填写密钥或参数。');
  return url.href.replace(/\/+$/, '');
}

function validateModels(models: unknown, defaultModel: unknown) {
  if (!Array.isArray(models) || !models.length || models.length > 100)
    throw new Error('请至少填写一个可用模型名称（最多 100 个）。');
  const clean: string[] = [];
  for (const item of models) {
    if (typeof item !== 'string' || !item.trim() || item.length > 200 || /[\r\n\0]/.test(item))
      throw new Error('模型名称无效。');
    const trimmed = item.trim();
    if (!clean.includes(trimmed)) clean.push(trimmed);
  }
  const def = typeof defaultModel === 'string' ? defaultModel.trim() : '';
  if (!def || !clean.includes(def)) throw new Error('默认模型必须包含在可用模型列表中。');
  return { models: clean, defaultModel: def };
}

function validateProtocol(value: unknown): ModelProviderProtocol {
  if (value === 'openai-compatible' || value === 'anthropic' || value === 'ollama') return value;
  throw new Error('不支持的模型协议类型。');
}

function parseJsonObject(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function safeNetworkError(status?: number, aborted?: boolean, detail?: string): Error {
  if (aborted) return new Error('模型请求已中止或超时。');
  if (status === 429) {
    const suffix = detail ? `（${detail}）` : '';
    return new Error(
      `触发模型服务请求频率限制（HTTP 429）${suffix}，请稍候重试或点击补算剩余向量。`,
    );
  }
  if (status !== undefined) {
    const suffix = detail ? `（${detail}）` : '';
    return new Error(`模型服务返回 HTTP ${status}${suffix}，请检查接口地址、模型名称与 API Key。`);
  }
  return new Error('无法连接模型服务，请检查接口地址、网络状态或是否发生非法重定向。');
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(60_000, Math.max(250, Math.round(seconds * 1000)));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    if (delta > 0) return Math.min(60_000, Math.max(250, delta));
  }
  return undefined;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal.aborted) return Promise.reject(safeNetworkError(undefined, true));
    return Promise.resolve();
  }
  if (signal.aborted) return Promise.reject(safeNetworkError(undefined, true));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(safeNetworkError(undefined, true));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function sanitizeErrorDetail(raw: string, apiKey?: string): string {
  let clean = raw
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (apiKey && apiKey.length >= 4) {
    clean = clean.split(apiKey).join('[REDACTED]');
  }
  clean = clean
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(api[_-]?key|token|secret)\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
  return clean.slice(0, 180);
}

async function readSafeHttpError(
  response: Response,
  apiKey?: string,
): Promise<{ error: Error; status: number; detail: string; retryAfterMs?: number }> {
  const status = response.status;
  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
  const contentType = response.headers.get('content-type') ?? '';
  // Never read or echo raw bodies for auth failures or non-JSON responses.
  if (status === 401 || status === 403 || !contentType.includes('application/json')) {
    await response.body?.cancel();
    return { error: safeNetworkError(status), status, detail: '', retryAfterMs };
  }
  let raw = '';
  try {
    if (response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let total = 0;
      try {
        while (total < 8192) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          raw += decoder.decode(value, { stream: true });
        }
        raw += decoder.decode();
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
  } catch {
    return { error: safeNetworkError(status), status, detail: '', retryAfterMs };
  }
  let detail = '';
  try {
    const parsed = JSON.parse(raw);
    const errObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
    const code = typeof errObj?.code === 'string' ? errObj.code.trim() : '';
    const msg = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
    const combined = code && msg ? `${code}: ${msg}` : msg || code;
    if (combined) detail = sanitizeErrorDetail(combined, apiKey);
  } catch {
    detail = '';
  }
  return { error: safeNetworkError(status, false, detail), status, detail, retryAfterMs };
}

async function readStreamLines(
  response: Response,
  maxBytes: number,
  onLine: (line: string) => void,
) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error('模型响应超过安全体积限制。');
      }
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const idx = buffer.indexOf('\n');
        if (idx < 0) break;
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        onLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) onLine(buffer.replace(/\r$/, ''));
  } finally {
    reader.releaseLock();
  }
}

function toOpenAIMessages(messages: ProviderChatMessage[]) {
  return messages.map((msg) => {
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      return {
        role: 'assistant',
        content: msg.content || null,
        tool_calls: msg.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      };
    }
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: msg.toolCallId,
        content: msg.content,
      };
    }
    if (msg.role === 'user' && msg.images?.length)
      return {
        role: 'user',
        content: [
          { type: 'text', text: msg.content },
          ...msg.images.map((i) => ({
            type: 'image_url',
            image_url: { url: 'data:' + i.mime + ';base64,' + i.data },
          })),
        ],
      };
    return { role: msg.role, content: msg.content };
  });
}

function toAnthropicBlocks(content: unknown): unknown[] {
  if (Array.isArray(content)) return content;
  return [{ type: 'text', text: String(content ?? '') }];
}

function toAnthropicPayload(req: StreamChatRequest) {
  const systemParts: string[] = [];
  const rawMessages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
  for (const msg of req.messages) {
    if (msg.role === 'system') {
      systemParts.push(msg.content);
      continue;
    }
    if (msg.role === 'user') {
      rawMessages.push({
        role: 'user',
        content: msg.images?.length
          ? [
              ...msg.images.map((i) => ({
                type: 'image',
                source: { type: 'base64', media_type: i.mime, data: i.data },
              })),
              { type: 'text', text: msg.content },
            ]
          : msg.content,
      });
      continue;
    }
    if (msg.role === 'assistant') {
      const blocks: unknown[] = [];
      if (msg.content) blocks.push({ type: 'text', text: msg.content });
      for (const tc of msg.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments });
      }
      if (blocks.length) rawMessages.push({ role: 'assistant', content: blocks });
      continue;
    }
    if (msg.role === 'tool') {
      const block = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId,
        content: msg.content,
        ...(msg.isError ? { is_error: true } : {}),
      };
      rawMessages.push({ role: 'user', content: [block] });
    }
  }
  // Defensively merge consecutive same-role messages and guarantee conversation starts with 'user'.
  const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [];
  for (const msg of rawMessages) {
    const prev = messages[messages.length - 1];
    if (!prev) {
      if (msg.role === 'assistant') {
        messages.push({ role: 'user', content: '继续处理上下文。' });
      }
      messages.push(msg);
    } else if (prev.role === msg.role) {
      prev.content = [...toAnthropicBlocks(prev.content), ...toAnthropicBlocks(msg.content)];
    } else {
      messages.push(msg);
    }
  }
  return {
    model: req.model,
    max_tokens: req.maxTokens ?? 4096,
    ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
    stream: true,
    ...(systemParts.length
      ? {
          system: req.capabilities?.cache
            ? [
                {
                  type: 'text',
                  text: systemParts.join('\n\n'),
                  cache_control: { type: 'ephemeral' },
                },
              ]
            : systemParts.join('\n\n'),
        }
      : {}),
    messages,
    ...(req.tools.length
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
          })),
        }
      : {}),
  };
}

import { capabilitiesFor } from '../../src/agent-v2';
export async function streamProviderChat(
  req: StreamChatRequest,
  send: typeof fetch = fetch,
): Promise<StreamChatResult> {
  const flags = req.capabilities ?? capabilitiesFor(req.model);
  const usage = { input: 0, output: 0, cached: 0 };
  function count(u: any) {
    if (!u) return;
    const n = (v: unknown) => (Number.isSafeInteger(v) && Number(v) > 0 ? Number(v) : 0);
    usage.cached =
      n(
        u.prompt_tokens_details?.cached_tokens ??
          u.input_tokens_details?.cached_tokens ??
          u.cache_read_input_tokens,
      ) || usage.cached;
    usage.input =
      n(u.prompt_tokens ?? u.input_tokens ?? u.prompt_eval_count) +
        (req.protocol === 'anthropic' && u.input_tokens !== undefined
          ? usage.cached + n(u.cache_creation_input_tokens)
          : 0) || usage.input;
    usage.output = n(u.completion_tokens ?? u.output_tokens ?? u.eval_count) || usage.output;
  }
  const chatFetch: typeof fetch = async (url, init) => {
    for (let attempt = 0; ; attempt++) {
      init?.signal?.throwIfAborted();
      const response = await send(url, init);
      if (attempt >= 2 || (response.status !== 429 && response.status < 500)) return response;
      await response.body?.cancel().catch(() => {});
      await sleepWithAbort(
        parseRetryAfterMs(response.headers.get('retry-after')) ?? 500 * 2 ** attempt,
        init?.signal ?? req.signal,
      );
    }
  };
  const result = await streamChat(
    { ...req, capabilities: flags },
    chatFetch,
    count,
    (s: unknown) => {
      if (flags.thinking && typeof s === 'string' && s) req.onThinking?.(s);
    },
  );
  return usage.input || usage.output ? { ...result, usage } : result;
}

async function streamChat(
  req: StreamChatRequest,
  send: typeof fetch,
  count: (usage: unknown) => void,
  think: (s: unknown) => void,
): Promise<StreamChatResult> {
  const baseUrl = validateProviderUrl(req.baseUrl);
  const timeout = AbortSignal.timeout(180_000);
  const signal = AbortSignal.any([req.signal, timeout]);

  if (req.protocol === 'openai-compatible') {
    const isResponsesApi = baseUrl.endsWith('/responses');
    const endpoint = isResponsesApi
      ? baseUrl
      : baseUrl.endsWith('/chat/completions')
        ? baseUrl
        : `${baseUrl}/chat/completions`;
    const effort = req.capabilities?.effort !== 'auto' ? req.capabilities?.effort : undefined;
    const cache = req.capabilities?.cache ? { prompt_cache_key: 'cwb-agent-v2' } : {};
    const bodyPayload = isResponsesApi
      ? (() => {
          const instructions = req.messages
            .filter((m) => m.role === 'system')
            .map((m) => m.content)
            .join('\n\n');
          const input: unknown[] = [];
          for (const m of req.messages) {
            if (m.role === 'system') continue;
            if (m.role === 'user') {
              input.push({
                role: 'user',
                content: m.images?.length
                  ? [
                      { type: 'input_text', text: m.content },
                      ...m.images.map((i) => ({
                        type: 'input_image',
                        image_url: 'data:' + i.mime + ';base64,' + i.data,
                      })),
                    ]
                  : m.content,
              });
            } else if (m.role === 'assistant') {
              if (m.content) input.push({ role: 'assistant', content: m.content });
              for (const tc of m.toolCalls ?? []) {
                input.push({
                  type: 'function_call',
                  call_id: tc.id,
                  name: tc.name,
                  arguments: JSON.stringify(tc.arguments ?? {}),
                });
              }
            } else if (m.role === 'tool') {
              input.push({
                type: 'function_call_output',
                call_id: m.toolCallId,
                output: m.content,
              });
            }
          }
          return {
            model: req.model,
            stream: true,
            ...cache,
            ...(effort ? { reasoning: { effort } } : {}),
            ...(instructions ? { instructions } : {}),
            input,
            ...(req.maxTokens ? { max_output_tokens: req.maxTokens } : {}),
            ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
            ...(req.tools.length
              ? {
                  tools: req.tools.map((t) => ({
                    type: 'function',
                    name: t.name,
                    description: t.description,
                    parameters: t.inputSchema,
                  })),
                }
              : {}),
          };
        })()
      : {
          model: req.model,
          stream: true,
          ...cache,
          ...(effort ? { reasoning_effort: effort } : {}),
          stream_options: { include_usage: true },
          messages: toOpenAIMessages(req.messages),
          ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
          ...(typeof req.temperature === 'number' ? { temperature: req.temperature } : {}),
          ...(req.tools.length
            ? {
                tools: req.tools.map((t) => ({
                  type: 'function',
                  function: {
                    name: t.name,
                    description: t.description,
                    parameters: t.inputSchema,
                  },
                })),
              }
            : {}),
        };
    let response: Response;
    try {
      response = await send(endpoint, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          ...(req.apiKey ? { Authorization: `Bearer ${req.apiKey}` } : {}),
        },
        body: JSON.stringify(bodyPayload),
      });
    } catch {
      throw safeNetworkError(undefined, signal.aborted);
    }
    if (!response.ok) {
      const err = await readSafeHttpError(response, req.apiKey);
      throw err.error;
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (isResponsesApi) {
      if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
        let data: any;
        try {
          const text = await response.text();
          if (Buffer.byteLength(text) > MAX_STREAM_BYTES)
            throw new Error('模型响应超过安全体积限制。');
          data = JSON.parse(text);
        } catch (cause) {
          if (cause instanceof Error && cause.message.includes('安全体积')) throw cause;
          throw safeNetworkError(undefined, signal.aborted);
        }
        count(data?.usage);
        let textContent = typeof data?.output_text === 'string' ? data.output_text : '';
        const toolCalls: ChatToolCall[] = [];
        for (const item of Array.isArray(data?.output) ? data.output : []) {
          if (item?.type === 'message' && !textContent && Array.isArray(item.content)) {
            for (const c of item.content) {
              if (c?.type === 'output_text' && typeof c.text === 'string') textContent += c.text;
            }
          } else if (item?.type === 'function_call' && typeof item.name === 'string') {
            toolCalls.push({
              id: String(item.call_id ?? item.id ?? `call_${toolCalls.length}`),
              name: item.name,
              arguments: parseJsonObject(String(item.arguments ?? '{}')),
            });
          }
        }
        if (textContent) req.onDelta?.(textContent);
        return {
          content: textContent,
          toolCalls,
          finishReason: String(data?.status ?? 'completed'),
        };
      }
      let content = '';
      let finishReason = 'stop';
      const builders = new Map<string, { id: string; name: string; args: string }>();
      try {
        await readStreamLines(response, MAX_STREAM_BYTES, (line) => {
          if (!line.startsWith('data:')) return;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') return;
          let parsed: any;
          try {
            parsed = JSON.parse(payload);
          } catch {
            return;
          }
          count(parsed.response?.usage);
          if (parsed.type === 'response.reasoning_summary_text.delta') think(parsed.delta);
          if (parsed.type === 'response.output_text.delta' && typeof parsed.delta === 'string') {
            content += parsed.delta;
            req.onDelta?.(parsed.delta);
          } else if (
            parsed.type === 'response.output_item.added' &&
            parsed.item?.type === 'function_call'
          ) {
            const key = String(parsed.item.id ?? parsed.item.call_id ?? builders.size);
            builders.set(key, {
              id: String(parsed.item.call_id ?? parsed.item.id ?? `call_${builders.size}`),
              name: String(parsed.item.name ?? ''),
              args: typeof parsed.item.arguments === 'string' ? parsed.item.arguments : '',
            });
          } else if (
            parsed.type === 'response.function_call_arguments.delta' &&
            typeof parsed.delta === 'string'
          ) {
            const key = String(parsed.item_id ?? '');
            const cur = builders.get(key);
            if (cur) cur.args += parsed.delta;
          } else if (parsed.type === 'response.completed' && parsed.response?.status) {
            finishReason = String(parsed.response.status);
          }
        });
      } catch (cause) {
        if (cause instanceof Error && cause.message.includes('安全体积')) throw cause;
        throw safeNetworkError(undefined, signal.aborted);
      }
      const toolCalls = [...builders.values()]
        .map((b) => ({ id: b.id, name: b.name, arguments: parseJsonObject(b.args) }))
        .filter((tc) => tc.name);
      return { content, toolCalls, finishReason };
    }
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      let data: any;
      try {
        const text = await response.text();
        if (Buffer.byteLength(text) > MAX_STREAM_BYTES)
          throw new Error('模型响应超过安全体积限制。');
        data = JSON.parse(text);
      } catch (cause) {
        if (cause instanceof Error && cause.message.includes('安全体积')) throw cause;
        throw safeNetworkError(undefined, signal.aborted);
      }
      count(data?.usage);
      const choice = data?.choices?.[0];
      think(choice?.message?.reasoning_content ?? choice?.message?.reasoning);
      const textContent =
        typeof choice?.message?.content === 'string' ? choice.message.content : '';
      if (textContent) req.onDelta?.(textContent);
      const toolCalls: ChatToolCall[] = Array.isArray(choice?.message?.tool_calls)
        ? choice.message.tool_calls.map((tc: any, idx: number) => ({
            id: typeof tc?.id === 'string' && tc.id ? tc.id : `call_${idx}`,
            name: String(tc?.function?.name ?? ''),
            arguments: parseJsonObject(String(tc?.function?.arguments ?? '{}')),
          }))
        : [];
      return {
        content: textContent,
        toolCalls: toolCalls.filter((c) => c.name),
        finishReason: String(choice?.finish_reason ?? 'stop'),
      };
    }

    let content = '';
    let finishReason = 'stop';
    const builders = new Map<number, { id: string; name: string; args: string }>();
    try {
      await readStreamLines(response, MAX_STREAM_BYTES, (line) => {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return;
        let parsed: any;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }
        count(parsed?.usage);
        const choice = parsed?.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) finishReason = String(choice.finish_reason);
        const delta = choice.delta;
        think(delta?.reasoning_content ?? delta?.reasoning);
        if (typeof delta?.content === 'string' && delta.content) {
          content += delta.content;
          req.onDelta?.(delta.content);
        }
        if (Array.isArray(delta?.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const index = Number.isInteger(tc?.index) ? Number(tc.index) : builders.size;
            const cur = builders.get(index) ?? {
              id: `call_${index}`,
              name: '',
              args: '',
            };
            if (typeof tc?.id === 'string' && tc.id) cur.id = tc.id;
            if (typeof tc?.function?.name === 'string' && tc.function.name)
              cur.name += tc.function.name;
            if (typeof tc?.function?.arguments === 'string') cur.args += tc.function.arguments;
            builders.set(index, cur);
          }
        }
      });
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes('安全体积')) throw cause;
      throw safeNetworkError(undefined, signal.aborted);
    }
    const toolCalls = [...builders.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, b]) => ({ id: b.id, name: b.name, arguments: parseJsonObject(b.args) }))
      .filter((tc) => tc.name);
    return { content, toolCalls, finishReason };
  }

  if (req.protocol === 'anthropic') {
    const endpoint = baseUrl.endsWith('/v1/messages')
      ? baseUrl
      : baseUrl.endsWith('/v1')
        ? `${baseUrl}/messages`
        : `${baseUrl}/v1/messages`;
    let response: Response;
    try {
      response = await send(endpoint, {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          'anthropic-version': ANTHROPIC_VERSION,
          ...(req.apiKey ? { 'x-api-key': req.apiKey } : {}),
        },
        body: JSON.stringify(toAnthropicPayload(req)),
      });
    } catch {
      throw safeNetworkError(undefined, signal.aborted);
    }
    if (!response.ok) {
      const err = await readSafeHttpError(response, req.apiKey);
      throw err.error;
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      let data: any;
      try {
        const text = await response.text();
        if (Buffer.byteLength(text) > MAX_STREAM_BYTES)
          throw new Error('模型响应超过安全体积限制。');
        data = JSON.parse(text);
      } catch (cause) {
        if (cause instanceof Error && cause.message.includes('安全体积')) throw cause;
        throw safeNetworkError(undefined, signal.aborted);
      }
      if (data?.type === 'error') throw new Error('Anthropic 服务返回错误响应，请检查模型与配额。');
      let textContent = '';
      const toolCalls: ChatToolCall[] = [];
      count(data?.usage);
      for (const block of Array.isArray(data?.content) ? data.content : []) {
        think(block?.thinking);
        if (block?.type === 'text' && typeof block.text === 'string') {
          textContent += block.text;
          req.onDelta?.(block.text);
        } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
          toolCalls.push({
            id: String(block.id ?? `toolu_${toolCalls.length}`),
            name: block.name,
            arguments:
              block.input && typeof block.input === 'object' && !Array.isArray(block.input)
                ? (block.input as Record<string, unknown>)
                : {},
          });
        }
      }
      return {
        content: textContent,
        toolCalls,
        finishReason: String(data?.stop_reason ?? 'end_turn'),
      };
    }
    let content = '';
    let finishReason = 'end_turn';
    let streamError = false;
    const blocks = new Map<
      number,
      { type: 'tool_use'; id: string; name: string; inputJson: string; initialInput?: unknown }
    >();
    try {
      await readStreamLines(response, MAX_STREAM_BYTES, (line) => {
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (!payload) return;
        let parsed: any;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return;
        }
        if (parsed.type === 'error') {
          streamError = true;
          return;
        }
        count(parsed.message?.usage ?? parsed.usage);
        think(parsed.content_block?.thinking ?? parsed.delta?.thinking);
        if (parsed.type === 'content_block_start') {
          const block = parsed.content_block;
          const idx = Number(parsed.index ?? 0);
          if (block?.type === 'tool_use') {
            blocks.set(idx, {
              type: 'tool_use',
              id: String(block.id ?? `toolu_${idx}`),
              name: String(block.name ?? ''),
              inputJson: '',
              initialInput: block.input,
            });
          } else if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
            content += block.text;
            req.onDelta?.(block.text);
          }
        } else if (parsed.type === 'content_block_delta') {
          const idx = Number(parsed.index ?? 0);
          const delta = parsed.delta;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            content += delta.text;
            req.onDelta?.(delta.text);
          } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const b = blocks.get(idx);
            if (b) b.inputJson += delta.partial_json;
          }
        } else if (parsed.type === 'message_delta' && parsed.delta?.stop_reason) {
          finishReason = String(parsed.delta.stop_reason);
        }
      });
    } catch (cause) {
      if (cause instanceof Error && cause.message.includes('安全体积')) throw cause;
      throw safeNetworkError(undefined, signal.aborted);
    }
    if (streamError) throw new Error('Anthropic 流式响应中途报错，请检查模型配置或稍后重试。');
    const toolCalls: ChatToolCall[] = [...blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, b]) => ({
        id: b.id,
        name: b.name,
        arguments: b.inputJson.trim()
          ? parseJsonObject(b.inputJson)
          : b.initialInput && typeof b.initialInput === 'object' && !Array.isArray(b.initialInput)
            ? (b.initialInput as Record<string, unknown>)
            : {},
      }))
      .filter((tc) => tc.name);
    return { content, toolCalls, finishReason };
  }

  // Ollama /api/chat NDJSON stream
  const endpoint = baseUrl.endsWith('/api/chat') ? baseUrl : `${baseUrl}/api/chat`;
  let response: Response;
  try {
    response = await send(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: req.model,
        stream: true,
        messages: req.messages.map((m) =>
          m.role === 'tool'
            ? { role: 'tool', content: m.content }
            : m.role === 'assistant' && m.toolCalls?.length
              ? {
                  role: 'assistant',
                  content: m.content,
                  tool_calls: m.toolCalls.map((c) => ({
                    function: { name: c.name, arguments: c.arguments },
                  })),
                }
              : {
                  role: m.role,
                  content: m.content,
                  ...(m.role === 'user' && m.images?.length
                    ? { images: m.images.map((i) => i.data) }
                    : {}),
                },
        ),
        ...(req.tools.length
          ? {
              tools: req.tools.map((t) => ({
                type: 'function',
                function: {
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                },
              })),
            }
          : {}),
      }),
    });
  } catch {
    throw safeNetworkError(undefined, signal.aborted);
  }
  if (!response.ok) {
    const err = await readSafeHttpError(response, req.apiKey);
    throw err.error;
  }
  let content = '';
  let finishReason = 'stop';
  const toolCalls: ChatToolCall[] = [];
  try {
    await readStreamLines(response, MAX_STREAM_BYTES, (line) => {
      if (!line.trim()) return;
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      count(parsed);
      think(parsed?.message?.thinking);
      if (typeof parsed?.message?.content === 'string' && parsed.message.content) {
        content += parsed.message.content;
        req.onDelta?.(parsed.message.content);
      }
      if (Array.isArray(parsed?.message?.tool_calls)) {
        for (const tc of parsed.message.tool_calls) {
          const name = String(tc?.function?.name ?? '');
          if (!name) continue;
          const args =
            typeof tc?.function?.arguments === 'string'
              ? parseJsonObject(tc.function.arguments)
              : tc?.function?.arguments && typeof tc.function.arguments === 'object'
                ? (tc.function.arguments as Record<string, unknown>)
                : {};
          toolCalls.push({ id: `ollama_${toolCalls.length}`, name, arguments: args });
        }
      }
      if (parsed?.done_reason) finishReason = String(parsed.done_reason);
    });
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes('安全体积')) throw cause;
    throw safeNetworkError(undefined, signal.aborted);
  }
  return { content, toolCalls, finishReason };
}

function extractEmbeddingVectors(
  parsed: any,
  protocol: 'openai-compatible' | 'ollama',
  expectedCount: number,
): Float32Array[] {
  let rawVectors: unknown[] = [];
  if (protocol === 'ollama') {
    if (Array.isArray(parsed?.embeddings)) rawVectors = parsed.embeddings;
  } else if (Array.isArray(parsed?.data)) {
    rawVectors = [...parsed.data]
      .sort((a: any, b: any) => Number(a?.index ?? 0) - Number(b?.index ?? 0))
      .map((item: any) => item?.embedding);
  } else if (Array.isArray(parsed?.data?.embedding)) {
    rawVectors = [parsed.data.embedding];
  } else if (Array.isArray(parsed?.embedding)) {
    rawVectors = [parsed.embedding];
  }
  if (
    rawVectors.length !== expectedCount ||
    rawVectors.some(
      (v) =>
        !Array.isArray(v) ||
        !v.length ||
        v.length > 8192 ||
        v.some((n) => typeof n !== 'number' || !Number.isFinite(n)),
    )
  ) {
    throw new Error('向量服务返回的向量数量或维度无效。');
  }
  return rawVectors.map((vec) => Float32Array.from(vec as number[]));
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  signal: AbortSignal,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failure: unknown = null;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (failure === null) {
      if (signal.aborted) {
        failure = safeNetworkError(undefined, true);
        return;
      }
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        failure = err;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (failure !== null) throw failure;
  return results;
}

export async function embedProviderTexts(
  req: EmbedRequest,
  send: typeof fetch = fetch,
): Promise<Float32Array[]> {
  if (!req.texts.length) return [];
  const baseUrl = validateProviderUrl(req.baseUrl);
  const remote = !isLoopbackEndpoint(baseUrl);
  const policy = req.retryPolicy ?? {};
  const maxRetries = Math.max(0, policy.maxRetries ?? (remote ? 5 : 3));
  const baseDelayMs = Math.max(1, policy.baseDelayMs ?? (remote ? 1500 : 200));
  const maxDelayMs = Math.max(baseDelayMs, policy.maxDelayMs ?? (remote ? 30_000 : 2000));
  const singleConcurrency = Math.max(1, policy.singleConcurrency ?? (remote ? 2 : 4));
  const baseSingleIntervalMs = Math.max(0, policy.minSingleIntervalMs ?? (remote ? 350 : 0));
  const perAttemptTimeoutMs = Math.max(1000, policy.perAttemptTimeoutMs ?? 60_000);
  const gate: EmbedRateGate = req.rateGate ?? {
    nextAllowedAt: 0,
    cooldownUntil: 0,
    extraIntervalMs: 0,
  };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(req.protocol !== 'ollama' && req.apiKey ? { Authorization: `Bearer ${req.apiKey}` } : {}),
  };

  const acquireSlot = async (paced: boolean) => {
    for (;;) {
      const now = Date.now();
      if (gate.cooldownUntil > now) {
        await sleepWithAbort(gate.cooldownUntil - now, req.signal);
        continue;
      }
      if (!paced) return;
      const interval = baseSingleIntervalMs + gate.extraIntervalMs;
      if (interval <= 0) return;
      const slot = Math.max(now, gate.nextAllowedAt);
      gate.nextAllowedAt = slot + interval;
      if (slot > now) {
        await sleepWithAbort(slot - now, req.signal);
        // Re-check cooldown in case a concurrent worker triggered 429 while we waited.
        if (gate.cooldownUntil > Date.now()) continue;
      }
      return;
    }
  };

  const postEmbed = async (url: string, body: unknown, expectedCount: number, paced = false) => {
    for (let attempt = 0; ; attempt++) {
      await acquireSlot(paced);
      const attemptSignal = AbortSignal.any([req.signal, AbortSignal.timeout(perAttemptTimeoutMs)]);
      let response: Response;
      try {
        response = await send(url, {
          method: 'POST',
          redirect: 'error',
          credentials: 'omit',
          signal: attemptSignal,
          headers,
          body: JSON.stringify(body),
        });
      } catch {
        throw safeNetworkError(undefined, req.signal.aborted || attemptSignal.aborted);
      }
      if (!response.ok) {
        const httpErr = await readSafeHttpError(response, req.apiKey);
        if (httpErr.status === 429 && attempt < maxRetries) {
          const jitter = 0.85 + Math.random() * 0.3;
          const backoffMs = Math.min(maxDelayMs, Math.round(baseDelayMs * 2 ** attempt * jitter));
          const delayMs = httpErr.retryAfterMs ?? backoffMs;
          gate.cooldownUntil = Math.max(gate.cooldownUntil, Date.now() + delayMs);
          if (remote) {
            gate.extraIntervalMs = Math.min(1200, gate.extraIntervalMs + 300);
          }
          await sleepWithAbort(delayMs, req.signal);
          continue;
        }
        return { ok: false as const, ...httpErr };
      }
      const text = await response.text();
      if (Buffer.byteLength(text) > MAX_EMBED_BYTES)
        throw new Error('向量服务响应超过安全体积限制。');
      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('向量服务返回无效 JSON 响应。');
      }
      return {
        ok: true as const,
        vectors: extractEmbeddingVectors(parsed, req.protocol, expectedCount),
      };
    }
  };

  if (req.protocol === 'ollama') {
    const endpoint = baseUrl.endsWith('/api/embed') ? baseUrl : `${baseUrl}/api/embed`;
    const res = await postEmbed(endpoint, { model: req.model, input: req.texts }, req.texts.length);
    if (!res.ok) throw res.error;
    return res.vectors;
  }

  const normalizedTexts = req.texts.map((t) => (t.trim() ? t : ' '));
  const explicitMultimodal = baseUrl.endsWith('/embeddings/multimodal');
  const standardEndpoint = explicitMultimodal
    ? baseUrl.slice(0, -'/multimodal'.length)
    : baseUrl.endsWith('/embeddings')
      ? baseUrl
      : `${baseUrl}/embeddings`;
  const multimodalEndpoint = explicitMultimodal ? baseUrl : `${standardEndpoint}/multimodal`;

  const embedSingle = async (mode: Exclude<EmbedCompatibilityMode, 'standard'>, item: string) => {
    if (mode === 'multimodal-path') {
      return postEmbed(
        multimodalEndpoint,
        { model: req.model, input: [{ type: 'text', text: item }] },
        1,
        true,
      );
    }
    if (mode === 'multimodal-body') {
      return postEmbed(
        standardEndpoint,
        { model: req.model, input: [{ type: 'text', text: item }] },
        1,
        true,
      );
    }
    return postEmbed(standardEndpoint, { model: req.model, input: item }, 1, true);
  };

  const embedAllSingleMode = async (
    mode: Exclude<EmbedCompatibilityMode, 'standard'>,
    firstVector?: Float32Array,
  ): Promise<Float32Array[]> => {
    const startIdx = firstVector ? 1 : 0;
    const rest = normalizedTexts.slice(startIdx);
    const restVectors = rest.length
      ? await runWithConcurrency(rest, singleConcurrency, req.signal, async (item) => {
          const r = await embedSingle(mode, item);
          if (!r.ok) throw r.error;
          return r.vectors[0];
        })
      : [];
    return firstVector ? [firstVector, ...restVectors] : restVectors;
  };

  if (explicitMultimodal) {
    req.onModeDetected?.('multimodal-path');
    return embedAllSingleMode('multimodal-path');
  }

  if (req.modeHint && req.modeHint !== 'standard') {
    return embedAllSingleMode(req.modeHint);
  }

  // Default: standard OpenAI-compatible batch /embeddings request.
  const primary = await postEmbed(
    standardEndpoint,
    { model: req.model, input: normalizedTexts },
    normalizedTexts.length,
  );
  if (primary.ok) {
    req.onModeDetected?.('standard');
    return primary.vectors;
  }

  // Only attempt same-host protocol/batch compatibility fallbacks on 400/404/422.
  if (![400, 404, 422].includes(primary.status)) {
    throw primary.error;
  }

  const looksMultimodal =
    /vision|multimodal/i.test(req.model) ||
    /does not support|multimodal|vision|invalid.*input|not support/i.test(primary.detail);
  const candidates: Array<Exclude<EmbedCompatibilityMode, 'standard'>> = looksMultimodal
    ? ['multimodal-path', 'multimodal-body', 'single-string']
    : ['single-string', 'multimodal-path', 'multimodal-body'];

  for (const candidate of candidates) {
    const probe = await embedSingle(candidate, normalizedTexts[0]);
    if (probe.ok) {
      req.onModeDetected?.(candidate);
      return embedAllSingleMode(candidate, probe.vectors[0]);
    }
    if (probe.status === 401 || probe.status === 403 || probe.status === 429) {
      throw probe.error;
    }
  }

  throw primary.error;
}

export type RerankRequest = {
  baseUrl: string;
  apiKey?: string;
  model: string;
  query: string;
  documents: string[];
  topN?: number;
  signal: AbortSignal;
};

export async function rerankProviderDocuments(
  req: RerankRequest,
  send: typeof fetch = fetch,
): Promise<Array<{ index: number; score: number }>> {
  if (!req.documents.length) return [];
  const baseUrl = validateProviderUrl(req.baseUrl);
  const endpoint =
    baseUrl.endsWith('/rerank') || baseUrl.endsWith('/text-rerank') ? baseUrl : `${baseUrl}/rerank`;
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(req.apiKey ? { Authorization: `Bearer ${req.apiKey}` } : {}),
  };
  let response: Response;
  try {
    response = await send(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal,
      headers,
      body: JSON.stringify({
        model: req.model,
        query: req.query,
        documents: req.documents,
        top_n: Math.min(req.topN ?? req.documents.length, req.documents.length),
        return_documents: false,
      }),
    });
  } catch {
    throw safeNetworkError(undefined, signal.aborted);
  }
  if (!response.ok) {
    const err = await readSafeHttpError(response, req.apiKey);
    throw err.error;
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_EMBED_BYTES) throw new Error('重排服务响应超过安全体积限制。');
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('重排服务返回无效 JSON 响应。');
  }
  const rawList: unknown[] = Array.isArray(parsed?.results)
    ? parsed.results
    : Array.isArray(parsed?.output?.results)
      ? parsed.output.results
      : Array.isArray(parsed?.data)
        ? parsed.data
        : [];
  const seen = new Set<number>();
  const out: Array<{ index: number; score: number }> = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const idx = Number(obj.index);
    const score = Number(obj.relevance_score ?? obj.score);
    if (
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= req.documents.length ||
      seen.has(idx) ||
      !Number.isFinite(score)
    )
      continue;
    seen.add(idx);
    out.push({ index: idx, score });
  }
  if (!out.length) throw new Error('重排服务未返回有效排序结果。');
  // Normalize unbounded logit scores (outside [0, 1]) via sigmoid so scores remain comparable.
  const needsNormalization = out.some((item) => item.score < 0 || item.score > 1);
  const normalized = needsNormalization
    ? out.map((item) => ({
        index: item.index,
        score: 1 / (1 + Math.exp(-Math.max(-50, Math.min(50, item.score)))),
      }))
    : out;
  normalized.sort((a, b) => b.score - a.score);
  return normalized;
}

import { modelFlags } from './portable';
function rowToProvider(row: Record<string, unknown>): ModelProvider {
  return {
    id: String(row.id),
    name: String(row.name),
    protocol: row.protocol as ModelProviderProtocol,
    baseUrl: String(row.baseUrl),
    models: JSON.parse(String(row.modelsJson)),
    capabilities: JSON.parse(String(row.capabilitiesJson)),
    defaultModel: String(row.defaultModel),
    contextWindow: Number(row.contextWindow),
    enabled: Boolean(row.enabled),
    cloudConsentAt: row.cloudConsentAt === null ? null : Number(row.cloudConsentAt),
    hasApiKey: Boolean(row.hasApiKey),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  };
}

export class ModelProviderStore {
  constructor(
    private store: Store,
    private vault: Vault,
    private send: typeof fetch = fetch,
  ) {}

  private get db(): DatabaseSync {
    return this.store.db;
  }

  list(): ModelProvider[] {
    const rows = this.db
      .prepare(
        'SELECT p.*, EXISTS(SELECT 1 FROM model_provider_secrets s WHERE s.providerId=p.id) AS hasApiKey FROM model_providers p ORDER BY createdAt,id',
      )
      .all() as Record<string, unknown>[];
    return rows.map(rowToProvider);
  }

  get(id: string): ModelProvider {
    if (typeof id !== 'string' || !id || id.length > 64) throw new Error('模型服务标识无效。');
    const row = this.db
      .prepare(
        'SELECT p.*, EXISTS(SELECT 1 FROM model_provider_secrets s WHERE s.providerId=p.id) AS hasApiKey FROM model_providers p WHERE p.id=?',
      )
      .get(id) as Record<string, unknown> | undefined;
    if (!row) throw new Error('模型服务不存在。');
    return rowToProvider(row);
  }

  save(draft: ModelProviderDraft): ModelProvider {
    if (!draft || typeof draft !== 'object') throw new Error('模型服务参数无效。');
    const name = typeof draft.name === 'string' ? draft.name.trim() : '';
    if (!name || name.length > 120 || /[\r\n\0]/.test(name))
      throw new Error('请输入 1 至 120 字的模型服务名称。');
    const protocol = validateProtocol(draft.protocol);
    const baseUrl = validateProviderUrl(draft.baseUrl);
    const { models, defaultModel } = validateModels(draft.models, draft.defaultModel);
    const contextWindow = draft.contextWindow ?? 64_000;
    if (!Number.isSafeInteger(contextWindow) || contextWindow < 2048 || contextWindow > 2_000_000)
      throw new Error('上下文窗口大小无效（范围 2048 至 2000000）。');
    if (draft.enabled !== undefined && typeof draft.enabled !== 'boolean')
      throw new Error('启用状态取值无效。');
    if (draft.clearApiKey !== undefined && typeof draft.clearApiKey !== 'boolean')
      throw new Error('密钥清理参数无效。');
    if (draft.confirmCloudConsent !== undefined && typeof draft.confirmCloudConsent !== 'boolean')
      throw new Error('外发确认参数无效。');
    const enabled = draft.enabled ?? true;
    const current = draft.id ? this.get(draft.id) : null;
    const id = current?.id ?? randomUUID();
    const isRemote = isRemoteEndpointUrl(baseUrl);
    const endpointChanged =
      !current || current.baseUrl !== baseUrl || current.protocol !== protocol;
    const now = Date.now();
    let cloudConsentAt = endpointChanged ? null : current.cloudConsentAt;
    if (!isRemote) cloudConsentAt = now;
    else if (draft.confirmCloudConsent) cloudConsentAt = now;

    const apiKeyInput = typeof draft.apiKey === 'string' ? draft.apiKey.trim() : undefined;
    if (apiKeyInput !== undefined && apiKeyInput.length > 8192)
      throw new Error('API Key 过长或格式无效。');
    const sealed = apiKeyInput ? this.vault.sealModelProviderKey(id, apiKeyInput) : null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO model_providers (id,name,protocol,baseUrl,modelsJson,defaultModel,contextWindow,enabled,cloudConsentAt,createdAt,updatedAt)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET
             name=excluded.name,
             protocol=excluded.protocol,
             baseUrl=excluded.baseUrl,
             modelsJson=excluded.modelsJson,
             defaultModel=excluded.defaultModel,
             contextWindow=excluded.contextWindow,
             enabled=excluded.enabled,
             cloudConsentAt=excluded.cloudConsentAt,
             updatedAt=excluded.updatedAt`,
        )
        .run(
          id,
          name,
          protocol,
          baseUrl,
          JSON.stringify(models),
          defaultModel,
          contextWindow,
          Number(enabled),
          cloudConsentAt,
          current?.createdAt ?? now,
          now,
        );
      const overrides =
        draft.capabilities === undefined
          ? Object.fromEntries(
              Object.entries(current?.capabilities ?? {}).filter(([id]) => models.includes(id)),
            )
          : draft.capabilities;
      this.db
        .prepare('UPDATE model_providers SET capabilitiesJson=? WHERE id=?')
        .run(JSON.stringify(modelFlags(overrides, models)), id);
      if (sealed) {
        this.db
          .prepare(
            'INSERT INTO model_provider_secrets VALUES(?,?,?) ON CONFLICT(providerId) DO UPDATE SET value=excluded.value,updatedAt=excluded.updatedAt',
          )
          .run(id, sealed, now);
      } else if (draft.clearApiKey || (endpointChanged && current?.hasApiKey)) {
        this.db.prepare('DELETE FROM model_provider_secrets WHERE providerId=?').run(id);
      }
      this.store.markChanged();
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
    return this.get(id);
  }

  confirmConsent(id: string): ModelProvider {
    const provider = this.get(id);
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE model_providers SET cloudConsentAt=?, updatedAt=? WHERE id=?')
        .run(now, now, provider.id);
      this.store.markChanged();
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
    return this.get(provider.id);
  }

  delete(id: string): void {
    this.get(id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM model_providers WHERE id=?').run(id);
      this.store.markChanged();
      this.db.exec('COMMIT');
    } catch (cause) {
      this.db.exec('ROLLBACK');
      throw cause;
    }
  }

  resolveCredentials(id: string): { provider: ModelProvider; apiKey: string } {
    const provider = this.get(id);
    const apiKey = provider.hasApiKey ? this.vault.modelProviderKey(provider.id) : '';
    return { provider, apiKey };
  }

  async test(
    draft: ModelProviderDraft,
    signal: AbortSignal = AbortSignal.timeout(45_000),
  ): Promise<ModelProviderTestResult> {
    if (!draft || typeof draft !== 'object') throw new Error('模型服务参数无效。');
    const protocol = validateProtocol(draft.protocol);
    const baseUrl = validateProviderUrl(draft.baseUrl);
    const { defaultModel } = validateModels(draft.models, draft.defaultModel);
    let apiKey = typeof draft.apiKey === 'string' ? draft.apiKey.trim() : '';
    if (!apiKey && !draft.clearApiKey && draft.id) {
      const existing = this.get(draft.id);
      if (existing.baseUrl === baseUrl && existing.protocol === protocol && existing.hasApiKey) {
        apiKey = this.vault.modelProviderKey(existing.id);
      }
    }
    const started = Date.now();
    const reply = await streamProviderChat(
      {
        protocol,
        baseUrl,
        apiKey,
        model: defaultModel,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        tools: [],
        maxTokens: 32,
        signal,
      },
      this.send,
    );
    return {
      ok: true,
      replyPreview: reply.content.trim().slice(0, 120) || 'OK',
      latencyMs: Date.now() - started,
    };
  }
}
