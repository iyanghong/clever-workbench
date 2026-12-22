import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Select, Tooltip } from 'antd';
import {
  ArrowUpRightIcon,
  CheckIcon,
  ClockCounterClockwiseIcon,
  LockKeyOpenIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  PlusIcon,
  RobotIcon,
  StopIcon,
  TrashIcon,
  XIcon,
} from '@phosphor-icons/react';
import {
  isRemoteEndpointUrl,
  type AgentPageContext,
  type AgentSession,
  type AgentSessionSummary,
  type AgentState,
} from '../../agent-types';
import { Dialog } from '../../shared/Dialog';
import { cleanIpcError } from '../../shared/ipc-error';
import { openDialogSelector } from '../../shared/modal-state';
import { useVault } from '../vault/VaultProvider';
import './agent.css';

function renderSafeMarkdown(text: string) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Array<
    | { kind: 'code'; lang: string; content: string }
    | { kind: 'heading'; text: string }
    | { kind: 'list'; items: string[] }
    | { kind: 'p'; text: string }
  > = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```(\w*)/.exec(line.trim());
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', lang: fence[1], content: codeLines.join('\n') });
      continue;
    }
    const heading = /^#{1,6}\s+(.+)/.exec(line);
    if (heading) {
      blocks.push({ kind: 'heading', text: heading[1] });
      i++;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        i++;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].trim().startsWith('```') &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ kind: 'p', text: para.join('\n') });
  }

  return (
    <div className="agent-md">
      {blocks.map((block, idx) => {
        if (block.kind === 'code') {
          return (
            <pre key={idx}>
              <code>{block.content}</code>
            </pre>
          );
        }
        if (block.kind === 'heading') return <h3 key={idx}>{block.text}</h3>;
        if (block.kind === 'list') {
          return (
            <ul key={idx}>
              {block.items.map((item, j) => (
                <li key={j}>{item}</li>
              ))}
            </ul>
          );
        }
        return (
          <p key={idx} style={{ whiteSpace: 'pre-wrap' }}>
            {block.text}
          </p>
        );
      })}
    </div>
  );
}

const toolStatusLabels: Record<string, string> = {
  running: '执行中…',
  completed: '已完成',
  failed: '失败',
  waiting_approval: '等待确认',
  rejected: '已拒绝',
  ui_card: '待点击打开',
};

