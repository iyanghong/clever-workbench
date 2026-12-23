import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentApprovalCard,
  AgentEvent,
  AgentMessage,
  AgentPageContext,
  AgentSession,
  AgentToolCallRecord,
  AgentUiActionCard,
  ModelProvider,
} from '../../src/agent-types';
import type { ActionDescriptor, ActionDestination, ActionInput } from '../../src/marketplace-types';
import type { ActionBroker, ActionContext } from '../marketplace/actions';
import type { AgentLocalDb } from './local-db';
import type { AgentPolicyStore } from './policy';
import {
  streamProviderChat,
  type ChatToolCall,
  type ChatToolDef,
  type ProviderChatMessage,
} from './providers';

const DIRECT_TOOL_THRESHOLD = 25;
const MAX_PARALLEL_READS = 4;
const TOOL_FOLD_THRESHOLD_CHARS = 1200;
const TOOL_RESULT_MODEL_CAP = 18_000;
const COMPACT_BUDGET_RATIO = 0.72;

const CORE_HOST_ACTION_IDS = new Set([
  'host.knowledge.search',
  'host.search.query',
  'host.documents.list',
  'host.documents.outline',
  'host.documents.read-section',
  'host.documents.get',
  'host.ledger.systems',
  'host.ledger.system-detail',
  'host.tasks.list',
  'host.guidance.list',
  'host.guidance.get',
  'host.tasks.create',
  'host.documents.create',
  'host.ui.navigate',
]);

export class UserRejectedError extends Error {
  constructor(message = '用户已拒绝该写入操作。') {
    super(message);
    this.name = 'UserRejectedError';
  }
}

export type PendingApproval = {
  token: string;
  sessionId: string;
  messageId: string;
  resolve: () => void;
  reject: (err: Error) => void;
};

export type OrchestratorOptions = {
  directToolThreshold?: number;
  toolFoldChars?: number;
  compactCharsThreshold?: number;
  agentId?: string;
};

function toLlmToolName(actionId: string): string {
  const safe = actionId.replace(/[^a-zA-Z0-9_-]/g, '__');
  if (safe.length <= 60) return safe;
  const hash = createHash('sha256').update(actionId).digest('hex').slice(0, 8);
  return `${safe.slice(0, 51)}_${hash}`;
}

function summarizeOutput(value: unknown, maxLen = 280): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  if (!raw) return '（空结果）';
  const flat = raw.replace(/\s+/g, ' ').trim();
  return flat.length <= maxLen ? flat : flat.slice(0, maxLen) + '…';
}

function stringifyForModel(value: unknown, cap = TOOL_RESULT_MODEL_CAP): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  if (!raw) return '{}';
  if (raw.length <= cap) return raw;
  return raw.slice(0, cap) + `\n…（已截断，原始长度 ${raw.length} 字符）`;
}

function estimateChars(messages: ProviderChatMessage[]): number {
  let total = 0;
  for (const m of messages) {
    total += m.content.length;
    if (m.role === 'assistant' && m.toolCalls) {
      total += JSON.stringify(m.toolCalls).length;
    }
  }
  return total;
}

export class AgentOrchestrator {
  private activeRun: {
    sessionId: string;
    messageId: string;
    generation: string;
    controller: AbortController;
    message: AgentMessage;
  } | null = null;
  private pendingApprovals = new Map<string, PendingApproval>();
  private approvalChain: Promise<void> = Promise.resolve();
  private readonly toolCallContext = new AsyncLocalStorage<string>();
  private readonly directToolThreshold: number;
  private readonly toolFoldChars: number;
  private readonly compactCharsOverride?: number;
  private readonly agentId: string;

  constructor(
    private broker: ActionBroker,
    private localDb: AgentLocalDb,
    private policy: AgentPolicyStore,
    private sendFetch: typeof fetch,
    private emit: (event: AgentEvent) => void,
    private getGeneration: () => string,
    options?: OrchestratorOptions,
  ) {
    this.directToolThreshold = options?.directToolThreshold ?? DIRECT_TOOL_THRESHOLD;
    this.toolFoldChars = options?.toolFoldChars ?? TOOL_FOLD_THRESHOLD_CHARS;
    this.compactCharsOverride = options?.compactCharsThreshold;
    this.agentId = options?.agentId ?? 'workbench-chat';
  }

