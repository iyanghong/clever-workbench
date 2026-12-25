import { useImportPanel } from '../ledger/ImportAssistant';
import { AskBlock, AskDialog, type Draft as AnswerDraft } from './Clarification';
import { ApprovalEditor, segments, batchBlock, type Edited } from './Transcript';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Select, Tooltip } from 'antd';
import {
  ArrowCounterClockwiseIcon,
  ArrowUpRightIcon,
  AtIcon,
  BookmarkSimpleIcon,
  CheckIcon,
  ClockCounterClockwiseIcon,
  HeartbeatIcon,
  LockIcon,
  LockKeyOpenIcon,
  LockOpenIcon,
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
  type AgentVerifiedCitation,
} from '../../agent-types';
import type { Route } from '../../app/modules';
import type { Snapshot } from '../../types';
import { Dialog } from '../../shared/Dialog';
import { cleanIpcError } from '../../shared/ipc-error';
import { openDialogSelector } from '../../shared/modal-state';
import {
  directoryAllowed,
  directoryOf,
  scopeLabel,
  spaceContext,
  writableTargets,
  type NoteTarget,
} from '../../knowledge-types';
import { useVault } from '../vault/VaultProvider';
import { AgentMarkdown, AgentSourcesDrawer } from './AgentMarkdown';
import { AgentAuditDrawer } from './AgentAuditDrawer';
import './agent.css';

export type AgentPanelLaunchRequest = {
  id: number;
  prompt?: string;
  mountedContexts?: AgentPageContext[];
  scopeLocked?: boolean;
  openAudit?: boolean;
  autoSend?: boolean;
};

const toolStatusLabels: Record<string, string> = {
  running: '执行中…',
  completed: '已完成',
  failed: '失败',
  waiting_approval: '等待确认',
  rejected: '已拒绝',
  ui_card: '待点击打开',
};

