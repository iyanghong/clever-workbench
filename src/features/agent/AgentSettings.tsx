import { LegacyImportBanner } from './LegacyImportBanner';
import { CommandSettings } from './Commands';
import { KnowledgeSettings } from './KnowledgeSettings';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, Checkbox, Input, InputNumber, Select, Switch, Tag } from 'antd';
import {
  ArrowClockwiseIcon,
  LockKeyOpenIcon,
  PauseIcon,
  PencilSimpleIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
  WrenchIcon,
} from '@phosphor-icons/react';
import {
  AGENT_PREFERENCE_CATEGORIES,
  isRemoteEndpointUrl,
  type AgentCapabilityKey,
  type AgentConventionItem,
  type AgentEmbeddingDraft,
  type AgentPreferenceCategory,
  type AgentPreferences,
  type AgentRerankerDraft,
  type AgentState,
  type ModelProvider,
  type ModelProviderDraft,
  type ModelProviderProtocol,
} from '../../agent-types';
import type { InstalledTool } from '../../marketplace-types';
import type { Snapshot } from '../../types';
import { Dialog } from '../../shared/Dialog';
import { cleanIpcError } from '../../shared/ipc-error';
import { useVault } from '../vault/VaultProvider';
import './agent.css';

import { capabilitiesFor, type ModelCapabilities } from '../../agent-v2';
const capabilityMeta: Array<{ key: AgentCapabilityKey; label: string; desc: string }> = [
  { key: 'documentsRead', label: '知识文档只读', desc: '允许搜索和分段读取已授权的知识文档' },
  {
    key: 'ledgerDetailRead',
    label: '台账非凭据详情',
    desc: '允许读取服务、部署、连接与账号用户名（不含凭据）',
  },
  { key: 'tasksRead', label: '工作任务只读', desc: '允许查询未删除的工作任务列表与混合检索片段' },
  { key: 'guidanceRead', label: '内置操作指引', desc: '允许查询随应用打包的功能操作指引' },
  {
    key: 'builtinTools',
    label: '内置纯前端工具',
    desc: '允许调用数据格式、配置对比、表格、文本、时间工具',
  },
  {
    key: 'ledgerWrite',
    label: '台账受控写入',
    desc: '允许单条非凭据变更与批量候选送审，每次都需要确认',
  },
  { key: 'hostWrite', label: '新建任务与文档', desc: '可指定任务时间与标签，逐次人工确认' },
  {
    key: 'hostEdit',
    label: '修订已有文档与追加进展',
    desc: '允许调整任务状态、时间、标签和归属，修订笔记、文档元数据与引用，逐次确认',
  },
];

const protocolLabels: Record<ModelProviderProtocol, string> = {
  'openai-compatible': 'OpenAI 兼容',
  anthropic: 'Anthropic Messages',
  ollama: '本机 Ollama',
};