export function AgentPanel({
  open,
  onClose,
  pageContext,
  onOpenSettings,
}: {
  open: boolean;
  onClose: () => void;
  pageContext: AgentPageContext | null;
  onOpenSettings: () => void;
}) {
  const vault = useVault();
  const [agentState, setAgentState] = useState<AgentState | null>(null);
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<AgentSession | null>(null);
  const [showSessions, setShowSessions] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [input, setInput] = useState('');
  const [attachContext, setAttachContext] = useState(true);
  const [error, setError] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [submittingApprovals, setSubmittingApprovals] = useState<Set<string>>(() => new Set());
  const [consentPrompt, setConsentPrompt] = useState<{
    providerId: string;
    providerName: string;
    model: string;
    pendingSendText?: string;
  } | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSession?.id ?? null;

  useEffect(() => {
    setAttachContext(true);
  }, [pageContext?.kind, pageContext?.id]);

  // Esc closes session drawer first, then closes panel and returns focus to toolbar trigger.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (document.querySelector(openDialogSelector)) return;
      event.preventDefault();
      if (showSessions) setShowSessions(false);
      else onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, showSessions, onClose]);

  const refreshStateAndSessions = useCallback(
    async (ensureActive = false) => {
      try {
        const [st, list] = await Promise.all([
          window.desktop.agent.state(),
          window.desktop.agent.listSessions(sessionQuery),
        ]);
        setAgentState(st);
        setSessions(list);
        setStreaming(Boolean(st.runningSessionId));

        const curId = activeSessionIdRef.current;
        if (curId && list.some((s) => s.id === curId)) {
          setActiveSession(await window.desktop.agent.getSession(curId));
        } else if (ensureActive) {
          if (list.length) {
            setActiveSession(await window.desktop.agent.getSession(list[0].id));
          } else {
            const created = await window.desktop.agent.createSession();
            setActiveSession(created);
            setSessions(await window.desktop.agent.listSessions(sessionQuery));
          }
        }
      } catch (cause) {
        setError(cleanIpcError(cause));
      }
    },
    [sessionQuery],
  );

  useEffect(() => {
    if (!open) return;
    void refreshStateAndSessions(true);
  }, [open, refreshStateAndSessions]);

  useEffect(() => {
    const unsub = window.desktop.agent.onEvent((event) => {
      if (event.kind === 'state-changed') {
        void refreshStateAndSessions(false);
        return;
      }
      if (event.kind === 'index-changed') {
        setAgentState((prev) => (prev ? { ...prev, indexStatus: event.status } : prev));
        return;
      }
      if (event.kind === 'stream-start') {
        setStreaming(true);
        if (event.sessionId === activeSessionIdRef.current) {
          void window.desktop.agent
            .getSession(event.sessionId)
            .then(setActiveSession)
            .catch(() => {});
        }
        return;
      }
      if (event.kind === 'stream-delta') {
        if (event.sessionId !== activeSessionIdRef.current) return;
        setActiveSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev;
          return {
            ...prev,
            messages: prev.messages.map((m) =>
              m.id === event.messageId ? { ...m, content: m.content + event.delta } : m,
            ),
          };
        });
        return;
      }
      if (event.kind === 'tool-update') {
        if (event.sessionId !== activeSessionIdRef.current) return;
        setActiveSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev;
          return {
            ...prev,
            messages: prev.messages.map((m) => {
              if (m.id !== event.messageId) return m;
              const existing = m.toolCalls ?? [];
              const found = existing.some((t) => t.id === event.toolCall.id);
              const nextCalls = found
                ? existing.map((t) => (t.id === event.toolCall.id ? event.toolCall : t))
                : [...existing, event.toolCall];
              return { ...m, toolCalls: nextCalls };
            }),
          };
        });
        return;
      }
      if (event.kind === 'approval-requested') {
        if (event.sessionId !== activeSessionIdRef.current) return;
        setActiveSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev;
          return {
            ...prev,
            messages: prev.messages.map((m) =>
              m.id === event.messageId
                ? { ...m, approvals: [...(m.approvals ?? []), event.card] }
                : m,
            ),
          };
        });
        return;
      }
      if (event.kind === 'approval-resolved') {
        if (event.sessionId !== activeSessionIdRef.current) return;
        setActiveSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev;
          return {
            ...prev,
            messages: prev.messages.map((m) =>
              m.id === event.messageId
                ? {
                    ...m,
                    approvals: (m.approvals ?? []).map((a) =>
                      a.token === event.token
                        ? {
                            ...a,
                            status: event.status,
                            ...(event.error ? { error: event.error } : {}),
                          }
                        : a,
                    ),
                  }
                : m,
            ),
          };
        });
        return;
      }
      if (event.kind === 'ui-card') {
        if (event.sessionId !== activeSessionIdRef.current) return;
        setActiveSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev;
          return {
            ...prev,
            messages: prev.messages.map((m) =>
              m.id === event.messageId
                ? { ...m, uiCards: [...(m.uiCards ?? []), event.card] }
                : m,
            ),
          };
        });
        return;
      }
      if (event.kind === 'compacted') {
        if (event.sessionId !== activeSessionIdRef.current) return;
        setActiveSession((prev) =>
          prev && prev.id === event.sessionId
            ? { ...prev, compactedSummary: event.summary, compactedCount: event.compactedCount }
            : prev,
        );
        return;
      }
      if (event.kind === 'stream-end') {
        setStreaming(false);
        if (event.sessionId === activeSessionIdRef.current) {
          void window.desktop.agent
            .getSession(event.sessionId)
            .then(setActiveSession)
            .catch(() => {});
        }
        void window.desktop.agent.listSessions(sessionQuery).then(setSessions).catch(() => {});
      }
    });
    return unsub;
  }, [refreshStateAndSessions, sessionQuery]);

  useEffect(() => {
    if (open) messagesEndRef.current?.scrollIntoView({ block: 'end' });
  }, [open, activeSession?.messages.length, streaming]);

  if (!open) return null;

  const enabledProviders = (agentState?.providers ?? []).filter((p) => p.enabled);
  const currentProviderId =
    activeSession?.providerId ?? agentState?.settings.defaultProviderId ?? null;
  const currentProvider = enabledProviders.find((p) => p.id === currentProviderId) ?? null;
  const currentModel =
    activeSession?.model || agentState?.settings.defaultModel || currentProvider?.defaultModel || '';

  const modelOptions = enabledProviders.flatMap((p) =>
    p.models.map((m, idx) => ({
      key: `${p.id}#${idx}`,
      label: `${p.name} / ${m}`,
      provider: p,
      model: m,
    })),
  );
  const selectedModelKey = modelOptions.find(
    (o) => o.provider.id === currentProviderId && o.model === currentModel,
  )?.key;

  // Never show or attach a pageContext that is marked excluded!
  const visiblePageContext =
    pageContext &&
    !(
      (pageContext.kind === 'system' &&
        agentState?.settings.excludedSystemIds.includes(pageContext.id)) ||
      (pageContext.kind === 'document' &&
        agentState?.settings.excludedDocumentIds.includes(pageContext.id))
    )
      ? pageContext
      : null;

  const vaultLockedForChat =
    vault.status.mode === 'password' && !vault.status.unlocked && Boolean(currentProvider?.hasApiKey);

  async function handleModelChange(optionKey: string) {
    if (!activeSession) return;
    const option = modelOptions.find((o) => o.key === optionKey);
    if (!option) return;
    if (isRemoteEndpointUrl(option.provider.baseUrl) && !option.provider.cloudConsentAt) {
      setConsentPrompt({
        providerId: option.provider.id,
        providerName: option.provider.name,
        model: option.model,
      });
      return;
    }
    try {
      await window.desktop.agent.updateSessionModel(
        activeSession.id,
        option.provider.id,
        option.model,
      );
      setActiveSession(await window.desktop.agent.getSession(activeSession.id));
      setError('');
    } catch (cause) {
      setError(cleanIpcError(cause));
    }
  }

  async function submitMessage(text: string) {
    if (!activeSession || streaming || !text.trim()) return;
    if (currentProvider && isRemoteEndpointUrl(currentProvider.baseUrl) && !currentProvider.cloudConsentAt) {
      setConsentPrompt({
        providerId: currentProvider.id,
        providerName: currentProvider.name,
        model: currentModel || currentProvider.defaultModel,
        pendingSendText: text,
      });
      return;
    }
    if (vaultLockedForChat) {
      const ok = await vault.ensureUnlocked();
      if (!ok) return;
    }
    setError('');
    setInput('');
    setStreaming(true);
    try {
      const updated = await window.desktop.agent.sendMessage({
        sessionId: activeSession.id,
        content: text,
        pageContext: attachContext ? visiblePageContext : null,
      });
      setActiveSession(updated);
      setSessions(await window.desktop.agent.listSessions(sessionQuery));
    } catch (cause) {
      setInput(text);
      setError(cleanIpcError(cause));
    } finally {
      setStreaming(false);
    }
  }

  async function handleContinue() {
    if (!activeSession || streaming) return;
    if (vaultLockedForChat && !(await vault.ensureUnlocked())) return;
    setError('');
    setStreaming(true);
    try {
      const updated = await window.desktop.agent.continueTurn(activeSession.id);
      setActiveSession(updated);
    } catch (cause) {
      setError(cleanIpcError(cause));
    } finally {
      setStreaming(false);
    }
  }

  async function handleNewSession() {
    setError('');
    try {
      const created = await window.desktop.agent.createSession();
      setActiveSession(created);
      setSessions(await window.desktop.agent.listSessions(sessionQuery));
      setShowSessions(false);
    } catch (cause) {
      setError(cleanIpcError(cause));
    }
  }

  async function handleApproval(token: string, approved: boolean) {
    setSubmittingApprovals((prev) => new Set(prev).add(token));
    try {
      await window.desktop.agent.respondApproval(token, approved);
    } catch (cause) {
      setError(cleanIpcError(cause));
    } finally {
      setSubmittingApprovals((prev) => {
        const next = new Set(prev);
        next.delete(token);
        return next;
      });
    }
  }

  const lastMessage = activeSession?.messages.at(-1);
  const canContinue = !streaming && lastMessage?.status === 'paused_max_steps';

  return (
    <aside className="agent-panel" aria-label="工作台 Agent 对话面板">
      <header className="agent-panel-header">
        <div className="agent-panel-title">
          <RobotIcon size={18} />
          <span>{activeSession?.title || '工作台 Agent'}</span>
        </div>
        <Tooltip title="历史会话">
          <Button
            type={showSessions ? 'primary' : 'text'}
            size="small"
            aria-label="切换历史会话列表"
            aria-expanded={showSessions}
            icon={<ClockCounterClockwiseIcon size={16} />}
            onClick={() => setShowSessions((v) => !v)}
          />
        </Tooltip>
        <Tooltip title="新开会话">
          <Button
            type="text"
            size="small"
            aria-label="新开对话会话"
            disabled={streaming}
            icon={<PlusIcon size={16} />}
            onClick={() => void handleNewSession()}
          />
        </Tooltip>
        <Button
          type="text"
          size="small"
          aria-label="关闭工作台 Agent 面板"
          icon={<XIcon size={16} />}
          onClick={onClose}
        />
      </header>

      <div className="agent-panel-subbar">
        {modelOptions.length ? (
          <Select
            size="small"
            aria-label="选择对话模型"
            style={{ flex: 1, minWidth: 160 }}
            value={selectedModelKey}
            placeholder="选择模型"
            disabled={streaming}
            onChange={(val) => void handleModelChange(val)}
            options={modelOptions.map((o) => ({ value: o.key, label: o.label }))}
          />
        ) : (
          <Button size="small" type="link" onClick={onOpenSettings}>
            前往设置配置模型服务
          </Button>
        )}
        <span
          className={`agent-mode-badge ${agentState?.indexStatus.mode === 'hybrid' ? 'hybrid' : ''}`}
          title="知识检索模式"
        >
          {agentState?.indexStatus.mode === 'hybrid' ? '混合检索' : '关键词模式'}
        </span>
      </div>

      {vaultLockedForChat && (
        <div className="agent-panel-subbar" role="status">
          <span style={{ fontSize: 12, flex: 1 }}>凭据已锁定，需解锁后才能使用加密 API Key。</span>
          <Button
            size="small"
            type="primary"
            icon={<LockKeyOpenIcon size={13} />}
            onClick={() => void vault.ensureUnlocked()}
          >
            立即解锁
          </Button>
        </div>
      )}

      {showSessions && (
        <section className="agent-session-drawer" aria-label="对话会话列表">
          <div style={{ display: 'flex', gap: 6 }}>
            <Input
              size="small"
              aria-label="按标题搜索历史会话"
              placeholder="按标题搜索会话…"
              value={sessionQuery}
              onChange={(e) => setSessionQuery(e.target.value)}
            />
            <Button
              size="small"
              danger
              disabled={streaming || !sessions.length}
              onClick={() => setConfirmClearAll(true)}
            >
              清空
            </Button>
          </div>
          <ul className="agent-session-list">
            {sessions.map((s) => (
              <li
                key={s.id}
                className={`agent-session-item ${s.id === activeSession?.id ? 'active' : ''}`}
              >
                {renamingId === s.id ? (
                  <Input
                    size="small"
                    aria-label="重命名会话标题"
                    autoFocus
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onPressEnter={async () => {
                      if (renameValue.trim()) {
                        try {
                          await window.desktop.agent.renameSession(s.id, renameValue.trim());
                          await refreshStateAndSessions(false);
                        } catch (cause) {
                          setError(cleanIpcError(cause));
                        }
                      }
                      setRenamingId(null);
                    }}
                    onBlur={() => setRenamingId(null)}
                  />
                ) : (
                  <button
                    type="button"
                    className="agent-session-select"
                    onClick={async () => {
                      try {
                        setActiveSession(await window.desktop.agent.getSession(s.id));
                        setShowSessions(false);
                      } catch (cause) {
                        setError(cleanIpcError(cause));
                      }
                    }}
                  >
                    <strong>{s.title}</strong>
                    <small>{s.messageCount} 条消息</small>
                  </button>
                )}
                <Button
                  type="text"
                  size="small"
                  aria-label={`重命名会话 ${s.title}`}
                  icon={<PencilSimpleIcon size={14} />}
                  onClick={() => {
                    setRenamingId(s.id);
                    setRenameValue(s.title);
                  }}
                />
                <Button
                  type="text"
                  size="small"
                  danger
                  aria-label={`删除会话 ${s.title}`}
                  disabled={streaming && s.id === activeSession?.id}
                  icon={<TrashIcon size={14} />}
                  onClick={async () => {
                    try {
                      await window.desktop.agent.deleteSession(s.id);
                      if (s.id === activeSession?.id) setActiveSession(null);
                      await refreshStateAndSessions(true);
                    } catch (cause) {
                      setError(cleanIpcError(cause));
                    }
                  }}
                />
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="agent-messages" aria-live="polite">
        {activeSession?.compactedSummary && (
          <details className="agent-compacted-banner">
            <summary>已压缩更早 {activeSession.compactedCount} 条对话</summary>
            <p>{activeSession.compactedSummary}</p>
          </details>
        )}

        {!activeSession?.messages.length ? (
          <div className="agent-empty">
            <RobotIcon size={28} />
            <h3>工作台 Agent</h3>
            <p>
              可以检索技术文档、查询台账非凭据详情与操作指引，调用已授权内置与外部工具，并在你确认后创建任务或技术文档。
            </p>
          </div>
        ) : (
          activeSession.messages.map((msg) => (
            <article key={msg.id} className={`agent-msg ${msg.role}`}>
              {msg.pageContext && (
                <span className="agent-msg-context-tag">附带背景：{msg.pageContext.title}</span>
              )}

              {msg.toolCalls && msg.toolCalls.length > 0 && (
                <div className="agent-tool-list">
                  {msg.toolCalls.map((tc) => (
                    <details key={tc.id} className="agent-tool-item">
                      <summary>
                        <span>{tc.title}</span>
                        <span className={`agent-tool-status ${tc.status}`}>
                          {toolStatusLabels[tc.status] ?? tc.status}
                        </span>
                      </summary>
                      <div className="agent-tool-detail">
                        <small>动作：{tc.actionId}</small>
                        <pre>{JSON.stringify(tc.input, null, 2)}</pre>
                        {tc.summary && <small>摘要：{tc.summary}</small>}
                        {tc.output !== undefined && (
                          <pre>
                            {typeof tc.output === 'string'
                              ? tc.output
                              : JSON.stringify(tc.output, null, 2)}
                          </pre>
                        )}
                        {tc.error && <small className="error-text">{tc.error}</small>}
                      </div>
                    </details>
                  ))}
                </div>
              )}

              {msg.approvals &&
                msg.approvals.map((card) => (
                  <div
                    key={card.token}
                    className={`agent-approval-card ${card.status !== 'pending' ? 'resolved' : ''}`}
                    role="region"
                    aria-label={`待确认操作 ${card.title}`}
                  >
                    <strong>确认{card.title}</strong>
                    <div className="agent-approval-chain">调用链：{card.chain.join(' → ')}</div>
                    <div>对象：{card.subject}</div>
                    {card.system && <div>所属系统：{card.system}</div>}
                    <pre className="agent-approval-preview">{card.inputPreview}</pre>
                    {card.status === 'pending' ? (
                      <div className="agent-card-actions">
                        <Button
                          size="small"
                          disabled={submittingApprovals.has(card.token)}
                          onClick={() => void handleApproval(card.token, false)}
                        >
                          拒绝
                        </Button>
                        <Button
                          size="small"
                          type="primary"
                          disabled={submittingApprovals.has(card.token)}
                          icon={<CheckIcon size={14} />}
                          onClick={() => void handleApproval(card.token, true)}
                        >
                          确认执行
                        </Button>
                      </div>
                    ) : (
                      <small>
                        {card.status === 'approved'
                          ? '已确认执行'
                          : `已拒绝${card.error ? `：${card.error}` : ''}`}
                      </small>
                    )}
                  </div>
                ))}

              {msg.uiCards &&
                msg.uiCards.map((card) => (
                  <div key={card.id} className="agent-ui-card">
                    <strong>{card.title}</strong>
                    {card.description && <small>{card.description}</small>}
                    <div className="agent-card-actions">
                      <Button
                        size="small"
                        type="primary"
                        icon={<ArrowUpRightIcon size={14} />}
                        onClick={async () => {
                          try {
                            await window.desktop.agent.activateUiCard(activeSession.id, card.id);
                            if (window.innerWidth <= 960) onClose();
                          } catch (cause) {
                            setError(cleanIpcError(cause));
                          }
                        }}
                      >
                        打开界面
                      </Button>
                    </div>
                  </div>
                ))}

              {(msg.content || msg.status === 'streaming') && (
                <div className="agent-msg-bubble">
                  {msg.content ? renderSafeMarkdown(msg.content) : <span>正在思考…</span>}
                </div>
              )}

              {msg.error && (
                <p className="error-text" role="alert">
                  {msg.error}
                </p>
              )}
            </article>
          ))
        )}
        <div ref={messagesEndRef} />
      </div>

      {error && (
        <div style={{ padding: '0 12px 6px' }}>
          <span className="error-text" role="alert">
            {error}
          </span>
        </div>
      )}

      <footer className="agent-composer">
        {visiblePageContext && attachContext && (
          <div className="agent-context-pill" role="status">
            <span>
              当前页面：
              {visiblePageContext.kind === 'system'
                ? '系统'
                : visiblePageContext.kind === 'document'
                  ? '文档'
                  : '任务'}{' '}
              · {visiblePageContext.title}
            </span>
            <Button
              type="text"
              size="small"
              aria-label="本次不附带当前页面对象"
              icon={<XIcon size={13} />}
              onClick={() => setAttachContext(false)}
            />
          </div>
        )}
        {visiblePageContext && !attachContext && (
          <Button
            type="link"
            size="small"
            style={{ alignSelf: 'flex-start', padding: 0 }}
            onClick={() => setAttachContext(true)}
          >
            + 附带当前页面背景（{visiblePageContext.title}）
          </Button>
        )}

        <Input.TextArea
          aria-label="输入给工作台 Agent 的消息"
          autoSize={{ minRows: 2, maxRows: 5 }}
          placeholder="问技术文档、系统台账，或让 Agent 调用工具处理文本…"
          value={input}
          disabled={streaming}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submitMessage(input.trim());
            }
          }}
        />
        <div className="agent-composer-actions">
          <span className="agent-composer-hint">Enter 发送 · Shift+Enter 换行 · Esc 收起</span>
          <div style={{ display: 'flex', gap: 6 }}>
            {canContinue && (
              <Button size="small" type="default" onClick={() => void handleContinue()}>
                继续
              </Button>
            )}
            {streaming ? (
              <Button
                size="small"
                danger
                icon={<StopIcon size={14} />}
                onClick={() => {
                  if (activeSession)
                    void window.desktop.agent
                      .stopTurn(activeSession.id)
                      .catch((cause) => setError(cleanIpcError(cause)));
                }}
              >
                停止
              </Button>
            ) : (
              <Button
                size="small"
                type="primary"
                disabled={!input.trim() || !enabledProviders.length}
                icon={<PaperPlaneTiltIcon size={14} />}
                onClick={() => void submitMessage(input.trim())}
              >
                发送
              </Button>
            )}
          </div>
        </div>
      </footer>

      {consentPrompt && (
        <Dialog
          title="确认使用云端模型服务"
          className="modal"
          onClose={() => setConsentPrompt(null)}
        >
          <p>
            即将使用云端模型服务「{consentPrompt.providerName}」。本会话中 Agent
            读取的技术文档、台账非凭据详情与工具结果将发送给该服务（绝不包含受保护的密码、Token
            或私钥）。
          </p>
          <div className="modal-actions">
            <Button onClick={() => setConsentPrompt(null)}>取消</Button>
            <Button
              type="primary"
              onClick={async () => {
                if (!activeSession) return;
                try {
                  await window.desktop.agent.confirmProviderConsent(consentPrompt.providerId);
                  await window.desktop.agent.updateSessionModel(
                    activeSession.id,
                    consentPrompt.providerId,
                    consentPrompt.model,
                  );
                  const pendingText = consentPrompt.pendingSendText;
                  setConsentPrompt(null);
                  await refreshStateAndSessions(false);
                  if (pendingText) {
                    setInput('');
                    setStreaming(true);
                    try {
                      const updated = await window.desktop.agent.sendMessage({
                        sessionId: activeSession.id,
                        content: pendingText,
                        pageContext: attachContext ? visiblePageContext : null,
                      });
                      setActiveSession(updated);
                      setSessions(await window.desktop.agent.listSessions(sessionQuery));
                    } finally {
                      setStreaming(false);
                    }
                  }
                } catch (cause) {
                  setError(cleanIpcError(cause));
                }
              }}
            >
              确认并继续
            </Button>
          </div>
        </Dialog>
      )}

      {confirmClearAll && (
        <Dialog
          title="清空全部对话会话"
          className="modal"
          onClose={() => setConfirmClearAll(false)}
        >
          <p>确认删除当前资料代次下的全部本地对话会话记录吗？此操作不可撤销。</p>
          <div className="modal-actions">
            <Button onClick={() => setConfirmClearAll(false)}>取消</Button>
            <Button
              type="primary"
              danger
              onClick={async () => {
                try {
                  await window.desktop.agent.clearSessions();
                  const created = await window.desktop.agent.createSession();
                  setActiveSession(created);
                  setSessions(await window.desktop.agent.listSessions(''));
                  setSessionQuery('');
                  setConfirmClearAll(false);
                } catch (cause) {
                  setError(cleanIpcError(cause));
                }
              }}
            >
              确认清空
            </Button>
          </div>
        </Dialog>
      )}
    </aside>
  );
}