import { useLiveTool } from '../../live-tool';
import { builtins, capabilitiesFor, type Attachment, type SlashCommand } from '../../agent-v2';
import { appendDelta } from '../../agent-v2';
export function AgentPanel({
  open,
  onClose,
  pageContext,
  launchRequest,
  onLaunchHandled,
  onNavigate,
  onOpenSettings,
}: {
  open: boolean;
  onClose: () => void;
  pageContext: AgentPageContext | null;
  launchRequest?: AgentPanelLaunchRequest | null;
  onLaunchHandled?: (id: number) => void;
  onNavigate: (route: Route) => Promise<void>;
  onOpenSettings: () => void;
}) {
  const vault = useVault();
  const [agentState, setAgentState] = useState<AgentState | null>(null);
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([]);
  const [activeSession, setActiveSession] = useState<AgentSession | null>(null);
  const [showSessions, setShowSessions] = useState(false);
  const [showAudit, setShowAudit] = useState(false);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [files, setFiles] = useState<(Attachment & { url?: string })[]>([]);
  const [allowSensitive, setAllowSensitive] = useState(false);
  const filePicker = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState(0);
  const [hideCommands, setHideCommands] = useState(false);
  const [input, setInput] = useState('');
  const [attachContext, setAttachContext] = useState(true);
  const [mountedContexts, setMountedContexts] = useState<AgentPageContext[]>([]);
  const [scopeLocked, setScopeLocked] = useState(false);
  const [showMountPicker, setShowMountPicker] = useState(false);
  const [mountQuery, setMountQuery] = useState('');
  const [workspaceSnapshot, setWorkspaceSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [targets, setTargets] = useState<Record<string, NoteTarget>>({});
  const [askId, setAskId] = useState('');
  const [answers, setAnswers] = useState<Record<string, AnswerDraft[]>>({});
  const asked = activeSession?.messages
    .flatMap((m) => m.timeline ?? [])
    .find((b) => b.kind === 'ask' && b.card.id === askId && b.card.status === 'pending');
  const [edits, setEdits] = useState<Record<string, Edited>>({});
  const [unchecked, setUnchecked] = useState<Record<string, boolean>>({});
  const [retry, setRetry] = useState<{
    id: string;
    text: string;
    writes: boolean;
    sensitive?: boolean;
    allow?: boolean;
  }>();
  const [wide, setWide] = useState(false);
  const [width, setWidth] = useState(() => Number(localStorage.getItem('agent.width')) || 420);
  const resize = (v: number) => {
    v = Math.max(340, Math.min(window.innerWidth - 300, v));
    localStorage.setItem('agent.width', String(v));
    setWidth(v);
    setWide(false);
  };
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
  const handledLaunchIdRef = useRef<number>(0);
  const mountPickerFromAtRef = useRef<boolean>(false);

  const refreshWorkspaceSnapshot = useCallback(() => {
    void window.desktop
      .snapshot()
      .then(setWorkspaceSnapshot)
      .catch(() => {});
  }, []);

  useEffect(() => {
    setAttachContext(true);
  }, [pageContext?.kind, pageContext?.id]);

  const reviewPanel = useImportPanel();
  // Esc closes mount picker -> audit drawer -> session drawer -> panel and returns focus to toolbar trigger.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (document.querySelector(openDialogSelector)) return;
      event.preventDefault();
      if (showMountPicker) setShowMountPicker(false);
      else if (showAudit) setShowAudit(false);
      else if (showSessions) setShowSessions(false);
      else onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, showMountPicker, showAudit, showSessions, onClose]);

  const refreshStateAndSessions = useCallback(
    async (ensureActive = false) => {
      try {
        const [st, list, snap] = await Promise.all([
          window.desktop.agent.state(),
          window.desktop.agent.listSessions(sessionQuery),
          window.desktop.snapshot(),
        ]);
        setAgentState(st);
        setSessions(list);
        setWorkspaceSnapshot(snap);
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
    if (!open || reviewPanel.dedicated) return;
    void refreshStateAndSessions(true);
    return window.desktop.knowledge.onChanged(() => {
      void refreshStateAndSessions(false);
    });
  }, [open, reviewPanel.dedicated, refreshStateAndSessions]);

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
      if (event.kind === 'clarification') {
        if (event.card.status === 'pending') setAskId(event.card.id);
        else {
          setAskId((current) => (current === event.card.id ? '' : current));
          setAnswers((prev) => {
            const next = { ...prev };
            delete next[event.card.id];
            return next;
          });
        }
        setActiveSession((prev) =>
          !prev || prev.id !== event.sessionId
            ? prev
            : {
                ...prev,
                messages: prev.messages.map((m) => {
                  if (m.id !== event.messageId) return m;
                  const block = { kind: 'ask' as const, card: event.card };
                  const timeline = m.timeline ?? [];
                  return {
                    ...m,
                    timeline: timeline.some((b) => b.kind === 'ask' && b.card.id === event.card.id)
                      ? timeline.map((b) =>
                          b.kind === 'ask' && b.card.id === event.card.id ? block : b,
                        )
                      : [...timeline, block],
                  };
                }),
              },
        );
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
              m.id === event.messageId
                ? {
                    ...m,
                    timeline: appendDelta(
                      m.timeline,
                      event.thinking ? 'thinking' : 'text',
                      event.delta,
                    ),
                    content: m.content + (event.thinking ? '' : event.delta),
                  }
                : m,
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
              return {
                ...m,
                toolCalls: nextCalls,
                timeline:
                  found || event.toolCall.actionId === 'agent__ask_user'
                    ? m.timeline
                    : [...(m.timeline ?? []), { kind: 'tool' as const, id: event.toolCall.id }],
              };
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
                ? {
                    ...m,
                    timeline: batchBlock(m.timeline, event.card, m.approvals?.at(-1)),
                    approvals: [...(m.approvals ?? []), event.card],
                  }
                : m,
            ),
          };
        });
        return;
      }
      if (event.kind === 'approval-updated') {
        refreshWorkspaceSnapshot();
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
                      a.token === event.card.token ? event.card : a,
                    ),
                  }
                : m,
            ),
          };
        });
        return;
      }
      if (event.kind === 'approval-resolved') {
        refreshWorkspaceSnapshot();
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
                ? {
                    ...m,
                    timeline: [...(m.timeline ?? []), { kind: 'ui' as const, id: event.card.id }],
                    uiCards: [...(m.uiCards ?? []), event.card],
                  }
                : m,
            ),
          };
        });
        return;
      }
      if (event.kind === 'citations-updated') {
        if (event.sessionId !== activeSessionIdRef.current) return;
        setActiveSession((prev) => {
          if (!prev || prev.id !== event.sessionId) return prev;
          return {
            ...prev,
            messages: prev.messages.map((m) =>
              m.id === event.messageId ? { ...m, citations: event.citations } : m,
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
        refreshWorkspaceSnapshot();
        if (event.sessionId === activeSessionIdRef.current) {
          void window.desktop.agent
            .getSession(event.sessionId)
            .then(setActiveSession)
            .catch(() => {});
        }
        void window.desktop.agent
          .listSessions(sessionQuery)
          .then(setSessions)
          .catch(() => {});
      }
    });
    return unsub;
  }, [refreshStateAndSessions, refreshWorkspaceSnapshot, sessionQuery]);

  useEffect(() => {
    if (open) messagesEndRef.current?.scrollIntoView({ block: 'end' });
  }, [open, activeSession?.messages.length, streaming]);

  const enabledProviders = (agentState?.providers ?? []).filter((p) => p.enabled);
  const currentProviderId =
    activeSession?.providerId ?? agentState?.settings.defaultProviderId ?? null;
  const currentProvider = enabledProviders.find((p) => p.id === currentProviderId) ?? null;
  const currentModel =
    activeSession?.model ||
    agentState?.settings.defaultModel ||
    currentProvider?.defaultModel ||
    '';

  const commands =
    !hideCommands && /^\/[\w-]*$/.test(input)
      ? [...builtins, ...(agentState?.settings.commands ?? [])].filter((c) =>
          c.trigger.startsWith(input),
        )
      : [];
  const insertCommand = (c: SlashCommand) => {
    setInput(
      [c.template, c.scope ? '建议范围 ' + c.scope : '', c.tools ? '推荐工具 ' + c.tools : '']
        .filter(Boolean)
        .join('\n') + ' ',
    );
    setHideCommands(true);
  };
  const remote = !!currentProvider && isRemoteEndpointUrl(currentProvider.baseUrl);
  const noVision =
    files.some((f) => !!f.url) &&
    !capabilitiesFor(currentModel, currentProvider?.capabilities).vision;
  const sensitive = files.some((f) => f.sensitive);
  const filesRef = useRef(files);
  filesRef.current = files;
  useEffect(() => {
    const id = activeSession?.id;
    setFiles([]);
    setAllowSensitive(false);
    return () => {
      for (const f of filesRef.current) {
        if (f.url) URL.revokeObjectURL(f.url);
        if (id) void window.desktop.agent.removeAttachment(id, f.id).catch(() => {});
      }
    };
  }, [activeSession?.id]);
  useEffect(() => setAllowSensitive(false), [currentProviderId, currentModel]);
  async function attach(list: FileList | null) {
    const id = activeSession?.id;
    if (!id || !list || streaming) return;
    setAllowSensitive(false);
    try {
      for (const file of Array.from(list)) {
        if (file.size > 5242880 || filesRef.current.length >= 6)
          throw Error('单个文件最多 5 MB，每次最多 6 个。');
        const meta = await window.desktop.agent.attach(
          id,
          file.name,
          new Uint8Array(await file.arrayBuffer()),
        );
        if (activeSessionIdRef.current !== id) {
          await window.desktop.agent.removeAttachment(id, meta.id);
          continue;
        }
        const url = meta.mime.startsWith('image/') ? URL.createObjectURL(file) : undefined;
        setFiles((prev) => [...prev, { ...meta, url }]);
      }
    } catch (e) {
      setError(cleanIpcError(e));
    }
  }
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

  const excludedSystems = new Set(agentState?.settings.excludedSystemIds ?? []);
  const excludedDocs = new Set(agentState?.settings.excludedDocumentIds ?? []);
  const docById = new Map((workspaceSnapshot?.documents ?? []).map((d) => [d.id, d]));
  const spaces = workspaceSnapshot?.knowledgeSpaces ?? [];
  const permissions = agentState?.settings.authorizedSpaces ?? {};
  const noteOptions = writableTargets(spaces, permissions).map((t) => ({
    value: JSON.stringify(t),
    label: spaces.find((s) => s.id === t.spaceId)?.name + ' / ' + (t.directory || '根目录'),
    target: t,
  }));
  const available = new Set(
    spaces
      .filter(
        (s) =>
          s.ready &&
          Object.hasOwn(permissions, s.id) &&
          agentState?.settings.capabilities.documentsRead,
      )
      .map((s) => s.id),
  );
  const taskSystemById = new Map((workspaceSnapshot?.tasks ?? []).map((t) => [t.id, t.systemId]));

  const isContextExcluded = (c: AgentPageContext) => {
    if (c.kind === 'system') return excludedSystems.has(c.id);
    if (c.kind === 'space' || c.kind === 'directory') {
      const { spaceId, directory } = spaceContext(c.id);
      return (
        !available.has(spaceId) ||
        (c.kind === 'directory' && !directoryAllowed(permissions, spaceId, directory))
      );
    }
    if (c.kind === 'document') {
      const doc = docById.get(c.id);
      if (
        excludedDocs.has(c.id) ||
        !doc?.spaceId ||
        !available.has(doc.spaceId) ||
        !doc.relativePath ||
        doc.missingAt ||
        doc.deletedAt !== null ||
        doc.sensitivityStatus === 'pending-review' ||
        !directoryAllowed(permissions, doc.spaceId, directoryOf(doc.relativePath))
      )
        return true;
      const sysId = doc.systemId;
      return Boolean(sysId && excludedSystems.has(sysId));
    }
    const sysId = taskSystemById.get(c.id);
    return Boolean(sysId && excludedSystems.has(sysId));
  };

  // Filter mountedContexts against current exclusions (including owning system exclusions)
  const safeMountedContexts = mountedContexts.filter((c) => !isContextExcluded(c));

  // Build searchable candidates for `@` mount picker
  const mountCandidates: AgentPageContext[] = (() => {
    if (!workspaceSnapshot) return [];
    const q = mountQuery.trim().normalize('NFKC').toLowerCase();
    const out: AgentPageContext[] = [];
    for (const s of workspaceSnapshot.systems) {
      if (excludedSystems.has(s.id)) continue;
      if (q && !s.name.normalize('NFKC').toLowerCase().includes(q)) continue;
      out.push({ kind: 'system', id: s.id, title: s.name });
    }
    for (const s of spaces) {
      if (!available.has(s.id)) continue;
      if (!q || s.name.normalize('NFKC').toLowerCase().includes(q))
        out.push({ kind: 'space', id: s.id, title: s.name });
      for (const dir of s.directories) {
        const title = s.name + ' / ' + dir;
        if (
          directoryAllowed(permissions, s.id, dir) &&
          (!q || title.normalize('NFKC').toLowerCase().includes(q))
        )
          out.push({ kind: 'directory', id: s.id + '/' + dir, title: title.slice(0, 500) });
      }
    }
    for (const d of workspaceSnapshot.documents) {
      if (d.deletedAt !== null) continue;
      if (isContextExcluded({ kind: 'document', id: d.id, title: d.title })) continue;
      const title = d.title || '未命名文档';
      if (q && !title.normalize('NFKC').toLowerCase().includes(q)) continue;
      out.push({ kind: 'document', id: d.id, title });
    }
    for (const t of workspaceSnapshot.tasks) {
      if (t.deletedAt !== null) continue;
      if (t.systemId && excludedSystems.has(t.systemId)) continue;
      if (q && !t.title.normalize('NFKC').toLowerCase().includes(q)) continue;
      out.push({ kind: 'task', id: t.id, title: t.title });
    }
    return out.slice(0, 40);
  })();

  function toggleMountedContext(item: AgentPageContext, stripTrailingAt = false) {
    setMountedContexts((prev) => {
      const exists = prev.some((p) => p.kind === item.kind && p.id === item.id);
      if (exists) return prev.filter((p) => !(p.kind === item.kind && p.id === item.id));
      if (prev.length >= 20) return prev;
      return [...prev, item];
    });
    if (stripTrailingAt) {
      setInput((prev) => prev.replace(/(^|\s)@[^\s@]{0,24}$/, '$1'));
      if (mountPickerFromAtRef.current) {
        mountPickerFromAtRef.current = false;
        setShowMountPicker(false);
      }
    }
  }

  // Never show or attach a pageContext that is marked excluded (directly or via owning system)!
  const live = useLiveTool();
  const [omitTool, setOmitTool] = useState(false);
  useEffect(() => setOmitTool(false), [live?.toolId]);
  const visiblePageContext = pageContext && !isContextExcluded(pageContext) ? pageContext : null;

  const vaultLockedForChat =
    vault.status.mode === 'password' &&
    !vault.status.unlocked &&
    Boolean(currentProvider?.hasApiKey);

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

  async function submitMessage(
    text: string,
    overrides?: {
      mounted?: AgentPageContext[];
      locked?: boolean;
      targetSession?: AgentSession;
      skipConsentCheck?: boolean;
    },
  ) {
    const targetSess = overrides?.targetSession ?? activeSession;
    if (!targetSess || streaming || !text.trim()) return;
    if (files.length && overrides?.mounted) {
      setError('请先处理输入框中的临时附件。');
      return;
    }
    if (noVision || (sensitive && remote && !allowSensitive)) {
      setError(noVision ? '请切换视觉模型或移除图片。' : '请先确认敏感附件外发。');
      return;
    }
    if (overrides?.mounted?.some(isContextExcluded)) {
      setError('所选资料未授权、已失联或待审核，请检查空间权限与文件状态。');
      return;
    }
    if (
      !overrides?.skipConsentCheck &&
      currentProvider &&
      isRemoteEndpointUrl(currentProvider.baseUrl) &&
      !currentProvider.cloudConsentAt
    ) {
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
    if (
      !overrides?.mounted &&
      mountedContexts.length &&
      scopeLocked &&
      !safeMountedContexts.length
    ) {
      setError('挂载范围已不可用，请重新选择。');
      return;
    }
    const effectiveMounted = overrides?.mounted ?? safeMountedContexts;
    const effectiveLocked =
      overrides?.locked !== undefined
        ? overrides.locked
        : effectiveMounted.length > 0
          ? scopeLocked
          : false;
    setError('');
    setInput('');
    setStreaming(true);
    try {
      const updated = await window.desktop.agent.sendMessage({
        sessionId: targetSess.id,
        attachmentIds: files.map((f) => f.id),
        allowSensitive,
        content: text,
        toolContext:
          live && !omitTool && !effectiveMounted.length
            ? { toolId: live.toolId, title: live.title, data: live.data }
            : undefined,
        pageContext: effectiveMounted.length ? null : attachContext ? visiblePageContext : null,
        mountedContexts: effectiveMounted.length ? effectiveMounted : undefined,
        scopeLocked: effectiveMounted.length ? effectiveLocked : false,
      });
      for (const f of files) if (f.url) URL.revokeObjectURL(f.url);
      setFiles([]);
      setAllowSensitive(false);
      setActiveSession(updated);
      setSessions(await window.desktop.agent.listSessions(sessionQuery));
    } catch (cause) {
      setInput(text);
      setError(cleanIpcError(cause));
    } finally {
      setStreaming(false);
    }
  }

  // Handle incoming launch requests from business modules (Documents, Ledger, Tasks, Review)
  useEffect(() => {
    if (!open || !launchRequest || launchRequest.id === handledLaunchIdRef.current) return;
    if (!activeSession && !launchRequest.openAudit) return;
    handledLaunchIdRef.current = launchRequest.id;
    onLaunchHandled?.(launchRequest.id);

    if (launchRequest.openAudit) {
      setShowSessions(false);
      setShowAudit(true);
      refreshWorkspaceSnapshot();
      return;
    }
    setShowAudit(false);
    setShowSessions(false);
    const nextMounted = launchRequest.mountedContexts ?? [];
    setMountedContexts(nextMounted);
    setScopeLocked(Boolean(launchRequest.scopeLocked && nextMounted.length > 0));
    if (launchRequest.prompt) {
      if (launchRequest.autoSend && enabledProviders.length && !streaming) {
        void submitMessage(launchRequest.prompt, {
          mounted: nextMounted,
          locked: Boolean(launchRequest.scopeLocked && nextMounted.length > 0),
        });
      } else {
        setInput(launchRequest.prompt);
      }
    }
  }, [
    open,
    launchRequest,
    activeSession,
    enabledProviders.length,
    streaming,
    refreshWorkspaceSnapshot,
  ]);

  if (!open) return null;
  if (reviewPanel.dedicated)
    return (
      <aside className="agent-panel" aria-label="工作台 Agent 导入纠偏">
        <header className="agent-panel-header">
          <div className="agent-panel-title">
            <RobotIcon size={18} />
            导入纠偏
          </div>
          <Button size="small" onClick={() => reviewPanel.switchMode(false)}>
            普通对话
          </Button>
          <Button size="small" onClick={onClose}>
            返回校对
          </Button>
        </header>
        <div className="import-chat" ref={reviewPanel.attach} />
      </aside>
    );

  async function handleCaptureConversation() {
    if (!activeSession || streaming || !activeSession.messages.length) return;
    const prompt = [
      '请将我们本次对话中已经确认的分析结论、处理步骤与注意事项沉淀为可复用的原生笔记：',
      '1. 综合所选 PDF、演示文稿、表格、Word 和笔记中能核验的内容，保留来源与定位信息。调用 host.documents.create 新建 Markdown 笔记，我会在审批时选择空间和目录。',
      '2. 若适合挂接到对应服务或部署节点，请顺带提议建立文档引用（host.ledger.link-document）。',
      '3. 严禁写入任何受保护凭据明文；所有写入均通过待确认卡片交由我审阅确认。',
    ].join('\n');
    await submitMessage(prompt);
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
      await window.desktop.agent.respondApproval(
        token,
        approved,
        approved ? targets[token] : undefined,
        approved ? edits[token]?.input : undefined,
      );
      setTargets((prev) => {
        const next = { ...prev };
        delete next[token];
        return next;
      });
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

  async function handleOpenCitation(citation: AgentVerifiedCitation, section?: string) {
    try {
      if (citation.kind === 'document') {
        await onNavigate({
          module: 'documents',
          objectId: citation.objectId,
          locator: citation.locator,
          ...(section && (!citation.locator || citation.locator.type === 'heading')
            ? { heading: section }
            : {}),
        });
      } else if (citation.kind === 'system') {
        await onNavigate({ module: 'ledger', objectId: citation.objectId });
      } else {
        await onNavigate({ module: 'tasks', objectId: citation.objectId });
      }
      if (window.innerWidth <= 960) onClose();
    } catch (cause) {
      setError(cleanIpcError(cause));
    }
  }

  const lastMessage = activeSession?.messages.at(-1);
  const canContinue = !streaming && lastMessage?.status === 'paused_max_steps';

  return (
    <aside
      className="agent-panel"
      data-wide={wide}
      style={{ '--chat-width': wide ? 'min(76vw, 1160px)' : width + 'px' } as React.CSSProperties}
      aria-label="工作台 Agent 对话面板"
    >
      <div
        className="agent-resizer"
        role="separator"
        aria-label="调整对话宽度"
        aria-orientation="vertical"
        tabIndex={0}
        onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(window.innerWidth - e.clientX);
        }}
        onKeyDown={(e) => {
          if (['ArrowLeft', 'ArrowRight'].includes(e.key))
            resize(width + (e.key === 'ArrowLeft' ? 24 : -24));
        }}
      />
      {asked?.kind === 'ask' && (
        <AskDialog
          key={askId}
          card={asked.card}
          drafts={answers[askId] ?? []}
          setDrafts={(v) => setAnswers((prev) => ({ ...prev, [askId]: v }))}
          close={() => setAskId('')}
        />
      )}
      {retry && (
        <Dialog title="编辑并重新发送" onClose={() => setRetry(undefined)}>
          <p>将从这条消息重新生成，后续对话会被截断。</p>
          {retry.sensitive && remote && (
            <label>
              <input
                type="checkbox"
                checked={!!retry.allow}
                onChange={(e) => setRetry({ ...retry, allow: e.target.checked })}
              />
              允许本次向云端重发含疑似凭据的原附件
            </label>
          )}
          {retry.writes && (
            <p role="alert">已写入工作台的台账、任务或文档改动会保留且不会自动回滚。</p>
          )}
          <Input.TextArea
            aria-label="修改后的消息"
            rows={5}
            value={retry.text}
            onChange={(e) => setRetry({ ...retry, text: e.target.value })}
          />
          <Button
            type="primary"
            disabled={
              !retry.text.trim() || streaming || !!(retry.sensitive && remote && !retry.allow)
            }
            onClick={async () => {
              if (!activeSession) return;
              if (retry.sensitive && remote && !retry.allow) return;
              setRetry(undefined);
              setStreaming(true);
              try {
                setActiveSession(
                  await window.desktop.agent.retryMessage(
                    activeSession.id,
                    retry.id,
                    retry.text,
                    retry.writes,
                    retry.allow,
                  ),
                );
              } catch (e) {
                setError(cleanIpcError(e));
              } finally {
                setStreaming(false);
              }
            }}
          >
            确认重发
          </Button>
        </Dialog>
      )}
      <header className="agent-panel-header">
        <div className="agent-panel-title">
          <RobotIcon size={18} />
          <span>{activeSession?.title || '工作台 Agent'}</span>
        </div>
        {reviewPanel.id && (
          <Button size="small" onClick={reviewPanel.show}>
            导入纠偏
          </Button>
        )}
        <Button
          type="text"
          size="small"
          className="agent-wide"
          aria-pressed={wide}
          onClick={() => setWide(!wide)}
        >
          {wide ? '还原' : '宽屏'}
        </Button>
        <Tooltip title="知识库体检">
          <Button
            type={showAudit ? 'primary' : 'text'}
            size="small"
            aria-label="打开知识库体检"
            aria-expanded={showAudit}
            icon={<HeartbeatIcon size={16} />}
            onClick={() => {
              setShowSessions(false);
              setShowAudit((v) => {
                if (!v) refreshWorkspaceSnapshot();
                return !v;
              });
            }}
          />
        </Tooltip>
        <Tooltip title="沉淀本次对话为笔记">
          <Button
            type="text"
            size="small"
            aria-label="沉淀本次对话"
            disabled={streaming || !activeSession?.messages.length || !enabledProviders.length}
            icon={<BookmarkSimpleIcon size={16} />}
            onClick={() => void handleCaptureConversation()}
          />
        </Tooltip>
        <Tooltip title="历史会话">
          <Button
            type={showSessions ? 'primary' : 'text'}
            size="small"
            aria-label="切换历史会话列表"
            aria-expanded={showSessions}
            icon={<ClockCounterClockwiseIcon size={16} />}
            onClick={() => {
              setShowAudit(false);
              setShowSessions((v) => !v);
            }}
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

      {agentState?.indexStatus.needsVectorRebuild && (
        <div className="agent-panel-subbar" role="status">
          <span style={{ fontSize: 12, flex: 1 }}>
            {agentState.indexStatus.rebuildReason ??
              '索引分块结构已升级，点击一键重算向量（重算前自动使用关键词检索）。'}
          </span>
          <Button
            size="small"
            type="primary"
            disabled={streaming || agentState.indexStatus.state === 'indexing'}
            onClick={async () => {
              try {
                if (vault.status.mode === 'password' && !vault.status.unlocked) {
                  const ok = await vault.ensureUnlocked();
                  if (!ok) return;
                }
                await window.desktop.agent.rebuildIndex();
              } catch (cause) {
                setError(cleanIpcError(cause));
              }
            }}
          >
            一键重算向量
          </Button>
        </div>
      )}

      {showAudit && (
        <AgentAuditDrawer
          snapshot={workspaceSnapshot}
          canRead={(target) => !isContextExcluded(target)}
          excludedSystemIds={agentState?.settings.excludedSystemIds ?? []}
          excludedDocumentIds={agentState?.settings.excludedDocumentIds ?? []}
          disabled={streaming || !enabledProviders.length}
          onClose={() => setShowAudit(false)}
          onOpenTarget={(target) => {
            if (target.kind === 'directory' || target.kind === 'space') return;
            void handleOpenCitation({
              refKey: '0',
              kind: target.kind,
              objectId: target.id,
              title: target.title,
            });
          }}
          onLaunchDeepAudit={(targets, prompt) => {
            setShowAudit(false);
            setMountedContexts(targets);
            setScopeLocked(false);
            void submitMessage(prompt, { mounted: targets, locked: false });
          }}
          onLaunchTaskCapture={(task, prompt) => {
            setShowAudit(false);
            setMountedContexts([task]);
            setScopeLocked(false);
            void submitMessage(prompt, { mounted: [task], locked: false });
          }}
        />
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
              可以检索知识文档、查询台账非凭据详情与操作指引，调用已授权内置与外部工具，并在你确认后创建任务或笔记。
            </p>
          </div>
        ) : (
          activeSession.messages.map((msg, index) => (
            <article key={msg.id} className={`agent-msg ${msg.role}`}>
              {msg.mountedContexts && msg.mountedContexts.length > 0 ? (
                <div className="agent-msg-context-tags">
                  {msg.mountedContexts.map((c) => (
                    <span key={`${c.kind}:${c.id}`} className="agent-msg-context-tag">
                      @{scopeLabel(c.kind)}·{c.title}
                    </span>
                  ))}
                  <span className={`agent-scope-tag ${msg.scopeLocked ? 'locked' : ''}`}>
                    {msg.scopeLocked ? '仅限所选' : '优先聚焦'}
                  </span>
                </div>
              ) : (
                msg.pageContext && (
                  <span className="agent-msg-context-tag">附带背景：{msg.pageContext.title}</span>
                )
              )}

              {msg.attachments?.map((a) => (
                <small key={a.id}>
                  {a.name} · {a.size} B{a.sensitive ? ' · 敏感附件' : ''}
                </small>
              ))}
              {msg.usage && (
                <small>
                  本轮 {msg.usage.input + msg.usage.output} Tokens · 命中缓存 {msg.usage.cached} ·
                  上下文 {((100 * msg.usage.context) / msg.usage.window).toFixed(1)}%
                </small>
              )}
              {segments(msg).map((msg, part) => (
                <Fragment key={part}>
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
                    msg.approvals.length > 1 &&
                    msg.approvals.some((c) => c.status === 'pending') && (
                      <div className="agent-batch">
                        <strong>批量审批 · {msg.approvals.length} 项</strong>
                        <Button
                          type="primary"
                          size="small"
                          disabled={msg.approvals.some(
                            (c) =>
                              c.status === 'pending' &&
                              !unchecked[c.token] &&
                              !!edits[c.token]?.error,
                          )}
                          onClick={async () => {
                            for (const c of msg.approvals ?? [])
                              if (c.status === 'pending')
                                await handleApproval(c.token, !unchecked[c.token]);
                          }}
                        >
                          确认所选
                        </Button>
                        <small>未勾选项将被拒绝</small>
                      </div>
                    )}
                  {msg.approvals &&
                    msg.approvals
                      .map((c) =>
                        c.status === 'pending' ? { ...c, ...edits[c.token]?.preview } : c,
                      )
                      .map((card) => (
                        <div
                          key={card.token}
                          className={`agent-approval-card ${card.status !== 'pending' ? 'resolved' : ''}`}
                          role="region"
                          aria-label={`待确认操作 ${card.title}`}
                        >
                          {card.status === 'pending' && (msg.approvals?.length ?? 0) > 1 && (
                            <label>
                              <input
                                type="checkbox"
                                checked={!unchecked[card.token]}
                                onChange={(e) =>
                                  setUnchecked({ ...unchecked, [card.token]: !e.target.checked })
                                }
                              />
                              选中此项
                            </label>
                          )}
                          <strong>确认{card.title}</strong>
                          {card.status === 'pending' && card.editable && (
                            <ApprovalEditor
                              card={card}
                              change={(edit) =>
                                setEdits((prev) => ({ ...prev, [card.token]: edit }))
                              }
                            />
                          )}
                          {card.editable && (
                            <details>
                              <summary>操作参数</summary>
                              <pre>
                                {JSON.stringify(edits[card.token]?.input ?? card.editable, null, 2)}
                              </pre>
                            </details>
                          )}
                          <div className="agent-approval-chain">
                            调用链：{card.chain.join(' → ')}
                          </div>
                          <div>
                            对象：{card.subject}
                            {card.noteExtension ? '.' + card.noteExtension : ''}
                          </div>
                          {card.noteTarget &&
                            (card.status === 'pending' ? (
                              <label>
                                保存到
                                <Select
                                  style={{ width: '100%' }}
                                  showSearch
                                  optionFilterProp="label"
                                  aria-label="选择新笔记的知识空间和目录"
                                  disabled={submittingApprovals.has(card.token)}
                                  value={JSON.stringify(targets[card.token] ?? card.noteTarget)}
                                  options={noteOptions}
                                  onChange={(value) => {
                                    const chosen = noteOptions.find((o) => o.value === value);
                                    if (chosen)
                                      setTargets((prev) => ({
                                        ...prev,
                                        [card.token]: chosen.target,
                                      }));
                                  }}
                                />
                              </label>
                            ) : (
                              <div>
                                保存到{' '}
                                {spaces.find((s) => s.id === card.noteTarget?.spaceId)?.name ??
                                  '未绑定空间'}{' '}
                                / {card.noteTarget.directory || '根目录'}
                              </div>
                            ))}
                          {card.system && <div>所属系统：{card.system}</div>}
                          {card.diffLines && card.diffLines.length > 0 ? (
                            <div
                              className="agent-diff-preview"
                              role="region"
                              aria-label="修订差异预览"
                            >
                              {card.diffLines.map((line, lineIdx) => (
                                <div key={lineIdx} className={`agent-diff-line ${line.kind}`}>
                                  <span className="agent-diff-sign" aria-hidden="true">
                                    {line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}
                                  </span>
                                  <span className="agent-diff-text">{line.text || ' '}</span>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <pre className="agent-approval-preview">{card.inputPreview}</pre>
                          )}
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
                                disabled={
                                  submittingApprovals.has(card.token) || !!edits[card.token]?.error
                                }
                                icon={<CheckIcon size={14} />}
                                onClick={() => void handleApproval(card.token, true)}
                              >
                                确认执行
                              </Button>
                            </div>
                          ) : (
                            <div className="agent-approval-resolved-bar">
                              {card.ledgerUndo === 'available' && (
                                <Button
                                  size="small"
                                  onClick={() =>
                                    void window.desktop.agent
                                      .undoLedger(activeSession.id, card.token)
                                      .then(setActiveSession)
                                      .catch((e) => setError(cleanIpcError(e)))
                                  }
                                >
                                  撤销此次变更
                                </Button>
                              )}
                              {card.ledgerUndo === 'undone' && <small>变更已撤销</small>}
                              {card.status === 'approved' && card.error ? (
                                <small className="error-text">执行失败：{card.error}</small>
                              ) : (
                                <small>
                                  {card.status === 'approved'
                                    ? card.undo?.status === 'undone'
                                      ? '已确认执行 · 已撤销此次修订'
                                      : '已确认执行'
                                    : `已拒绝${card.error ? `：${card.error}` : ''}`}
                                </small>
                              )}
                              {card.status === 'approved' &&
                                !card.error &&
                                card.undo?.status === 'available' && (
                                  <Button
                                    size="small"
                                    disabled={submittingApprovals.has(card.token)}
                                    icon={<ArrowCounterClockwiseIcon size={13} />}
                                    onClick={async () => {
                                      if (!activeSession) return;
                                      setSubmittingApprovals((prev) =>
                                        new Set(prev).add(card.token),
                                      );
                                      setError('');
                                      try {
                                        const updated =
                                          await window.desktop.agent.undoDocumentPatch(
                                            activeSession.id,
                                            card.token,
                                          );
                                        setActiveSession(updated);
                                      } catch (cause) {
                                        setError(cleanIpcError(cause));
                                      } finally {
                                        setSubmittingApprovals((prev) => {
                                          const next = new Set(prev);
                                          next.delete(card.token);
                                          return next;
                                        });
                                      }
                                    }}
                                  >
                                    撤销此次修订
                                  </Button>
                                )}
                            </div>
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
                                const res = await window.desktop.agent.activateUiCard(
                                  activeSession.id,
                                  card.id,
                                  live?.apply ? live.toolId : undefined,
                                );
                                if (res.reviewSystemId)
                                  await onNavigate({
                                    module: 'ledger',
                                    objectId: res.reviewSystemId,
                                    section: 'knowledge-import',
                                  });
                                if (res.apply) live?.apply?.(res.apply);
                                if (window.innerWidth <= 960) onClose();
                              } catch (cause) {
                                setError(cleanIpcError(cause));
                              }
                            }}
                          >
                            {card.actionId === 'host.ledger.draft'
                              ? '打开校对台'
                              : live?.apply &&
                                  card.destination.module === 'tools' &&
                                  card.destination.objectId === live.toolId
                                ? '应用到当前工具'
                                : '打开界面'}
                          </Button>
                        </div>
                      </div>
                    ))}

                  {msg.timeline?.map((b, i) =>
                    b.kind === 'ask' ? (
                      <AskBlock key={b.card.id} card={b.card} open={() => setAskId(b.card.id)} />
                    ) : b.kind === 'thinking' ? (
                      <details key={i} className="agent-thought">
                        <summary>思考过程</summary>
                        <div style={{ whiteSpace: 'pre-wrap' }}>{b.text}</div>
                      </details>
                    ) : null,
                  )}
                  {(msg.content || msg.status === 'streaming') && (
                    <div className="agent-msg-bubble">
                      {msg.content ? (
                        <AgentMarkdown
                          text={msg.content}
                          citations={msg.citations ?? []}
                          onOpenCitation={(cit, section) => void handleOpenCitation(cit, section)}
                          onError={setError}
                        />
                      ) : (
                        <span>正在思考…</span>
                      )}
                    </div>
                  )}
                </Fragment>
              ))}
              {!streaming && (
                <Button
                  type="text"
                  size="small"
                  onClick={() => {
                    const origin = activeSession.messages
                      .slice(0, index + 1)
                      .reverse()
                      .find((m) => m.role === 'user');
                    if (origin)
                      setRetry({
                        id: origin.id,
                        text: origin.content,
                        sensitive: origin.attachments?.some((a) => a.sensitive),
                        writes: activeSession.messages
                          .slice(activeSession.messages.indexOf(origin))
                          .some((m) =>
                            m.approvals?.some((c) => c.status === 'approved' && !c.error),
                          ),
                      });
                  }}
                >
                  {msg.role === 'user' ? '编辑重发' : '重试回复'}
                </Button>
              )}
              {msg.role === 'assistant' && msg.citations && msg.citations.length > 0 && (
                <AgentSourcesDrawer
                  citations={msg.citations}
                  disabled={streaming || !enabledProviders.length}
                  onOpenCitation={(cit, section) => void handleOpenCitation(cit, section)}
                  canPatch={(cit) => {
                    const doc = docById.get(cit.objectId);
                    return (
                      doc?.mediaKind === 'note' &&
                      spaces.some((s) => s.id === doc.spaceId && s.accessMode === 'read-write') &&
                      !isContextExcluded({ kind: 'document', id: doc.id, title: doc.title })
                    );
                  }}
                  onProposePatch={(cit) => {
                    const ctx: AgentPageContext = {
                      kind: cit.kind,
                      id: cit.objectId,
                      title: cit.title,
                    };
                    setMountedContexts([ctx]);
                    setScopeLocked(false);
                    void submitMessage(
                      `请结合刚才发现的问题，读取知识文档「${cit.title}」的对应章节，使用 host.documents.patch 提交一份受控局部修订建议（以行级 Diff 审批卡片交由我确认，不要修改其他无关内容或破坏本地图片）。`,
                      { mounted: [ctx], locked: false },
                    );
                  }}
                  onProposeCheckTask={(cit) => {
                    const ctx: AgentPageContext = {
                      kind: cit.kind,
                      id: cit.objectId,
                      title: cit.title,
                    };
                    setMountedContexts([ctx]);
                    setScopeLocked(false);
                    void submitMessage(
                      `请围绕「${cit.title}」刚才提到的风险与待核实事项，使用 host.tasks.create 发起一条清晰的核查任务（含核查清单与关联上下文），以待确认卡片交由我确认。`,
                      { mounted: [ctx], locked: false },
                    );
                  }}
                />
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

      <footer
        className="agent-composer"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          void attach(e.dataTransfer.files);
        }}
      >
        <input
          hidden
          type="file"
          multiple
          ref={filePicker}
          aria-label="选择临时附件"
          onChange={(e) => {
            void attach(e.target.files);
            e.target.value = '';
          }}
        />
        {!!files.length && (
          <div className="agent-files">
            {files.map((f) => (
              <div key={f.id}>
                {f.url && <img src={f.url} alt={f.name} />}
                <details>
                  <summary>
                    {f.name} · {Math.ceil(f.size / 1024)} KB
                  </summary>
                  {f.preview && <pre>{f.preview}</pre>}
                </details>
                <Button
                  size="small"
                  disabled={streaming}
                  onClick={async () => {
                    try {
                      await window.desktop.agent.removeAttachment(activeSession!.id, f.id);
                      if (f.url) URL.revokeObjectURL(f.url);
                      setFiles((prev) => prev.filter((v) => v !== f));
                      setAllowSensitive(false);
                    } catch (e) {
                      setError(cleanIpcError(e));
                    }
                  }}
                >
                  移除
                </Button>
              </div>
            ))}
            {sensitive && (
              <div role="alert" className="error-text">
                附件疑似含有敏感凭据。
                {remote && (
                  <label>
                    <input
                      type="checkbox"
                      checked={allowSensitive}
                      onChange={(e) => setAllowSensitive(e.target.checked)}
                    />
                    允许本次发送至云端
                  </label>
                )}
              </div>
            )}
            {noVision && <div role="alert">当前模型不支持视觉，请切换模型或移除图片。</div>}
          </div>
        )}
        {showMountPicker && (
          <div className="agent-mount-picker" role="region" aria-label="选择挂载上下文">
            <div className="agent-mount-picker-head">
              <Input
                size="small"
                autoFocus
                aria-label="搜索空间、目录、系统、知识文档或工作任务"
                placeholder="搜索空间、目录、系统、文档或任务…"
                value={mountQuery}
                onChange={(e) => setMountQuery(e.target.value)}
              />
              <Button
                type="text"
                size="small"
                aria-label="关闭挂载选择器"
                icon={<XIcon size={14} />}
                onClick={() => setShowMountPicker(false)}
              />
            </div>
            <div className="agent-mount-picker-list" role="listbox" aria-multiselectable="true">
              {!mountCandidates.length ? (
                <small className="agent-composer-hint">无匹配的可挂载对象。</small>
              ) : (
                mountCandidates.map((item) => {
                  const selected = safeMountedContexts.some(
                    (c) => c.kind === item.kind && c.id === item.id,
                  );
                  const kindTag = scopeLabel(item.kind);
                  return (
                    <button
                      key={`${item.kind}:${item.id}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={`agent-mount-option ${selected ? 'selected' : ''}`}
                      onClick={() => toggleMountedContext(item, true)}
                    >
                      <span className="agent-mount-kind">{kindTag}</span>
                      <span className="agent-mount-title">{item.title}</span>
                      {selected && <CheckIcon size={13} />}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {safeMountedContexts.length > 0 ? (
          <div className="agent-mounted-bar" role="status">
            <div className="agent-mounted-pills">
              {safeMountedContexts.map((c) => (
                <span key={`${c.kind}:${c.id}`} className="agent-mounted-chip">
                  <span>
                    {scopeLabel(c.kind)} · {c.title}
                  </span>
                  <button
                    type="button"
                    aria-label={`移除挂载 ${c.title}`}
                    onClick={() => toggleMountedContext(c)}
                  >
                    <XIcon size={11} />
                  </button>
                </span>
              ))}
            </div>
            <Tooltip
              title={
                scopeLocked
                  ? '已锁定：主进程强制仅在所选对象内检索和读取'
                  : '优先聚焦：优先分析所选对象，必要时允许受控跨系统反查'
              }
            >
              <Button
                size="small"
                type={scopeLocked ? 'primary' : 'default'}
                aria-pressed={scopeLocked}
                aria-label={scopeLocked ? '切换为优先聚焦' : '切换为仅限所选锁定'}
                icon={scopeLocked ? <LockIcon size={13} /> : <LockOpenIcon size={13} />}
                onClick={() => setScopeLocked((v) => !v)}
              >
                {scopeLocked ? '仅限所选' : '优先聚焦'}
              </Button>
            </Tooltip>
          </div>
        ) : (
          <>
            {live && !mountedContexts.length && (
              <Button size="small" onClick={() => setOmitTool(!omitTool)}>
                {omitTool ? '附带工具背景 +' : '当前工具 · '}
                {live.title}
                {!omitTool && ' ×'}
              </Button>
            )}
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
          </>
        )}

        {!!commands.length && (
          <div role="listbox" aria-label="快捷指令" className="agent-commands">
            {commands.map((c, i) => (
              <button
                type="button"
                key={c.trigger}
                role="option"
                aria-selected={cursor === i}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertCommand(c)}
              >
                {c.trigger} · {c.name}
              </button>
            ))}
          </div>
        )}
        <Input.TextArea
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              e.preventDefault();
              void attach(e.clipboardData.files);
            }
          }}
          aria-label="输入给工作台 Agent 的消息"
          autoSize={{ minRows: 2, maxRows: 5 }}
          placeholder="询问知识库或台账，输入 @ 选择范围…"
          value={input}
          disabled={streaming}
          onChange={(e) => {
            const val = e.target.value;
            setInput(val);
            setHideCommands(false);
            setCursor(0);
            const atMatch = /(?:^|\s)@([^\s@]{0,24})$/.exec(val);
            if (atMatch) {
              if (!showMountPicker) refreshWorkspaceSnapshot();
              mountPickerFromAtRef.current = true;
              setMountQuery(atMatch[1]);
              setShowMountPicker(true);
            } else if (mountPickerFromAtRef.current) {
              mountPickerFromAtRef.current = false;
              setShowMountPicker(false);
            }
          }}
          onKeyDown={(e) => {
            if (
              commands.length &&
              !e.nativeEvent.isComposing &&
              ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)
            ) {
              e.preventDefault();
              e.stopPropagation();
              if (e.key === 'Escape') setHideCommands(true);
              else if (e.key === 'Tab' || e.key === 'Enter')
                insertCommand(commands[cursor] ?? commands[0]);
              else
                setCursor(
                  (cursor + (e.key === 'ArrowDown' ? 1 : -1) + commands.length) % commands.length,
                );
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submitMessage(input.trim());
            }
          }}
        />
        <div className="agent-composer-actions">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Button size="small" disabled={streaming} onClick={() => filePicker.current?.click()}>
              附件
            </Button>
            <Tooltip title="手动挂载系统、文档或任务（@）">
              <Button
                size="small"
                type={showMountPicker ? 'primary' : 'text'}
                aria-label="挂载上下文对象"
                aria-expanded={showMountPicker}
                disabled={streaming}
                icon={<AtIcon size={14} />}
                onClick={() => {
                  setMountQuery('');
                  mountPickerFromAtRef.current = false;
                  setShowMountPicker((v) => {
                    if (!v) refreshWorkspaceSnapshot();
                    return !v;
                  });
                }}
              >
                挂载
              </Button>
            </Tooltip>
            <span className="agent-composer-hint">Enter 发送 · Shift+Enter 换行</span>
          </div>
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
                disabled={
                  !input.trim() ||
                  !enabledProviders.length ||
                  noVision ||
                  (sensitive && remote && !allowSensitive)
                }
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
            读取的知识文档、台账非凭据详情与工具结果将发送给该服务（绝不包含受保护的密码、Token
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
                    await submitMessage(pendingText, { skipConsentCheck: true });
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
