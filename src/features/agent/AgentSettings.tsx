import { useCallback, useEffect, useState } from 'react';
import { Button, Card, Checkbox, Input, InputNumber, Select, Switch, Tag } from 'antd';
import {
  ArrowClockwiseIcon,
  LockKeyOpenIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
  WrenchIcon,
} from '@phosphor-icons/react';
import {
  isRemoteEndpointUrl,
  type AgentCapabilityKey,
  type AgentEmbeddingDraft,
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

const capabilityMeta: Array<{ key: AgentCapabilityKey; label: string; desc: string }> = [
  { key: 'documentsRead', label: '技术文档只读', desc: '允许搜索与分段读取未排除的技术文档 Markdown' },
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
  { key: 'hostWrite', label: '新建任务与文档', desc: '允许发起新建请求，仍须在对话内逐次人工确认' },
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
      const usesStoredKey = !draft.apiKey && !draft.clearApiKey && Boolean(editingProvider?.hasExistingKey);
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

  const embedEligibleProviders = state.providers.filter((p) => p.protocol !== 'anthropic');
  const embedTargetUrl =
    embedDraft.source === 'provider'
      ? (state.providers.find((p) => p.id === embedDraft.providerId)?.baseUrl ?? '')
      : embedDraft.source === 'custom'
        ? (embedDraft.baseUrl ?? '')
        : (embedDraft.baseUrl || 'http://127.0.0.1:11434');
  const embedIsRemote = isRemoteEndpointUrl(embedTargetUrl);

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
          <div className="agent-settings-row" style={{ border: 'none', padding: 0, background: 'none' }}>
            <div className="agent-settings-row-info">
              <strong>凭据保护已锁定</strong>
              <small>保存、测试或调用加密存储的模型 API Key 前，请先通过主密码或系统解锁凭据。</small>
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
              加密保存并随完整加密备份迁移；不影响「分析模型」中的台账导入本机规则。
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
              const allowed = state.settings.allowedExternalTools.includes(tool.id);
              return (
                <div key={tool.id} className="agent-settings-row">
                  <div className="agent-settings-row-info">
                    <strong>
                      {tool.name}{' '}
                      <small>
                        ({tool.id} v{tool.version})
                      </small>
                    </strong>
                    <small>
                      声明动作：{tool.actions.length} 个 ·{' '}
                      {allowed ? '已授权 Agent 调用' : '默认关闭'}
                    </small>
                  </div>
                  <Switch
                    aria-label={`允许 Agent 调用外部工具 ${tool.name}`}
                    checked={allowed}
                    disabled={Boolean(busy)}
                    onChange={(checked) => {
                      const next = checked
                        ? [...new Set([...state.settings.allowedExternalTools, tool.id])]
                        : state.settings.allowedExternalTools.filter((id) => id !== tool.id);
                      void runAction('正在更新外部工具授权…', async () => {
                        await window.desktop.agent.updateSettings({ allowedExternalTools: next });
                      });
                    }}
                  />
                </div>
              );
            })}
          </div>
        )}

        <h4 style={{ marginTop: 14, marginBottom: 6 }}>禁止 Agent 读取与索引的敏感对象</h4>
        {!state.settings.excludedSystemIds.length && !state.settings.excludedDocumentIds.length ? (
          <p className="field-hint">
            当前没有排除项。可在任意系统台账或技术文档页顶部点击“排除 Agent”进行标记。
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
                  <strong>技术文档：{docNames.get(docId) ?? docId}</strong>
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
                  indexing: '正在增量索引…',
                  paused: '已暂停',
                  error: `出错：${state.indexStatus.error ?? '未知错误'}`,
                }[state.indexStatus.state]
              }
              {state.indexStatus.embeddingModel
                ? ` · 模型：${state.indexStatus.embeddingModel}`
                : ''}
              {state.indexStatus.dimensions ? `（${state.indexStatus.dimensions} 维）` : ''}
            </small>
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
                            state.providers.find((p) => p.id === state.settings.embedding.providerId)
                              ?.hasApiKey,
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
                onChange={(providerId) => setEmbedDraft((prev) => ({ ...prev, providerId }))}
                options={embedEligibleProviders.map((p) => ({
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
                onChange={(e) => setEmbedDraft((prev) => ({ ...prev, baseUrl: e.target.value }))}
              />
            </label>
          )}

          {embedDraft.source === 'custom' && (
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
                  setEmbedDraft((prev) => ({ ...prev, apiKey: e.target.value, clearApiKey: false }))
                }
              />
            </label>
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
                我已了解：启用云端向量索引后，未被排除的技术文档、台账非凭据摘要、任务与操作指引切片将发送至该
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
                onChange={(checked) =>
                  setEditingProvider({ ...editingProvider, enabled: checked })
                }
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
                  读取的技术文档、台账非凭据详情与工具结果将发送至该服务（绝不包含受保护的密码、Token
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
            <Button disabled={Boolean(busy) || providerTesting} onClick={() => setEditingProvider(null)}>
              取消
            </Button>
            <Button type="primary" disabled={Boolean(busy) || providerTesting} onClick={() => void saveProvider()}>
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
