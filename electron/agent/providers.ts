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
  | { role: 'user'; content: string }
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
  onDelta?: (delta: string) => void;
};

export type StreamChatResult = {
  content: string;
  toolCalls: ChatToolCall[];
  finishReason: string;
};

export type EmbedRequest = {
  protocol: 'openai-compatible' | 'ollama';
  baseUrl: string;
  apiKey?: string;
  model: string;
  texts: string[];
  signal: AbortSignal;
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

function safeNetworkError(status?: number, aborted?: boolean): Error {
  if (aborted) return new Error('模型请求已中止或超时。');
  if (status !== undefined)
    return new Error(`模型服务返回 HTTP ${status}，请检查接口地址、模型名称与 API Key。`);
  return new Error('无法连接模型服务，请检查接口地址、网络状态或是否发生非法重定向。');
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
      rawMessages.push({ role: 'user', content: msg.content });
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
    ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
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

export async function streamProviderChat(
  req: StreamChatRequest,
  send: typeof fetch = fetch,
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
              input.push({ role: 'user', content: m.content });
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
      await response.body?.cancel();
      throw safeNetworkError(response.status);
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
        return { content: textContent, toolCalls, finishReason: String(data?.status ?? 'completed') };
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
      const choice = data?.choices?.[0];
      const textContent = typeof choice?.message?.content === 'string' ? choice.message.content : '';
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
        const choice = parsed?.choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) finishReason = String(choice.finish_reason);
        const delta = choice.delta;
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
      await response.body?.cancel();
      throw safeNetworkError(response.status);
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
      for (const block of Array.isArray(data?.content) ? data.content : []) {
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
              : { role: m.role, content: m.content },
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
    await response.body?.cancel();
    throw safeNetworkError(response.status);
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

export async function embedProviderTexts(
  req: EmbedRequest,
  send: typeof fetch = fetch,
): Promise<Float32Array[]> {
  if (!req.texts.length) return [];
  const baseUrl = validateProviderUrl(req.baseUrl);
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(120_000)]);
  const endpoint =
    req.protocol === 'ollama'
      ? baseUrl.endsWith('/api/embed')
        ? baseUrl
        : `${baseUrl}/api/embed`
      : baseUrl.endsWith('/embeddings')
        ? baseUrl
        : `${baseUrl}/embeddings`;
  let response: Response;
  try {
    response = await send(endpoint, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(req.protocol !== 'ollama' && req.apiKey
          ? { Authorization: `Bearer ${req.apiKey}` }
          : {}),
      },
      body: JSON.stringify({ model: req.model, input: req.texts }),
    });
  } catch {
    throw safeNetworkError(undefined, signal.aborted);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw safeNetworkError(response.status);
  }
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_EMBED_BYTES) throw new Error('向量服务响应超过安全体积限制。');
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('向量服务返回无效 JSON 响应。');
  }
  const rawVectors: number[][] =
    req.protocol === 'ollama'
      ? Array.isArray(parsed?.embeddings)
        ? parsed.embeddings
        : []
      : Array.isArray(parsed?.data)
        ? [...parsed.data]
            .sort((a: any, b: any) => Number(a.index ?? 0) - Number(b.index ?? 0))
            .map((item: any) => item.embedding)
        : [];
  if (
    rawVectors.length !== req.texts.length ||
    rawVectors.some(
      (v) =>
        !Array.isArray(v) ||
        !v.length ||
        v.length > 8192 ||
        v.some((n) => typeof n !== 'number' || !Number.isFinite(n)),
    )
  )
    throw new Error('向量服务返回的向量数量或维度无效。');
  return rawVectors.map((vec) => Float32Array.from(vec));
}

function rowToProvider(row: Record<string, unknown>): ModelProvider {
  return {
    id: String(row.id),
    name: String(row.name),
    protocol: row.protocol as ModelProviderProtocol,
    baseUrl: String(row.baseUrl),
    models: JSON.parse(String(row.modelsJson)),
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