export function AgentSettings() {
  const vault = useVault();
  const [state, setState] = useState<AgentState | null>(null);
  const [installedTools, setInstalledTools] = useState<InstalledTool[]>([]);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');

  // Provider dialog & delete confirmation state
  const [editingProvider, setEditingProvider] = useState<
    (ModelProviderDraft & { modelsText: string; hasExistingKey?: boolean }) | null
  >(null);
  const [deletingProvider, setDeletingProvider] = useState<ModelProvider | null>(null);
  const [client, setClient] = useState<import('../../agent-v2').McpClient>();
  const [providerDialogError, setProviderDialogError] = useState('');
  const [providerTesting, setProviderTesting] = useState(false);
  const [providerTestResult, setProviderTestResult] = useState('');

  // Embedding form state
  const [embedDraft, setEmbedDraft] = useState<AgentEmbeddingDraft>({
    enabled: false,
    source: 'provider',
    providerId: null,
    baseUrl: '',
    model: '',
    apiKey: '',
    confirmCloudConsent: false,
  });
  const [embedTesting, setEmbedTesting] = useState(false);

  // Reranker form state
  const [rerankDraft, setRerankDraft] = useState<AgentRerankerDraft>({
    enabled: false,
    source: 'provider',
    providerId: null,
    baseUrl: '',
    model: '',
    apiKey: '',
    confirmCloudConsent: false,
  });
  const [rerankTesting, setRerankTesting] = useState(false);

  // Work preferences form state
  const [prefsDraft, setPrefsDraft] = useState<AgentPreferences>({
    guidelines: '',
    conventions: [],
  });
  const prefsDirtyRef = useRef(false);
  const [newConvCategory, setNewConvCategory] = useState<AgentPreferenceCategory>('术语别名');
  const [newConvContent, setNewConvContent] = useState('');
  const [editingConvId, setEditingConvId] = useState<string | null>(null);
  const [editingConvCategory, setEditingConvCategory] =
    useState<AgentPreferenceCategory>('术语别名');
  const [editingConvContent, setEditingConvContent] = useState('');

  const load = useCallback(async () => {
    try {
      const [agentState, marketState, snap] = await Promise.all([
        window.desktop.agent.state(),
        window.desktop.marketplace.state(),
        window.desktop.snapshot(),
      ]);
      setState(agentState);
      setInstalledTools(marketState.installed);
      setSnapshot(snap);
      const emb = agentState.settings.embedding;
      setEmbedDraft((prev) => ({
        ...prev,
        enabled: emb.enabled,
        source: emb.source,
        providerId: emb.providerId,
        baseUrl: emb.baseUrl,
        model: emb.model,
        apiKey: '',
        clearApiKey: false,
        confirmCloudConsent: Boolean(emb.cloudConsentAt),
      }));
      const rr = agentState.settings.reranker;
      setRerankDraft((prev) => ({
        ...prev,
        enabled: rr.enabled,
        source: rr.source,
        providerId: rr.providerId,
        baseUrl: rr.baseUrl,
        model: rr.model,
        apiKey: '',
        clearApiKey: false,
        confirmCloudConsent: Boolean(rr.cloudConsentAt),
      }));
      setPrefsDraft((prev) =>
        prefsDirtyRef.current
          ? { ...prev, conventions: agentState.settings.preferences.conventions }
          : agentState.settings.preferences,
      );
    } catch (cause) {
      setError(cleanIpcError(cause));
    }
  }, []);

  useEffect(() => {
    void load();
    const unsubAgent = window.desktop.agent.onEvent((event) => {
      if (event.kind === 'state-changed') void load();
      if (event.kind === 'index-changed') {
        setState((prev) => (prev ? { ...prev, indexStatus: event.status } : prev));
      }
    });
    // Clear any in-memory API key drafts immediately on Vault lock.
    const unsubVault = window.desktop.onVaultStatus((status) => {
      if (!status.unlocked) {
        setEditingProvider((prev) => (prev ? { ...prev, apiKey: '' } : prev));
        setEmbedDraft((prev) => ({ ...prev, apiKey: '' }));
        setRerankDraft((prev) => ({ ...prev, apiKey: '' }));
      }
    });
    return () => {
      unsubAgent();
      unsubVault();
    };
  }, [load]);

  function openNewProvider() {
    setProviderDialogError('');
    setProviderTestResult('');
    setEditingProvider({
      name: '',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-4.1-mini'],
      modelsText: 'gpt-4.1-mini',
      defaultModel: 'gpt-4.1-mini',
      contextWindow: 64000,
      enabled: true,
      apiKey: '',
      clearApiKey: false,
      confirmCloudConsent: false,
      hasExistingKey: false,
    });
  }

  function openEditProvider(provider: ModelProvider) {
    setProviderDialogError('');
    setProviderTestResult('');
    setEditingProvider({
      id: provider.id,
      name: provider.name,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      models: provider.models,
      capabilities: provider.capabilities,
      modelsText: provider.models.join('\n'),
      defaultModel: provider.defaultModel,
      contextWindow: provider.contextWindow,
      enabled: provider.enabled,
      apiKey: '',
      clearApiKey: false,
      confirmCloudConsent: Boolean(provider.cloudConsentAt),
      hasExistingKey: provider.hasApiKey,
    });
  }

  function parseProviderDraft(): ModelProviderDraft {
    if (!editingProvider) throw new Error('无效配置。');
    const models = editingProvider.modelsText
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const defaultModel = models.includes(editingProvider.defaultModel)
      ? editingProvider.defaultModel
      : (models[0] ?? '');
    return {
      capabilities: Object.fromEntries(
        Object.entries(editingProvider.capabilities ?? {}).filter(([id]) => models.includes(id)),
      ),
      id: editingProvider.id,
      name: editingProvider.name.trim(),
      protocol: editingProvider.protocol,
      baseUrl: editingProvider.baseUrl.trim(),
      models,
      defaultModel,
      contextWindow: editingProvider.contextWindow,
      enabled: editingProvider.enabled,
      apiKey: editingProvider.apiKey?.trim() || undefined,
      clearApiKey: editingProvider.clearApiKey,
      confirmCloudConsent: editingProvider.confirmCloudConsent,
    };
  }

  async function ensureVaultIfNeeded(needsSecret: boolean): Promise<boolean> {
    if (!needsSecret) return true;
    if (vault.status.unlocked) return true;
    return vault.ensureUnlocked();
  }

  async function saveProvider() {
    setProviderDialogError('');
    try {
      const draft = parseProviderDraft();
      if (!(await ensureVaultIfNeeded(Boolean(draft.apiKey)))) return;
      setBusy('正在保存模型服务…');
      await window.desktop.agent.saveProvider(draft);
      setEditingProvider(null);
      setNotice('模型服务已保存。');
      await load();
    } catch (cause) {
      setProviderDialogError(cleanIpcError(cause));
    } finally {
      setBusy('');
    }
  }

  async function testProvider() {
    setProviderDialogError('');
    setProviderTestResult('');
    try {
      const draft = parseProviderDraft();
      const usesStoredKey =
        !draft.apiKey && !draft.clearApiKey && Boolean(editingProvider?.hasExistingKey);
      if (!(await ensureVaultIfNeeded(usesStoredKey))) return;
      setProviderTesting(true);
      const res = await window.desktop.agent.testProvider(draft);
      setProviderTestResult(`连接成功（${res.latencyMs} ms）：${res.replyPreview}`);
    } catch (cause) {
      setProviderDialogError(cleanIpcError(cause));
    } finally {
      setProviderTesting(false);
    }
  }

  async function runAction(label: string, fn: () => Promise<void>, okMessage?: string) {
    setError('');
    setNotice('');
    setBusy(label);
    try {
      await fn();
      if (okMessage) setNotice(okMessage);
      await load();
    } catch (cause) {
      setError(cleanIpcError(cause));
    } finally {
      setBusy('');
    }
  }

  if (!state) {
    return (
      <Card className="settings-tab-panel">
        <p className="field-hint">正在加载工作台 Agent 配置…</p>
      </Card>
    );
  }

  const openAiCompatibleProviders = state.providers.filter((p) => p.protocol !== 'anthropic');
  const embedTargetUrl =
    embedDraft.source === 'provider'
      ? (state.providers.find((p) => p.id === embedDraft.providerId)?.baseUrl ?? '')
      : embedDraft.source === 'custom'
        ? (embedDraft.baseUrl ?? '')
        : embedDraft.baseUrl || 'http://127.0.0.1:11434';
  const embedIsRemote = isRemoteEndpointUrl(embedTargetUrl);
  const rerankTargetUrl =
    rerankDraft.source === 'provider'
      ? (state.providers.find((p) => p.id === rerankDraft.providerId)?.baseUrl ?? '')
      : rerankDraft.source === 'custom'
        ? (rerankDraft.baseUrl ?? '')
        : rerankDraft.baseUrl || 'http://127.0.0.1:11434/v1';
  const rerankIsRemote = isRemoteEndpointUrl(rerankTargetUrl);

  const systemNames = new Map((snapshot?.systems ?? []).map((s) => [s.id, s.name]));
  const docNames = new Map((snapshot?.documents ?? []).map((d) => [d.id, d.title || '未命名文档']));

  return (
    <div className="agent-settings" aria-label="工作台 Agent 设置">
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="field-hint" role="status">
          {notice}
        </p>
      )}
      {vault.status.mode === 'password' && !vault.status.unlocked && (
        <Card className="settings-tab-panel">
          <div
            className="agent-settings-row"
            style={{ border: 'none', padding: 0, background: 'none' }}
          >
            <div className="agent-settings-row-info">
              <strong>凭据保护已锁定</strong>
              <small>
                保存、测试或调用加密存储的模型 API Key 前，请先通过主密码或系统解锁凭据。
              </small>
            </div>
            <Button
              type="primary"
              icon={<LockKeyOpenIcon size={15} />}
              onClick={() => void vault.ensureUnlocked()}
            >
              解锁凭据
            </Button>
          </div>
        </Card>
      )}

      <LegacyImportBanner onChange={load} />
      {/* 1. Model Services */}
      <Card className="settings-tab-panel">
        <div
          className="agent-settings-row"
          style={{ border: 'none', padding: 0, background: 'none' }}
        >
          <div className="agent-settings-row-info">
            <h3>模型服务</h3>
            <small>
              原生支持 OpenAI 兼容、Anthropic Messages 与本机 Ollama。API Key 经 Vault
              加密保存并随完整加密备份迁移。智能导入共用这些服务，云端导入需逐次确认。
            </small>
          </div>
          <Button
            type="primary"
            icon={<PlusIcon size={15} />}
            disabled={Boolean(busy)}
            onClick={openNewProvider}
          >
            添加模型服务
          </Button>
        </div>

        <div className="agent-settings-list">
          {!state.providers.length ? (
            <p className="field-hint">
              尚未配置模型服务。添加后即可在右侧对话面板使用工作台 Agent。
            </p>
          ) : (
            state.providers.map((provider) => (
              <div key={provider.id} className="agent-settings-row">
                <div className="agent-settings-row-info">
                  <strong>
                    {provider.name} <Tag>{protocolLabels[provider.protocol]}</Tag>
                    {state.settings.defaultProviderId === provider.id && (
                      <Tag color="blue">默认</Tag>
                    )}
                    {!provider.enabled && <Tag>已停用</Tag>}
                    {provider.hasApiKey && <Tag color="green">已加密保存密钥</Tag>}
                    {isRemoteEndpointUrl(provider.baseUrl) && !provider.cloudConsentAt && (
                      <Tag color="orange">待确认外发告知</Tag>
                    )}
                  </strong>
                  <small>
                    {provider.baseUrl} · 默认模型：{provider.defaultModel} · 上下文：
                    {provider.contextWindow}
                  </small>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {state.settings.defaultProviderId !== provider.id && provider.enabled && (
                    <Button
                      size="small"
                      disabled={Boolean(busy)}
                      onClick={() =>
                        void runAction(
                          '正在切换默认服务…',
                          async () => {
                            await window.desktop.agent.updateSettings({
                              defaultProviderId: provider.id,
                              defaultModel: provider.defaultModel,
                            });
                          },
                          `已将「${provider.name}」设为默认对话服务。`,
                        )
                      }
                    >
                      设为默认
                    </Button>
                  )}
                  <Button
                    size="small"
                    disabled={Boolean(busy)}
                    onClick={() => openEditProvider(provider)}
                  >
                    编辑
                  </Button>
                  <Button
                    size="small"
                    danger
                    aria-label={`删除模型服务 ${provider.name}`}
                    icon={<TrashIcon size={14} />}
                    disabled={Boolean(busy)}
                    onClick={() => setDeletingProvider(provider)}
                  />
                </div>
              </div>
            ))
          )}
        </div>
      </Card>

      <Card className="settings-tab-panel">
        <label>
          轻量辅助模型{' '}
          <select
            disabled={!!busy}
            value={JSON.stringify(state.settings.helper)}
            onChange={(e) => {
              const helper = JSON.parse(e.target.value);
              void runAction('正在保存…', async () => {
                await window.desktop.agent.updateSettings({ helper });
              });
            }}
          >
            <option value="null">沿用当前会话模型</option>
            {state.providers
              .filter((p) => p.enabled && (!isRemoteEndpointUrl(p.baseUrl) || p.cloudConsentAt))
              .flatMap((p) =>
                p.models.map((model) => (
                  <option key={p.id + model} value={JSON.stringify({ providerId: p.id, model })}>
                    {p.name} · {model}
                  </option>
                )),
              )}
          </select>
        </label>
        <p className="field-hint">
          生成会话标题和压缩历史时使用。选择云端服务会发送相应内容，服务不可用时沿用会话模型。
        </p>
      </Card>
      <Card className="settings-tab-panel">
        <div className="agent-settings-row">
          <strong>本机 MCP 服务 · {state.mcpRunning ? '运行中' : '已停用'}</strong>
          <Button
            disabled={!!busy}
            onClick={() =>
              void runAction('正在切换服务…', async () => {
                if (!state.mcpRunning && !(await ensureVaultIfNeeded(true))) return;
                await window.desktop.agent.mcpControl(state.mcpRunning ? 'stop' : 'start');
              })
            }
          >
            {state.mcpRunning ? '立即停用' : '开启本机服务'}
          </Button>
        </div>
        <p className="field-hint">
          仅限本机，锁定凭据、切换资料或退出后自动停止。外部客户端可读取已授权的资料，请只向可信客户端提供令牌。
        </p>
        <label>
          监听端口{' '}
          <InputNumber
            min={1024}
            max={65535}
            disabled={!!busy || state.mcpRunning}
            value={state.settings.mcp.port}
            onChange={(port) => {
              if (port && port >= 1024)
                void runAction('正在保存端口…', async () => {
                  await window.desktop.agent.updateSettings({
                    mcp: { ...state.settings.mcp, port },
                  });
                });
            }}
          />
        </label>
        <div className="agent-settings-row">
          <span>允许 MCP 请求写入 · 每次在工作台确认</span>
          <Switch
            aria-label="允许 MCP 请求写入"
            checked={state.settings.mcp.write}
            onChange={(write) =>
              void runAction('正在更新…', async () => {
                await window.desktop.agent.updateSettings({
                  mcp: { ...state.settings.mcp, write },
                });
              })
            }
          />
        </div>
        <div className="agent-card-actions">
          {(['Claude Code', 'Codex', 'Cursor', 'stdio'] as const).map((v) => (
            <Button size="small" key={v} disabled={!state.mcpRunning} onClick={() => setClient(v)}>
              复制 {v} 配置
            </Button>
          ))}
          <Button
            size="small"
            onClick={() =>
              void runAction(
                '正在轮换…',
                async () => {
                  if (await ensureVaultIfNeeded(true))
                    await window.desktop.agent.mcpControl('rotate');
                },
                '旧令牌已失效，请重新复制客户端配置。',
              )
            }
          >
            轮换令牌
          </Button>
        </div>
        {client && (
          <Dialog title={'复制 ' + client + ' 配置'} onClose={() => setClient(undefined)}>
            <p>配置含本机访问令牌，请勿分享或提交到代码仓库。剪贴板中的配置将在 30 秒后清除。</p>
            <Button
              type="primary"
              onClick={() => {
                setClient(undefined);
                void runAction(
                  '正在复制…',
                  () => window.desktop.agent.mcpControl('copy', client),
                  '已复制配置。',
                );
              }}
            >
              确认复制
            </Button>
          </Dialog>
        )}
      </Card>
      <CommandSettings
        items={state.settings.commands}
        refresh={() => void runAction('正在刷新…', async () => {})}
      />
      {/* 2. Agent Authorization Policy */}
      <Card className="settings-tab-panel">
        <h3>Agent 授权策略</h3>
        <p className="field-hint">
          只读与无头计算在授权后自动执行；界面动作转为可点击卡片；新建任务/文档及外部工具写动作均在对话内逐次人工确认。受保护凭据永不暴露给
          Agent。
        </p>

        <div className="agent-settings-grid">
          {capabilityMeta.map((item) => (
            <div key={item.key} className="agent-settings-toggle">
              <div className="agent-settings-row-info">
                <strong>{item.label}</strong>
                <small>{item.desc}</small>
              </div>
              <Switch
                aria-label={item.label}
                checked={state.settings.capabilities[item.key]}
                disabled={Boolean(busy)}
                onChange={(checked) =>
                  void runAction('正在更新授权…', async () => {
                    await window.desktop.agent.updateSettings({
                      capabilities: { [item.key]: checked },
                    });
                  })
                }
              />
            </div>
          ))}
        </div>

        <div className="agent-settings-row" style={{ marginTop: 12 }}>
          <div className="agent-settings-row-info">
            <strong>单轮最大工具调用步数</strong>
            <small>超过步数后将暂停汇报进展并等待点击“继续”（默认 12 步）。</small>
          </div>
          <InputNumber
            aria-label="单轮最大工具调用步数"
            min={1}
            max={30}
            value={state.settings.maxSteps}
            disabled={Boolean(busy)}
            onChange={(val) => {
              if (typeof val === 'number' && val >= 1 && val <= 30) {
                void runAction('正在更新步数上限…', async () => {
                  await window.desktop.agent.updateSettings({ maxSteps: val });
                });
              }
            }}
          />
        </div>

        <h4 style={{ marginTop: 14, marginBottom: 6 }}>
          <WrenchIcon size={15} style={{ verticalAlign: '-2px', marginRight: 4 }} />
          已安装外部工具授权（新安装默认关闭）
        </h4>
        {!installedTools.length ? (
          <p className="field-hint">
            当前未安装外部工具。新安装的外部工具默认不会开放给工作台 Agent。
          </p>
        ) : (
          <div className="agent-settings-list">
            {installedTools.map((tool) => {
              const legacy = state.settings.allowedExternalTools.includes(tool.id);
              return (
                <div key={tool.id}>
                  <strong>
                    {tool.name} · v{tool.version}
                  </strong>
                  {tool.actions.map((action) => {
                    const id = 'tool.' + tool.id + '.' + action.name;
                    return (
                      <label className="agent-settings-row" key={id}>
                        <span>
                          {action.title} · {action.effect === 'read' ? '只读' : '写入，需确认'}
                        </span>
                        <Switch
                          aria-label={'允许 Agent 调用 ' + tool.name + ' ' + action.title}
                          disabled={!!busy}
                          checked={legacy || state.settings.actionGrants[id] === action.effect}
                          onChange={(checked) => {
                            const actionGrants = { ...state.settings.actionGrants };
                            if (legacy)
                              for (const a of tool.actions)
                                actionGrants['tool.' + tool.id + '.' + a.name] = a.effect;
                            if (checked) actionGrants[id] = action.effect;
                            else delete actionGrants[id];
                            void runAction('正在更新授权…', async () => {
                              await window.desktop.agent.updateSettings({
                                actionGrants,
                                allowedExternalTools: state.settings.allowedExternalTools.filter(
                                  (t) => t !== tool.id,
                                ),
                              });
                            });
                          }}
                        />
                      </label>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}

        <h4 style={{ marginTop: 14, marginBottom: 6 }}>禁止 Agent 读取与索引的敏感对象</h4>
        {!state.settings.excludedSystemIds.length && !state.settings.excludedDocumentIds.length ? (
          <p className="field-hint">
            当前没有排除项。可在任意系统台账或知识文档页顶部点击“排除 Agent”进行标记。
          </p>
        ) : (
          <div className="agent-settings-list">
            {state.settings.excludedSystemIds.map((sysId) => (
              <div key={`sys:${sysId}`} className="agent-settings-row">
                <div className="agent-settings-row-info">
                  <strong>系统：{systemNames.get(sysId) ?? sysId}</strong>
                  <small>该系统及归属它的台账、任务、系统文档均不会进入检索或向量索引。</small>
                </div>
                <Button
                  size="small"
                  disabled={Boolean(busy)}
                  onClick={() =>
                    void runAction(
                      '正在恢复系统权限…',
                      async () => {
                        await window.desktop.agent.setExcluded('system', sysId, false);
                      },
                      '已恢复该系统的 Agent 可读状态。',
                    )
                  }
                >
                  恢复允许
                </Button>
              </div>
            ))}
            {state.settings.excludedDocumentIds.map((docId) => (
              <div key={`doc:${docId}`} className="agent-settings-row">
                <div className="agent-settings-row-info">
                  <strong>知识文档：{docNames.get(docId) ?? docId}</strong>
                  <small>该文档不会被 Agent 读取，也不会进入知识索引。</small>
                </div>
                <Button
                  size="small"
                  disabled={Boolean(busy)}
                  onClick={() =>
                    void runAction(
                      '正在恢复文档权限…',
                      async () => {
                        await window.desktop.agent.setExcluded('document', docId, false);
                      },
                      '已恢复该文档的 Agent 可读状态。',
                    )
                  }
                >
                  恢复允许
                </Button>
              </div>
            ))}
          </div>
        )}
      </Card>

      <KnowledgeSettings state={state} spaces={snapshot?.knowledgeSpaces ?? []} reload={load} />
      {/* 3. Decoupled Hybrid Knowledge Index (RAG) */}
      <Card className="settings-tab-panel">
        <div
          className="agent-settings-row"
          style={{ border: 'none', padding: 0, background: 'none' }}
        >
          <div className="agent-settings-row-info">
            <h3>混合知识索引（RAG）</h3>
            <small>
              Embedding
              配置与对话模型解耦。未启用或暂停时自动降级为关键词/结构化检索，不阻塞对话。索引存于当前资料代次本机库，不进完整加密备份。
            </small>
          </div>
          <Tag color={state.indexStatus.mode === 'hybrid' ? 'blue' : 'default'}>
            {state.indexStatus.mode === 'hybrid' ? '混合检索已就绪' : '当前：关键词降级模式'}
          </Tag>
        </div>

        <div className="agent-settings-row" style={{ marginTop: 10 }}>
          <div className="agent-settings-row-info">
            <strong>
              分块：{state.indexStatus.chunkCount} · 向量：{state.indexStatus.vectorCount} · 文档：
              {state.indexStatus.documentCount}
            </strong>
            <small>
              状态：
              {
                {
                  idle: '空闲',
                  indexing:
                    state.settings.embedding.enabled && state.indexStatus.chunkCount > 0
                      ? `正在计算向量（${state.indexStatus.vectorCount}/${state.indexStatus.chunkCount}）…`
                      : '正在增量索引…',
                  paused: '已暂停',
                  error: `出错：${state.indexStatus.error ?? '未知错误'}`,
                }[state.indexStatus.state]
              }
              {state.indexStatus.embeddingModel
                ? ` · 模型：${state.indexStatus.embeddingModel}`
                : ''}
              {state.indexStatus.dimensions ? `（${state.indexStatus.dimensions} 维）` : ''}
            </small>
            {state.indexStatus.needsVectorRebuild && (
              <small style={{ color: 'var(--accent)' }}>
                {state.indexStatus.rebuildReason ??
                  '索引分块结构已升级，请点击「重建索引」一键重算向量（期间自动走关键词检索）。'}
              </small>
            )}
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Button
              size="small"
              icon={
                state.indexStatus.state === 'paused' ? (
                  <PlayIcon size={14} />
                ) : (
                  <PauseIcon size={14} />
                )
              }
              disabled={Boolean(busy)}
              onClick={() =>
                void runAction('正在更新索引状态…', async () => {
                  await window.desktop.agent.pauseIndex(state.indexStatus.state !== 'paused');
                })
              }
            >
              {state.indexStatus.state === 'paused' ? '恢复索引' : '暂停索引'}
            </Button>
            {state.settings.embedding.enabled &&
              !state.indexStatus.needsVectorRebuild &&
              state.indexStatus.vectorCount > 0 &&
              state.indexStatus.chunkCount > state.indexStatus.vectorCount && (
                <Button
                  size="small"
                  type="primary"
                  icon={<PlayIcon size={14} />}
                  disabled={Boolean(busy)}
                  onClick={() =>
                    void runAction(
                      '正在补算剩余向量…',
                      async () => {
                        const needsKey =
                          (state.settings.embedding.source === 'custom' &&
                            Boolean(state.settings.embedding.hasApiKey)) ||
                          (state.settings.embedding.source === 'provider' &&
                            Boolean(
                              state.providers.find(
                                (p) => p.id === state.settings.embedding.providerId,
                              )?.hasApiKey,
                            ));
                        if (!(await ensureVaultIfNeeded(needsKey))) return;
                        await window.desktop.agent.rebuildIndex({ resume: true });
                      },
                      '剩余向量补算完成。',
                    )
                  }
                >
                  补算剩余（{state.indexStatus.chunkCount - state.indexStatus.vectorCount}）
                </Button>
              )}
            <Button
              size="small"
              icon={<ArrowClockwiseIcon size={14} />}
              disabled={Boolean(busy)}
              onClick={() =>
                void runAction(
                  '正在重建知识索引…',
                  async () => {
                    const needsKey =
                      state.settings.embedding.enabled &&
                      ((state.settings.embedding.source === 'custom' &&
                        Boolean(state.settings.embedding.hasApiKey)) ||
                        (state.settings.embedding.source === 'provider' &&
                          Boolean(
                            state.providers.find(
                              (p) => p.id === state.settings.embedding.providerId,
                            )?.hasApiKey,
                          )));
                    if (!(await ensureVaultIfNeeded(needsKey))) return;
                    await window.desktop.agent.rebuildIndex();
                  },
                  '知识索引重建完成。',
                )
              }
            >
              重建索引
            </Button>
            <Button
              size="small"
              danger
              disabled={Boolean(busy)}
              onClick={() =>
                void runAction(
                  '正在清空索引…',
                  async () => {
                    await window.desktop.agent.clearIndex();
                  },
                  '已清空本地知识索引。',
                )
              }
            >
              清空索引
            </Button>
          </div>
        </div>

        <div className="agent-settings-list">
          <div className="agent-settings-toggle">
            <div className="agent-settings-row-info">
              <strong>启用向量语义索引</strong>
              <small>
                关闭后仅使用本地 FTS5 关键词与结构化查询，不会向任何 Embedding 服务外发切片。
              </small>
            </div>
            <Switch
              aria-label="启用向量语义索引"
              checked={embedDraft.enabled}
              onChange={(checked) => setEmbedDraft((prev) => ({ ...prev, enabled: checked }))}
            />
          </div>

          <label>
            Embedding 来源
            <Select
              aria-label="Embedding 来源"
              style={{ width: '100%', marginTop: 4 }}
              value={embedDraft.source}
              onChange={(source) =>
                setEmbedDraft((prev) => ({
                  ...prev,
                  source,
                  confirmCloudConsent: false,
                }))
              }
              options={[
                { value: 'provider', label: '复用已配置的 OpenAI 兼容 / Ollama 服务' },
                { value: 'custom', label: '单独配置 OpenAI 兼容 Embedding 服务' },
                { value: 'ollama', label: '本机 Ollama Embedding（不外发）' },
              ]}
            />
          </label>

          {embedDraft.source === 'provider' && (
            <label>
              选择已有服务（Anthropic 不提供 Embedding 接口）
              <Select
                aria-label="选择 Embedding 模型服务"
                style={{ width: '100%', marginTop: 4 }}
                value={embedDraft.providerId ?? undefined}
                placeholder="请选择支持 /embeddings 的服务"
                onChange={(providerId) =>
                  setEmbedDraft((prev) => ({
                    ...prev,
                    providerId,
                    confirmCloudConsent: false,
                  }))
                }
                options={openAiCompatibleProviders.map((p) => ({
                  value: p.id,
                  label: `${p.name} (${protocolLabels[p.protocol]})`,
                }))}
              />
            </label>
          )}

          {embedDraft.source !== 'provider' && (
            <label>
              Embedding 接口地址
              <Input
                aria-label="Embedding 接口地址"
                placeholder={
                  embedDraft.source === 'ollama'
                    ? 'http://127.0.0.1:11434'
                    : 'https://api.openai.com/v1'
                }
                value={embedDraft.baseUrl}
                onChange={(e) =>
                  setEmbedDraft((prev) => ({
                    ...prev,
                    baseUrl: e.target.value,
                    confirmCloudConsent: false,
                  }))
                }
              />
            </label>
          )}

          {embedDraft.source === 'custom' && (
            <>
              <label>
                Embedding API Key（留空保持已保存密钥）
                <Input.Password
                  aria-label="Embedding API Key"
                  autoComplete="off"
                  placeholder={
                    state.settings.embedding.hasApiKey ? '已加密保存，输入新密钥可覆盖' : '可选'
                  }
                  value={embedDraft.apiKey}
                  onChange={(e) =>
                    setEmbedDraft((prev) => ({
                      ...prev,
                      apiKey: e.target.value,
                      clearApiKey: false,
                    }))
                  }
                />
              </label>
              {state.settings.embedding.hasApiKey && !embedDraft.apiKey && (
                <Checkbox
                  checked={Boolean(embedDraft.clearApiKey)}
                  onChange={(e) =>
                    setEmbedDraft((prev) => ({ ...prev, clearApiKey: e.target.checked }))
                  }
                >
                  保存时清除已保存的 Embedding API Key
                </Checkbox>
              )}
            </>
          )}

          <label>
            Embedding 模型名称
            <Input
              aria-label="Embedding 模型名称"
              placeholder={
                embedDraft.source === 'ollama'
                  ? '例如：bge-m3 或 nomic-embed-text'
                  : '例如：text-embedding-3-small'
              }
              value={embedDraft.model}
              onChange={(e) => setEmbedDraft((prev) => ({ ...prev, model: e.target.value }))}
            />
          </label>

          {embedDraft.enabled && embedIsRemote && (
            <div className="agent-consent-box">
              <Checkbox
                checked={Boolean(embedDraft.confirmCloudConsent)}
                onChange={(e) =>
                  setEmbedDraft((prev) => ({ ...prev, confirmCloudConsent: e.target.checked }))
                }
              >
                我已了解：启用云端向量索引后，授权范围内的知识文档、台账非凭据摘要、任务与操作指引切片将发送至该
                Embedding 服务计算向量（绝不含受保护凭据）。
              </Checkbox>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8 }}>
            <Button
              disabled={embedTesting || Boolean(busy) || !embedDraft.model.trim()}
              onClick={async () => {
                setError('');
                setNotice('');
                const needsKey =
                  (embedDraft.source === 'custom' &&
                    !embedDraft.apiKey?.trim() &&
                    Boolean(state.settings.embedding.hasApiKey)) ||
                  (embedDraft.source === 'provider' &&
                    Boolean(
                      state.providers.find((p) => p.id === embedDraft.providerId)?.hasApiKey,
                    ));
                if (!(await ensureVaultIfNeeded(needsKey))) return;
                setEmbedTesting(true);
                try {
                  const res = await window.desktop.agent.testEmbedding(embedDraft);
                  setNotice(`Embedding 测试成功：${res.dimensions} 维（${res.latencyMs} ms）。`);
                } catch (cause) {
                  setError(cleanIpcError(cause));
                } finally {
                  setEmbedTesting(false);
                }
              }}
            >
              {embedTesting ? '测试中…' : '测试 Embedding'}
            </Button>
            <Button
              type="primary"
              disabled={Boolean(busy)}
              onClick={() =>
                void runAction(
                  '正在保存 Embedding 配置…',
                  async () => {
                    const needsKey =
                      embedDraft.source === 'custom' && Boolean(embedDraft.apiKey?.trim());
                    if (!(await ensureVaultIfNeeded(needsKey))) return;
                    await window.desktop.agent.saveEmbedding(embedDraft);
                  },
                  'Embedding 配置已保存。',
                )
              }
            >
              保存向量配置
            </Button>
          </div>

          <details
            className="agent-rerank-details"
            open={state.settings.reranker.enabled || undefined}
          >
            <summary>
              <strong>重排模型（Rerank，可选）</strong>
              <Tag color={state.settings.reranker.enabled ? 'blue' : 'default'}>
                {state.settings.reranker.enabled ? '已启用精排' : '默认关闭（本地混合评分）'}
              </Tag>
            </summary>
            <div className="agent-settings-list" style={{ marginTop: 10 }}>
              <small className="field-hint">
                兼容主流 /rerank 协议（SiliconFlow / Jina / Cohere /
                本机回环服务）。仅对混合召回候选集做精排，切换重排模型无需重建向量索引；失败或未配置时静默降级为改进版
                RRF 混合评分。
              </small>
              <div className="agent-settings-toggle">
                <div className="agent-settings-row-info">
                  <strong>启用候选结果重排</strong>
                  <small>关闭后仅使用本地改进版 RRF（融合标题、上下文与时效加权）。</small>
                </div>
                <Switch
                  aria-label="启用候选结果重排"
                  checked={rerankDraft.enabled}
                  onChange={(checked) => setRerankDraft((prev) => ({ ...prev, enabled: checked }))}
                />
              </div>

              <label>
                重排服务来源
                <Select
                  aria-label="重排服务来源"
                  style={{ width: '100%', marginTop: 4 }}
                  value={rerankDraft.source}
                  onChange={(source) =>
                    setRerankDraft((prev) => ({
                      ...prev,
                      source,
                      confirmCloudConsent: false,
                    }))
                  }
                  options={[
                    { value: 'provider', label: '复用已配置的 OpenAI 兼容服务' },
                    { value: 'custom', label: '单独配置 /rerank 服务与密钥' },
                    { value: 'ollama', label: '本机回环重排服务（不外发）' },
                  ]}
                />
              </label>

              {rerankDraft.source === 'provider' && (
                <label>
                  选择已有服务
                  <Select
                    aria-label="选择重排模型服务"
                    style={{ width: '100%', marginTop: 4 }}
                    value={rerankDraft.providerId ?? undefined}
                    placeholder="请选择支持 /rerank 的模型服务"
                    onChange={(providerId) =>
                      setRerankDraft((prev) => ({
                        ...prev,
                        providerId,
                        confirmCloudConsent: false,
                      }))
                    }
                    options={openAiCompatibleProviders.map((p) => ({
                      value: p.id,
                      label: `${p.name} (${protocolLabels[p.protocol]})`,
                    }))}
                  />
                </label>
              )}

              {rerankDraft.source !== 'provider' && (
                <label>
                  重排接口地址
                  <Input
                    aria-label="重排接口地址"
                    placeholder={
                      rerankDraft.source === 'ollama'
                        ? 'http://127.0.0.1:11434/v1'
                        : 'https://api.siliconflow.cn/v1'
                    }
                    value={rerankDraft.baseUrl}
                    onChange={(e) =>
                      setRerankDraft((prev) => ({
                        ...prev,
                        baseUrl: e.target.value,
                        confirmCloudConsent: false,
                      }))
                    }
                  />
                </label>
              )}

              {rerankDraft.source === 'custom' && (
                <>
                  <label>
                    重排 API Key（Vault 加密保存，留空保持不变）
                    <Input.Password
                      aria-label="重排 API Key"
                      autoComplete="off"
                      placeholder={
                        state.settings.reranker.hasApiKey ? '已加密保存，输入新密钥可覆盖' : '可选'
                      }
                      value={rerankDraft.apiKey}
                      onChange={(e) =>
                        setRerankDraft((prev) => ({
                          ...prev,
                          apiKey: e.target.value,
                          clearApiKey: false,
                        }))
                      }
                    />
                  </label>
                  {state.settings.reranker.hasApiKey && !rerankDraft.apiKey && (
                    <Checkbox
                      checked={Boolean(rerankDraft.clearApiKey)}
                      onChange={(e) =>
                        setRerankDraft((prev) => ({ ...prev, clearApiKey: e.target.checked }))
                      }
                    >
                      保存时清除已保存的重排 API Key
                    </Checkbox>
                  )}
                </>
              )}

              <label>
                重排模型名称
                <Input
                  aria-label="重排模型名称"
                  placeholder="例如：BAAI/bge-reranker-v2-m3 或 Qwen/Qwen3-Reranker-8B"
                  value={rerankDraft.model}
                  onChange={(e) => setRerankDraft((prev) => ({ ...prev, model: e.target.value }))}
                />
              </label>

              {rerankDraft.enabled && rerankIsRemote && (
                <div className="agent-consent-box">
                  <Checkbox
                    checked={Boolean(rerankDraft.confirmCloudConsent)}
                    onChange={(e) =>
                      setRerankDraft((prev) => ({
                        ...prev,
                        confirmCloudConsent: e.target.checked,
                      }))
                    }
                  >
                    我已了解：启用云端重排服务后，每次知识检索的候选普通文本切片将发送至该重排服务打分（绝不含受保护凭据与敏感排除对象）。
                  </Checkbox>
                </div>
              )}

              <div style={{ display: 'flex', gap: 8 }}>
                <Button
                  disabled={rerankTesting || Boolean(busy) || !rerankDraft.model.trim()}
                  onClick={async () => {
                    setError('');
                    setNotice('');
                    const needsKey =
                      (rerankDraft.source === 'custom' &&
                        !rerankDraft.apiKey?.trim() &&
                        Boolean(state.settings.reranker.hasApiKey)) ||
                      (rerankDraft.source === 'provider' &&
                        Boolean(
                          state.providers.find((p) => p.id === rerankDraft.providerId)?.hasApiKey,
                        ));
                    if (!(await ensureVaultIfNeeded(needsKey))) return;
                    setRerankTesting(true);
                    try {
                      const res = await window.desktop.agent.testReranker(rerankDraft);
                      setNotice(
                        `重排测试成功（${res.latencyMs} ms，首位命中索引 ${res.topIndex}，分数 ${res.score.toFixed(3)}）。`,
                      );
                    } catch (cause) {
                      setError(cleanIpcError(cause));
                    } finally {
                      setRerankTesting(false);
                    }
                  }}
                >
                  {rerankTesting ? '测试中…' : '测试重排'}
                </Button>
                <Button
                  type="primary"
                  disabled={Boolean(busy)}
                  onClick={() =>
                    void runAction(
                      '正在保存重排配置…',
                      async () => {
                        const needsKey =
                          rerankDraft.source === 'custom' && Boolean(rerankDraft.apiKey?.trim());
                        if (!(await ensureVaultIfNeeded(needsKey))) return;
                        await window.desktop.agent.saveReranker(rerankDraft);
                      },
                      '重排模型配置已保存（无需重建向量索引）。',
                    )
                  }
                >
                  保存重排配置
                </Button>
              </div>
            </div>
          </details>
        </div>
      </Card>

      {/* 4. Transparent Agent Work Preferences */}
      <Card className="settings-tab-panel">
        <h3>Agent 工作偏好</h3>
        <p className="field-hint">
          透明维护你的回答守则与个人常用约定（如术语别名、排查习惯、输出格式），随完整加密备份跨设备迁移；具体系统的配置、地址与排障结论仍请沉淀到技术台账或知识文档，绝不存放受保护凭据。
        </p>

        <div className="agent-settings-list">
          <label>
            回答守则（选填，{prefsDraft.guidelines.length}/1000 字）
            <Input.TextArea
              aria-label="Agent 回答守则"
              rows={3}
              maxLength={1000}
              placeholder="例如：回答先给结论和风险提醒；涉及生产 SQL 变更必须附带查询验证语句与回滚语句。"
              value={prefsDraft.guidelines}
              onChange={(e) => {
                prefsDirtyRef.current = true;
                setPrefsDraft((prev) => ({ ...prev, guidelines: e.target.value }));
              }}
            />
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button
              type="primary"
              size="small"
              disabled={Boolean(busy)}
              onClick={() =>
                void runAction(
                  '正在保存回答守则…',
                  async () => {
                    await window.desktop.agent.updateSettings({ preferences: prefsDraft });
                    prefsDirtyRef.current = false;
                  },
                  'Agent 回答守则已保存。',
                )
              }
            >
              保存回答守则
            </Button>
          </div>

          <h4 style={{ marginTop: 6, marginBottom: 4 }}>
            常用约定条目（{prefsDraft.conventions.length}/30 条）
          </h4>

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Select
              aria-label="约定分类"
              style={{ width: 120 }}
              value={newConvCategory}
              onChange={(val) => setNewConvCategory(val)}
              options={AGENT_PREFERENCE_CATEGORIES.map((c) => ({ value: c, label: c }))}
            />
            <Input
              aria-label="新增常用约定内容"
              style={{ flex: 1, minWidth: 180 }}
              maxLength={200}
              placeholder="例如：「数运」指数字运营系统；或：默认使用简体中文分点汇报"
              value={newConvContent}
              onChange={(e) => setNewConvContent(e.target.value)}
            />
            <Button
              icon={<PlusIcon size={14} />}
              disabled={
                Boolean(busy) || !newConvContent.trim() || prefsDraft.conventions.length >= 30
              }
              onClick={() => {
                const text = newConvContent.trim();
                if (!text) return;
                const nextItem: AgentConventionItem = {
                  id: crypto.randomUUID(),
                  category: newConvCategory,
                  content: text,
                  createdAt: Date.now(),
                };
                const nextPrefs: AgentPreferences = {
                  ...prefsDraft,
                  conventions: [...prefsDraft.conventions, nextItem],
                };
                setNewConvContent('');
                void runAction(
                  '正在添加常用约定…',
                  async () => {
                    await window.desktop.agent.updateSettings({ preferences: nextPrefs });
                  },
                  '已新增常用约定。',
                );
              }}
            >
              添加
            </Button>
          </div>

          {!prefsDraft.conventions.length ? (
            <p className="field-hint">
              暂无常用约定条目。你也可以在对话中说“以后记住……”，确认审批卡片后自动添加到这里。
            </p>
          ) : (
            <div className="agent-settings-list" style={{ marginTop: 4 }}>
              {prefsDraft.conventions.map((item) => (
                <div key={item.id} className="agent-settings-row">
                  {editingConvId === item.id ? (
                    <div style={{ display: 'flex', gap: 6, flex: 1, flexWrap: 'wrap' }}>
                      <Select
                        aria-label="编辑约定分类"
                        size="small"
                        style={{ width: 112 }}
                        value={editingConvCategory}
                        onChange={(val) => setEditingConvCategory(val)}
                        options={AGENT_PREFERENCE_CATEGORIES.map((c) => ({ value: c, label: c }))}
                      />
                      <Input
                        aria-label="编辑约定内容"
                        size="small"
                        style={{ flex: 1, minWidth: 160 }}
                        maxLength={200}
                        value={editingConvContent}
                        onChange={(e) => setEditingConvContent(e.target.value)}
                      />
                      <Button
                        size="small"
                        type="primary"
                        disabled={Boolean(busy) || !editingConvContent.trim()}
                        onClick={() => {
                          const content = editingConvContent.trim();
                          if (!content) return;
                          const nextPrefs: AgentPreferences = {
                            ...prefsDraft,
                            conventions: prefsDraft.conventions.map((c) =>
                              c.id === item.id
                                ? { ...c, category: editingConvCategory, content }
                                : c,
                            ),
                          };
                          setEditingConvId(null);
                          void runAction(
                            '正在保存约定修改…',
                            async () => {
                              await window.desktop.agent.updateSettings({ preferences: nextPrefs });
                            },
                            '已更新该条常用约定。',
                          );
                        }}
                      >
                        保存
                      </Button>
                      <Button
                        size="small"
                        disabled={Boolean(busy)}
                        onClick={() => setEditingConvId(null)}
                      >
                        取消
                      </Button>
                    </div>
                  ) : (
                    <>
                      <div className="agent-settings-row-info">
                        <strong>
                          <Tag>{item.category}</Tag> {item.content}
                        </strong>
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <Button
                          size="small"
                          aria-label={`编辑常用约定 ${item.content}`}
                          icon={<PencilSimpleIcon size={14} />}
                          disabled={Boolean(busy)}
                          onClick={() => {
                            setEditingConvId(item.id);
                            setEditingConvCategory(item.category);
                            setEditingConvContent(item.content);
                          }}
                        />
                        <Button
                          size="small"
                          danger
                          aria-label={`删除常用约定 ${item.content}`}
                          icon={<TrashIcon size={14} />}
                          disabled={Boolean(busy)}
                          onClick={() => {
                            const nextPrefs: AgentPreferences = {
                              ...prefsDraft,
                              conventions: prefsDraft.conventions.filter((c) => c.id !== item.id),
                            };
                            void runAction(
                              '正在删除常用约定…',
                              async () => {
                                await window.desktop.agent.updateSettings({
                                  preferences: nextPrefs,
                                });
                              },
                              '已移除该条约定。',
                            );
                          }}
                        />
                      </div>
                    </>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </Card>

      {editingProvider && (
        <Dialog
          title={editingProvider.id ? '编辑模型服务' : '添加模型服务'}
          className="modal"
          closeDisabled={Boolean(busy) || providerTesting}
          onClose={() => setEditingProvider(null)}
          error={providerDialogError}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label>
              服务名称
              <Input
                aria-label="模型服务名称"
                placeholder="例如：公司 OpenAI 网关 / Claude"
                value={editingProvider.name}
                onChange={(e) => setEditingProvider({ ...editingProvider, name: e.target.value })}
              />
            </label>
            <label>
              接口协议
              <Select
                aria-label="接口协议"
                style={{ width: '100%', marginTop: 4 }}
                value={editingProvider.protocol}
                onChange={(protocol: ModelProviderProtocol) =>
                  setEditingProvider({
                    ...editingProvider,
                    protocol,
                    baseUrl:
                      protocol === 'anthropic'
                        ? 'https://api.anthropic.com'
                        : protocol === 'ollama'
                          ? 'http://127.0.0.1:11434'
                          : 'https://api.openai.com/v1',
                  })
                }
                options={[
                  {
                    value: 'openai-compatible',
                    label: 'OpenAI 兼容（Chat Completions 流式 + Tool Calling）',
                  },
                  { value: 'anthropic', label: 'Anthropic Messages（流式 + Tool Use）' },
                  { value: 'ollama', label: '本机 Ollama（/api/chat）' },
                ]}
              />
            </label>
            <label>
              接口地址
              <Input
                aria-label="模型服务接口地址"
                placeholder="https://api.openai.com/v1"
                value={editingProvider.baseUrl}
                onChange={(e) =>
                  setEditingProvider({ ...editingProvider, baseUrl: e.target.value })
                }
              />
            </label>
            {editingProvider.protocol !== 'ollama' && (
              <>
                <label>
                  API Key（Vault 加密存储，不回显明文）
                  <Input.Password
                    aria-label="模型服务 API Key"
                    autoComplete="off"
                    placeholder={
                      editingProvider.hasExistingKey ? '已加密保存，留空保持不变' : '请输入 API Key'
                    }
                    value={editingProvider.apiKey}
                    onChange={(e) =>
                      setEditingProvider({
                        ...editingProvider,
                        apiKey: e.target.value,
                        clearApiKey: false,
                      })
                    }
                  />
                </label>
                {editingProvider.hasExistingKey && !editingProvider.apiKey && (
                  <Checkbox
                    checked={Boolean(editingProvider.clearApiKey)}
                    onChange={(e) =>
                      setEditingProvider({ ...editingProvider, clearApiKey: e.target.checked })
                    }
                  >
                    保存时清除已保存的 API Key
                  </Checkbox>
                )}
              </>
            )}
            <label>
              可用模型（每行或逗号分隔一个模型名）
              <Input.TextArea
                aria-label="可用模型列表"
                rows={3}
                value={editingProvider.modelsText}
                onChange={(e) => {
                  const text = e.target.value;
                  const first = text
                    .split(/[\n,]/)
                    .map((s) => s.trim())
                    .filter(Boolean)[0];
                  setEditingProvider({
                    ...editingProvider,
                    modelsText: text,
                    defaultModel: editingProvider.defaultModel || first || '',
                  });
                }}
              />
            </label>
            <label>
              默认模型名
              <Input
                aria-label="默认模型名"
                value={editingProvider.defaultModel}
                onChange={(e) =>
                  setEditingProvider({ ...editingProvider, defaultModel: e.target.value })
                }
              />
            </label>
            {Array.from(
              new Set(
                editingProvider.modelsText
                  .split(/[\n,]/)
                  .map((m) => m.trim())
                  .filter(Boolean),
              ),
            ).map((model) => {
              const flags = capabilitiesFor(model, editingProvider.capabilities);
              const change = (patch?: Partial<ModelCapabilities>) =>
                setEditingProvider({
                  ...editingProvider,
                  capabilities: {
                    ...editingProvider.capabilities,
                    [model]: patch ? { ...editingProvider.capabilities?.[model], ...patch } : {},
                  },
                });
              return (
                <details key={model}>
                  <summary>{model} · 模型能力</summary>
                  {(['vision', 'thinking', 'cache'] as const).map((key, i) => (
                    <label key={key}>
                      <input
                        type="checkbox"
                        checked={flags[key]}
                        onChange={() => change({ [key]: !flags[key] })}
                      />
                      {['视觉', '展示思考流', '提示缓存'][i]}
                    </label>
                  ))}
                  <label>
                    推理强度{' '}
                    <select
                      value={flags.effort}
                      onChange={(e) =>
                        change({ effort: e.target.value as ModelCapabilities['effort'] })
                      }
                    >
                      {['auto', 'low', 'medium', 'high'].map((v, i) => (
                        <option key={v} value={v}>
                          {['自动', '低', '中', '高'][i]}
                        </option>
                      ))}
                    </select>
                  </label>{' '}
                  <Button size="small" onClick={() => change()}>
                    恢复推断
                  </Button>
                </details>
              );
            })}
            <label>
              上下文窗口大小（Tokens）
              <InputNumber
                aria-label="上下文窗口大小"
                style={{ width: '100%', marginTop: 4 }}
                min={2048}
                max={2000000}
                step={4096}
                value={editingProvider.contextWindow}
                onChange={(val) =>
                  setEditingProvider({
                    ...editingProvider,
                    contextWindow: typeof val === 'number' ? val : 64000,
                  })
                }
              />
            </label>
            <div className="agent-settings-toggle">
              <span>启用该模型服务</span>
              <Switch
                aria-label="启用该模型服务"
                checked={editingProvider.enabled ?? true}
                onChange={(checked) => setEditingProvider({ ...editingProvider, enabled: checked })}
              />
            </div>
            {isRemoteEndpointUrl(editingProvider.baseUrl) && (
              <div className="agent-consent-box">
                <Checkbox
                  checked={Boolean(editingProvider.confirmCloudConsent)}
                  onChange={(e) =>
                    setEditingProvider({
                      ...editingProvider,
                      confirmCloudConsent: e.target.checked,
                    })
                  }
                >
                  我已了解：使用此云端模型服务对话时，Agent
                  读取的知识文档、台账非凭据详情与工具结果将发送至该服务（绝不包含受保护的密码、Token
                  或私钥）。
                </Checkbox>
              </div>
            )}
            {providerTestResult && (
              <p className="field-hint" role="status">
                {providerTestResult}
              </p>
            )}
          </div>
          <div className="modal-actions">
            <Button disabled={providerTesting || Boolean(busy)} onClick={() => void testProvider()}>
              {providerTesting ? '测试中…' : '测试连接'}
            </Button>
            <Button
              disabled={Boolean(busy) || providerTesting}
              onClick={() => setEditingProvider(null)}
            >
              取消
            </Button>
            <Button
              type="primary"
              disabled={Boolean(busy) || providerTesting}
              onClick={() => void saveProvider()}
            >
              保存服务
            </Button>
          </div>
        </Dialog>
      )}

      {deletingProvider && (
        <Dialog
          title="删除模型服务"
          className="modal"
          closeDisabled={Boolean(busy)}
          onClose={() => setDeletingProvider(null)}
        >
          <p>
            确认删除模型服务「{deletingProvider.name}」吗？其加密保存的 API Key
            也会同时移除；已有本地对话历史不会删除。
          </p>
          <div className="modal-actions">
            <Button disabled={Boolean(busy)} onClick={() => setDeletingProvider(null)}>
              取消
            </Button>
            <Button
              type="primary"
              danger
              disabled={Boolean(busy)}
              onClick={async () => {
                const target = deletingProvider;
                setDeletingProvider(null);
                await runAction(
                  '正在删除模型服务…',
                  () => window.desktop.agent.deleteProvider(target.id),
                  `已删除「${target.name}」。`,
                );
              }}
            >
              确认删除
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}