  get runningSessionId(): string | null {
    return this.activeRun?.sessionId ?? null;
  }

  stop(sessionId?: string, reasonText = '已停止生成。') {
    if (!this.activeRun) return;
    if (sessionId && this.activeRun.sessionId !== sessionId) return;
    const reason = new Error(reasonText);
    for (const [token, pending] of this.pendingApprovals) {
      if (!sessionId || pending.sessionId === sessionId) {
        this.pendingApprovals.delete(token);
        pending.reject(reason);
      }
    }
    this.activeRun.controller.abort(reason);
  }

  respondApproval(token: string, approved: boolean) {
    const pending = this.pendingApprovals.get(token);
    if (!pending) throw new Error('待确认操作已失效或已处理。');
    this.pendingApprovals.delete(token);
    if (approved) pending.resolve();
    else pending.reject(new UserRejectedError());
  }

  private safeUpdateMessage(run: NonNullable<AgentOrchestrator['activeRun']>) {
    if (this.getGeneration() !== run.generation) return;
    this.localDb.updateMessage(run.message);
  }

  /** Called by ActionUI / ActionBroker when an Agent call chain triggers any effect:'write' action. */
  async requestInlineApproval(
    details: {
      actionId: string;
      title: string;
      chain: string[];
      subject: string;
      markdown?: string;
      system?: string;
      inputPreview?: string;
    },
    ctx: ActionContext,
  ): Promise<void> {
    const run = this.activeRun;
    if (!run) throw new Error('当前没有活动中的对话会话，无法发起审批。');
    const toolCallId = this.toolCallContext.getStore() ?? '';

    // Serialize approval prompts strictly one at a time even if concurrent read tools chain into writes.
    const previous = this.approvalChain;
    let release!: () => void;
    this.approvalChain = new Promise<void>((r) => {
      release = r;
    });
    await previous.catch(() => {});

    try {
      ctx.check();
      if (this.getGeneration() !== run.generation) throw new Error('资料代次已切换，操作已取消。');

      const token = randomUUID();
      const card: AgentApprovalCard = {
        token,
        toolCallId,
        actionId: details.actionId,
        title: details.title,
        chain: details.chain,
        subject: details.subject,
        markdown: details.markdown,
        system: details.system,
        inputPreview: details.inputPreview ?? details.markdown ?? details.subject,
        status: 'pending',
      };

      run.message.approvals = [...(run.message.approvals ?? []), card];
      if (toolCallId && run.message.toolCalls) {
        run.message.toolCalls = run.message.toolCalls.map((tc) =>
          tc.id === toolCallId ? { ...tc, status: 'waiting_approval' } : tc,
        );
        const updated = run.message.toolCalls.find((tc) => tc.id === toolCallId);
        if (updated) {
          this.emit({
            kind: 'tool-update',
            sessionId: run.sessionId,
            messageId: run.messageId,
            toolCall: updated,
          });
        }
      }
      this.safeUpdateMessage(run);
      this.emit({
        kind: 'approval-requested',
        sessionId: run.sessionId,
        messageId: run.messageId,
        card,
      });

      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          if (this.pendingApprovals.delete(token)) {
            this.markApprovalStatus(run, token, 'rejected', '操作已取消。');
            reject(new Error('操作已取消。'));
          }
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        this.pendingApprovals.set(token, {
          token,
          sessionId: run.sessionId,
          messageId: run.messageId,
          resolve: () => {
            ctx.signal.removeEventListener('abort', onAbort);
            this.markApprovalStatus(run, token, 'approved');
            resolve();
          },
          reject: (err) => {
            ctx.signal.removeEventListener('abort', onAbort);
            this.markApprovalStatus(run, token, 'rejected', err.message);
            reject(err);
          },
        });
      });
      ctx.check();
      if (this.getGeneration() !== run.generation) throw new Error('资料代次已切换，操作已取消。');
    } finally {
      release();
    }
  }

  private markApprovalStatus(
    run: NonNullable<AgentOrchestrator['activeRun']>,
    token: string,
    status: 'approved' | 'rejected',
    error?: string,
  ) {
    if (run.message.approvals) {
      run.message.approvals = run.message.approvals.map((c) =>
        c.token === token ? { ...c, status, ...(error ? { error } : {}) } : c,
      );
      this.safeUpdateMessage(run);
    }
    this.emit({
      kind: 'approval-resolved',
      sessionId: run.sessionId,
      messageId: run.messageId,
      token,
      status,
      error,
    });
  }

  /** Called by ActionUI when an Agent call chain triggers a mode:'ui' action. */
  recordUiCard(cardInput: {
    actionId: string;
    title: string;
    description?: string;
    destination: ActionDestination;
  }) {
    const run = this.activeRun;
    if (!run || this.getGeneration() !== run.generation) return;
    const card: AgentUiActionCard = {
      id: randomUUID(),
      actionId: cardInput.actionId,
      title: cardInput.title,
      description: cardInput.description,
      destination: cardInput.destination,
    };
    run.message.uiCards = [...(run.message.uiCards ?? []), card];
    this.safeUpdateMessage(run);
    this.emit({
      kind: 'ui-card',
      sessionId: run.sessionId,
      messageId: run.messageId,
      card,
    });
  }

  private formatLocalNow(now = new Date()): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
    const y = now.getFullYear();
    const m = pad(now.getMonth() + 1);
    const d = pad(now.getDate());
    const hh = pad(now.getHours());
    const mm = pad(now.getMinutes());
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';
    return `${y}-${m}-${d} ${hh}:${mm}（${weekdays[now.getDay()]}，当前月份 ${y}-${m}，时区 ${tz}）`;
  }

  private buildSystemPrompt(
    allActions: ActionDescriptor[],
    adaptiveMode: boolean,
    indexMode: 'hybrid' | 'keyword',
  ): string {
    const lines = [
      '你是 Clever Workbench 的内置工作台 Agent，面向技术负责人提供检索、分析、工具调用与方案整理协助。',
      `当前本机时间：${this.formatLocalNow()}。处理“今天、昨天、本周、这个月、上个月”等相对时间问题时直接以此为准，无需调用时间工具查询当前时间。`,
      '请严格遵守以下规则：',
      '1. 只能使用已授权的工作台动作读取普通资料或执行工具计算；绝不虚构系统地址、端口、文档内容或工具输出。',
      '2. 工作台严禁暴露受保护的密码、Token、私钥明文，仅可说明账号用途、用户名、备注与已保存凭据类型。',
      `3. 当前知识检索模式为：${indexMode === 'hybrid' ? '混合检索（关键词 + 向量语义）' : '关键词检索模式'}。查询工作台技术文档、台账、任务或操作指引时，优先调用 host.knowledge.search，再按需调用 host.documents.outline / host.documents.read-section / host.documents.get 或 host.ledger.system-detail 获取完整信息。`,
      '4. 需要打开页面或工具界面时，界面动作会在对话中呈现可点击卡片，不会自动切走用户页面。',
      '5. 创建任务或文档以及任何写动作都会在对话中等待用户逐次确认；若用户拒绝，请尊重决定并停止重复提交。',
      '6. 回答请使用简洁、准确的简体中文，引用来源时标明系统名称、文档标题或工具名称。',
    ];
    if (adaptiveMode) {
      const toolProviders = new Map<string, { count: number; sample: string[] }>();
      for (const a of allActions) {
        if (a.provider === 'host') continue;
        const entry = toolProviders.get(a.providerId) ?? { count: 0, sample: [] };
        entry.count++;
        if (entry.sample.length < 4) entry.sample.push(`${a.name}(${a.title})`);
        toolProviders.set(a.providerId, entry);
      }
      const catalogText = [...toolProviders.entries()]
        .map(([id, info]) => `- ${id}（${info.count} 个动作，如：${info.sample.join('、')}）`)
        .join('\n');
      lines.push(
        `当前已授权工具动作超过 ${this.directToolThreshold} 个，已启用按需发现模式。可使用 agent__actions__discover 按工具 ID 或关键词查询动作完整参数 Schema，再用 agent__actions__invoke 执行。已授权工具概览：\n${catalogText || '（暂无外部或内置工具）'}`,
      );
    }
    return lines.join('\n');
  }

  private prepareTools(authorized: ActionDescriptor[]) {
    const toolActionCount = authorized.filter((a) => a.provider !== 'host').length;
    const adaptiveMode = toolActionCount > this.directToolThreshold;
    const llmToAction = new Map<string, ActionDescriptor>();
    const tools: ChatToolDef[] = [];

    const exposed = adaptiveMode
      ? authorized.filter((a) => CORE_HOST_ACTION_IDS.has(a.id))
      : authorized;

    for (const action of exposed) {
      const llmName = toLlmToolName(action.id);
      llmToAction.set(llmName, action);
      tools.push({
        name: llmName,
        description: `[${action.id}] ${action.title}：${action.description}（模式:${action.mode}, 效果:${action.effect}）`,
        inputSchema: action.inputSchema,
      });
    }

    if (adaptiveMode) {
      tools.push({
        name: 'agent__actions__discover',
        description:
          '按工具标识（providerId）或关键词搜索已授权的工作台工具动作，返回动作 ID、说明与完整 inputSchema。',
        inputSchema: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: '可选，按名称、标题或描述筛选' },
            providerId: { type: 'string', description: '可选，指定工具 ID' },
            limit: { type: 'integer', minimum: 1, maximum: 20 },
          },
          additionalProperties: false,
        },
      });
      tools.push({
        name: 'agent__actions__invoke',
        description: '调用通过 agent__actions__discover 发现的已授权工作台动作。',
        inputSchema: {
          type: 'object',
          properties: {
            actionId: { type: 'string', description: '完整动作 ID，如 tool.jwt-codec.decode-jwt' },
            input: { type: 'object', description: '符合该动作 inputSchema 的参数对象' },
          },
          required: ['actionId', 'input'],
          additionalProperties: false,
        },
      });
    }

    return { adaptiveMode, tools, llmToAction };
  }

  private isPageContextExcluded(ctx?: AgentPageContext | null): boolean {
    if (!ctx) return false;
    if (ctx.kind === 'system') return this.policy.isSystemExcluded(ctx.id);
    if (ctx.kind === 'document') return this.policy.isDocumentExcluded(ctx.id);
    return false;
  }

  private buildConversationMessages(
    session: AgentSession,
    systemPrompt: string,
    exposedToolNames: Set<string>,
    adaptiveMode: boolean,
  ): ProviderChatMessage[] {
    const messages: ProviderChatMessage[] = [{ role: 'system', content: systemPrompt }];
    if (session.compactedSummary) {
      messages.push({
        role: 'system',
        content: `【此前 ${session.compactedCount} 条历史消息的压缩摘要】\n${session.compactedSummary}`,
      });
    }

    const activeSlice = session.messages.slice(session.compactedCount);
    // Keep the most recent completed turn raw for immediate follow-ups; fold large tool outputs from earlier turns.
    const foldBoundary = Math.max(0, activeSlice.length - 2);

    activeSlice.forEach((msg, idx) => {
      const isOlder = idx < foldBoundary;
      if (msg.role === 'user') {
        const safeCtx = this.isPageContextExcluded(msg.pageContext) ? null : msg.pageContext;
        const prefix = safeCtx
          ? `[当前浏览对象：${safeCtx.kind === 'system' ? '系统' : safeCtx.kind === 'document' ? '技术文档' : '工作任务'}「${safeCtx.title}」，ID=${safeCtx.id}（仅轻量提示，如需详情请主动调用读取动作）]\n`
          : '';
        messages.push({ role: 'user', content: prefix + msg.content });
        return;
      }

      const calls = msg.toolCalls ?? [];
      if (calls.length) {
        const llmCalls: ChatToolCall[] = calls.map((tc) => {
          const directName = toLlmToolName(tc.actionId);
          if (exposedToolNames.has(directName)) {
            return { id: tc.id, name: directName, arguments: tc.input };
          }
          if (adaptiveMode && exposedToolNames.has('agent__actions__invoke')) {
            return {
              id: tc.id,
              name: 'agent__actions__invoke',
              arguments: { actionId: tc.actionId, input: tc.input },
            };
          }
          return { id: tc.id, name: directName, arguments: tc.input };
        });
        messages.push({ role: 'assistant', content: '', toolCalls: llmCalls });
        calls.forEach((tc, callIdx) => {
          let resultText: string;
          if (tc.status === 'failed' || tc.status === 'rejected') {
            resultText = JSON.stringify({ error: tc.error ?? '执行失败' });
          } else if (tc.status === 'ui_card') {
            resultText = JSON.stringify({
              opened: false,
              note: '已在对话流中展示可点击卡片，等待用户点击后再跳转。',
            });
          } else {
            const rawStr = stringifyForModel(tc.output);
            if (isOlder && rawStr.length > this.toolFoldChars) {
              resultText = `[已折叠早期工具结果：${tc.actionId}，原始长度 ${rawStr.length} 字符；摘要：${tc.summary ?? summarizeOutput(tc.output, 240)}]`;
            } else {
              resultText = rawStr;
            }
          }
          messages.push({
            role: 'tool',
            toolCallId: tc.id,
            name: llmCalls[callIdx].name,
            content: resultText,
            isError: tc.status === 'failed' || tc.status === 'rejected',
          });
        });
      }
      if (msg.content) {
        messages.push({ role: 'assistant', content: msg.content });
      }
    });

    return messages;
  }

  private async maybeCompactSession(
    session: AgentSession,
    generation: string,
    provider: ModelProvider,
    apiKey: string,
    model: string,
    systemPrompt: string,
    exposedToolNames: Set<string>,
    adaptiveMode: boolean,
    signal: AbortSignal,
  ): Promise<AgentSession> {
    const threshold =
      this.compactCharsOverride ?? Math.floor(provider.contextWindow * 3 * COMPACT_BUDGET_RATIO);
    const currentMsgs = this.buildConversationMessages(
      session,
      systemPrompt,
      exposedToolNames,
      adaptiveMode,
    );
    const activeSlice = session.messages.slice(session.compactedCount);
    if (estimateChars(currentMsgs) < threshold || activeSlice.length < 4) {
      return session;
    }

    // Align the kept tail strictly to a 'user' message boundary so Anthropic alternation stays valid!
    let splitIdx = activeSlice.length - 1;
    while (splitIdx > 0 && activeSlice[splitIdx].role !== 'user') {
      splitIdx--;
    }
    if (splitIdx < 2) {
      // Fall back to keeping the latest user message at minimum.
      splitIdx = -1;
      for (let idx = activeSlice.length - 1; idx >= 0; idx--) {
        if (activeSlice[idx].role === 'user') {
          splitIdx = idx;
          break;
        }
      }
    }
    if (splitIdx <= 0) return session;

    const toCompact = activeSlice.slice(0, splitIdx);
    const transcript = toCompact
      .map((m) => {
        const toolsPart = m.toolCalls?.length
          ? '\n工具调用：' +
            m.toolCalls
              .map(
                (t) =>
                  `${t.actionId}(${t.status}): ${t.summary ?? summarizeOutput(t.output ?? t.error, 180)}`,
              )
              .join('；')
          : '';
        return `${m.role === 'user' ? '用户' : '助手'}：${m.content.slice(0, 1200)}${toolsPart}`;
      })
      .join('\n\n');

    const prompt = [
      session.compactedSummary ? `已有历史摘要：\n${session.compactedSummary}\n` : '',
      '请把以下新增对话轮次合并压缩成一段简洁准确的中文工作背景摘要，保留关键系统名称、文档/对象 ID、已查明的事实、工具结论和用户偏好，不超过 800 字：\n',
      transcript,
    ].join('\n');

    const res = await streamProviderChat(
      {
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        apiKey,
        model,
        messages: [
          { role: 'system', content: '你负责提炼技术排查对话摘要，只保留准确事实与关键标识。' },
          { role: 'user', content: prompt },
        ],
        tools: [],
        maxTokens: 1024,
        signal,
      },
      this.sendFetch,
    );

    if (this.getGeneration() !== generation) return session;
    const summary = res.content.trim();
    if (!summary) return session;
    const newCompactedCount = session.compactedCount + toCompact.length;
    this.localDb.updateCompaction(session.id, summary, newCompactedCount);
    this.emit({
      kind: 'compacted',
      sessionId: session.id,
      summary,
      compactedCount: newCompactedCount,
    });
    return this.localDb.getSession(session.id);
  }

  async runTurn(params: {
    sessionId: string;
    userContent?: string;
    pageContext?: AgentPageContext | null;
    provider: ModelProvider;
    apiKey: string;
    model: string;
    indexMode: 'hybrid' | 'keyword';
    continueExisting?: boolean;
  }): Promise<AgentSession> {
    if (this.activeRun) throw new Error('已有对话正在生成中，请先等待完成或点击停止。');

    const generation = this.getGeneration();
    let session = this.localDb.getSession(params.sessionId);
    if (!params.continueExisting) {
      const content = (params.userContent ?? '').trim();
      if (!content) throw new Error('请输入要发送的内容。');
      const safePageContext = this.isPageContextExcluded(params.pageContext)
        ? null
        : (params.pageContext ?? null);
      if (session.messages.length === 0 && session.title === '新对话') {
        this.localDb.renameSession(session.id, content.replace(/\s+/g, ' ').slice(0, 36));
      }
      this.localDb.appendMessage({
        sessionId: session.id,
        role: 'user',
        content,
        pageContext: safePageContext,
      });
      session = this.localDb.getSession(session.id);
    }

    const controller = new AbortController();
    const assistantMsg = this.localDb.appendMessage({
      sessionId: session.id,
      role: 'assistant',
      content: '',
      toolCalls: [],
      approvals: [],
      uiCards: [],
      status: 'streaming',
    });

    const run = {
      sessionId: session.id,
      messageId: assistantMsg.id,
      generation,
      controller,
      message: assistantMsg,
    };
    this.activeRun = run;
    this.emit({ kind: 'stream-start', sessionId: session.id, messageId: assistantMsg.id });

    try {
      const agentCaller = this.broker.agentCaller(this.agentId);
      const authorized = this.broker.list(agentCaller);
      const { adaptiveMode, tools, llmToAction } = this.prepareTools(authorized);
      const exposedToolNames = new Set(tools.map((t) => t.name));
      const systemPrompt = this.buildSystemPrompt(authorized, adaptiveMode, params.indexMode);

      // Level-2 compaction check before starting the turn (aligned to 'user' message boundaries)
      session = await this.maybeCompactSession(
        session,
        generation,
        params.provider,
        params.apiKey,
        params.model,
        systemPrompt,
        exposedToolNames,
        adaptiveMode,
        controller.signal,
      );

      const loopMessages = this.buildConversationMessages(
        session,
        systemPrompt,
        exposedToolNames,
        adaptiveMode,
      );
      if (params.continueExisting) {
        loopMessages.push({
          role: 'user',
          content: '请基于上述已完成步骤继续推进任务。',
        });
      }

      const maxSteps = this.policy.get().maxSteps;
      let stepsUsed = 0;

      for (;;) {
        controller.signal.throwIfAborted();
        if (this.getGeneration() !== generation) throw new Error('资料代次已切换，生成已中止。');

        let stepText = '';
        const stepResult = await streamProviderChat(
          {
            protocol: params.provider.protocol,
            baseUrl: params.provider.baseUrl,
            apiKey: params.apiKey,
            model: params.model,
            messages: loopMessages,
            tools,
            maxTokens: params.provider.maxOutputTokens,
            temperature: params.provider.temperature,
            signal: controller.signal,
            onDelta: (delta) => {
              stepText += delta;
              run.message.content += delta;
              this.emit({
                kind: 'stream-delta',
                sessionId: session.id,
                messageId: run.messageId,
                delta,
              });
            },
          },
          this.sendFetch,
        );

        if (!stepResult.toolCalls.length) {
          run.message.status = 'completed';
          this.safeUpdateMessage(run);
          this.emit({
            kind: 'stream-end',
            sessionId: session.id,
            messageId: run.messageId,
            status: 'completed',
          });
          break;
        }

        const remainingBudget = maxSteps - stepsUsed;
        if (remainingBudget <= 0) {
          const pauseNote = `\n\n已达到单轮最多 ${maxSteps} 步工具调用上限，已暂停等待确认。点击「继续」可接着执行剩余步骤。`;
          run.message.content += pauseNote;
          run.message.status = 'paused_max_steps';
          this.safeUpdateMessage(run);
          this.emit({
            kind: 'stream-delta',
            sessionId: session.id,
            messageId: run.messageId,
            delta: pauseNote,
          });
          this.emit({
            kind: 'stream-end',
            sessionId: session.id,
            messageId: run.messageId,
            status: 'paused_max_steps',
          });
          break;
        }

        const callsToRun = stepResult.toolCalls.slice(0, remainingBudget);
        const exceededWithinTurn = stepResult.toolCalls.length > remainingBudget;

        loopMessages.push({
          role: 'assistant',
          content: stepText,
          toolCalls: callsToRun,
        });

        type ResolvedCall = {
          call: ChatToolCall;
          actionId: string;
          descriptor?: ActionDescriptor;
          input: Record<string, unknown>;
          metaOp?: 'discover';
          isWriteOrUi: boolean;
        };

        const resolvedCalls: ResolvedCall[] = callsToRun.map((call) => {
          if (call.name === 'agent__actions__discover') {
            return {
              call,
              actionId: 'agent.actions.discover',
              input: call.arguments,
              metaOp: 'discover',
              isWriteOrUi: false,
            };
          }
          if (call.name === 'agent__actions__invoke') {
            const targetId = String(call.arguments.actionId ?? '');
            const targetInput =
              call.arguments.input &&
              typeof call.arguments.input === 'object' &&
              !Array.isArray(call.arguments.input)
                ? (call.arguments.input as Record<string, unknown>)
                : {};
            const desc = authorized.find((a) => a.id === targetId);
            return {
              call,
              actionId: targetId || 'unknown',
              descriptor: desc,
              input: targetInput,
              isWriteOrUi: desc ? desc.effect === 'write' || desc.mode === 'ui' : false,
            };
          }
          const desc = llmToAction.get(call.name);
          return {
            call,
            actionId: desc?.id ?? call.name,
            descriptor: desc,
            input: call.arguments,
            isWriteOrUi: desc ? desc.effect === 'write' || desc.mode === 'ui' : false,
          };
        });

        const records = new Map<string, AgentToolCallRecord>();
        for (const item of resolvedCalls) {
          const rec: AgentToolCallRecord = {
            id: item.call.id,
            actionId: item.actionId,
            title:
              item.metaOp === 'discover'
                ? '发现可用工具动作'
                : (item.descriptor?.title ?? item.actionId),
            input: item.input,
            status: 'running',
          };
          records.set(item.call.id, rec);
          run.message.toolCalls = [...(run.message.toolCalls ?? []), rec];
          this.emit({
            kind: 'tool-update',
            sessionId: session.id,
            messageId: run.messageId,
            toolCall: rec,
          });
        }
        this.safeUpdateMessage(run);

        const updateRecord = (id: string, patch: Partial<AgentToolCallRecord>) => {
          const cur = records.get(id);
          if (!cur) return;
          const next = { ...cur, ...patch };
          records.set(id, next);
          run.message.toolCalls = (run.message.toolCalls ?? []).map((t) => (t.id === id ? next : t));
          this.safeUpdateMessage(run);
          this.emit({
            kind: 'tool-update',
            sessionId: session.id,
            messageId: run.messageId,
            toolCall: next,
          });
        };

        const toolResults = new Map<string, { content: string; isError: boolean }>();

        const executeOne = async (item: ResolvedCall) => {
          stepsUsed++;
          return this.toolCallContext.run(item.call.id, async () => {
            try {
              controller.signal.throwIfAborted();
              if (item.metaOp === 'discover') {
                const kw = String(item.input.keyword ?? '')
                  .trim()
                  .toLowerCase();
                const provId = String(item.input.providerId ?? '').trim();
                const lim = Math.min(20, Math.max(1, Number(item.input.limit ?? 12)));
                const found = this.broker
                  .list(agentCaller)
                  .filter((a) => {
                    if (provId && a.providerId !== provId) return false;
                    if (kw) {
                      return `${a.id} ${a.providerId} ${a.title} ${a.description}`
                        .toLowerCase()
                        .includes(kw);
                    }
                    return true;
                  })
                  .slice(0, lim)
                  .map((a) => ({
                    id: a.id,
                    provider: a.provider,
                    providerId: a.providerId,
                    title: a.title,
                    description: a.description,
                    mode: a.mode,
                    effect: a.effect,
                    inputSchema: a.inputSchema,
                  }));
                updateRecord(item.call.id, {
                  status: 'completed',
                  output: found,
                  summary: `发现 ${found.length} 个已授权动作`,
                });
                toolResults.set(item.call.id, {
                  content: stringifyForModel(found),
                  isError: false,
                });
                return;
              }

              const result = await this.broker.invoke(
                agentCaller,
                item.actionId,
                item.input as ActionInput,
                controller.signal,
              );

              if (item.descriptor?.mode === 'ui') {
                updateRecord(item.call.id, {
                  status: 'ui_card',
                  output: result,
                  summary: '已生成可点击的界面打开卡片（未自动切换页面）',
                });
                toolResults.set(item.call.id, {
                  content: JSON.stringify({
                    opened: false,
                    note: '已在对话中向用户展示可点击卡片，请告知用户点击卡片打开。',
                  }),
                  isError: false,
                });
                return;
              }

              updateRecord(item.call.id, {
                status: 'completed',
                output: result,
                summary: summarizeOutput(result),
              });
              toolResults.set(item.call.id, {
                content: stringifyForModel(result),
                isError: false,
              });
            } catch (cause) {
              if (controller.signal.aborted) throw cause;
              const msg = cause instanceof Error ? cause.message : '动作执行失败。';
              const rejected = cause instanceof UserRejectedError;
              updateRecord(item.call.id, {
                status: rejected ? 'rejected' : 'failed',
                error: msg,
                summary: msg,
              });
              toolResults.set(item.call.id, {
                content: JSON.stringify({ error: msg }),
                isError: true,
              });
            }
          });
        };

        // Run read-only headless calls with bounded concurrency; run write/UI calls serially!
        const readBatch = resolvedCalls.filter((c) => !c.isWriteOrUi);
        const serialBatch = resolvedCalls.filter((c) => c.isWriteOrUi);

        for (let i = 0; i < readBatch.length; i += MAX_PARALLEL_READS) {
          controller.signal.throwIfAborted();
          await Promise.all(readBatch.slice(i, i + MAX_PARALLEL_READS).map(executeOne));
        }
        for (const item of serialBatch) {
          controller.signal.throwIfAborted();
          await executeOne(item);
        }

        controller.signal.throwIfAborted();

        for (const item of resolvedCalls) {
          const res = toolResults.get(item.call.id) ?? {
            content: JSON.stringify({ error: '未返回结果' }),
            isError: true,
          };
          loopMessages.push({
            role: 'tool',
            toolCallId: item.call.id,
            name: item.call.name,
            content: res.content,
            isError: res.isError,
          });
        }

        if (exceededWithinTurn) {
          const pauseNote = `\n\n已达到单轮最多 ${maxSteps} 步工具调用上限，已暂停等待确认。点击「继续」可接着执行剩余步骤。`;
          run.message.content += pauseNote;
          run.message.status = 'paused_max_steps';
          this.safeUpdateMessage(run);
          this.emit({
            kind: 'stream-delta',
            sessionId: session.id,
            messageId: run.messageId,
            delta: pauseNote,
          });
          this.emit({
            kind: 'stream-end',
            sessionId: session.id,
            messageId: run.messageId,
            status: 'paused_max_steps',
          });
          break;
        }

        if (stepText) {
          run.message.content += '\n\n';
          this.emit({
            kind: 'stream-delta',
            sessionId: session.id,
            messageId: run.messageId,
            delta: '\n\n',
          });
        }
      }
    } catch (cause) {
      const aborted = controller.signal.aborted;
      const errMsg = cause instanceof Error ? cause.message : '对话执行失败。';
      run.message.status = aborted ? 'stopped' : 'error';
      if (!aborted) run.message.error = errMsg;
      this.safeUpdateMessage(run);
      this.emit({
        kind: 'stream-end',
        sessionId: session.id,
        messageId: run.messageId,
        status: run.message.status,
        error: aborted ? undefined : errMsg,
      });
    } finally {
      if (this.activeRun === run) this.activeRun = null;
    }

    if (this.getGeneration() !== generation) {
      return { ...session, messages: [...session.messages, run.message] };
    }
    return this.localDb.getSession(session.id);
  }
}
