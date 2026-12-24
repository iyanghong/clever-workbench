import { Alert, Button, Card, Checkbox, Input, Select, Switch } from 'antd';
import { useState } from 'react';
import { isRemoteEndpointUrl, type AgentState } from '../../agent-types';
import type { EnhancedParserDraft, KnowledgeSpace } from '../../knowledge-types';
import { useVault } from '../vault/VaultProvider';
import { GuidanceButton } from '../guidance/Guidance';
import { SpaceGrant } from '../documents/SpacePermissions';
import { cleanIpcError } from '../../shared/ipc-error';

export function KnowledgeSettings({
  state,
  spaces,
  reload,
}: {
  state: AgentState;
  spaces: KnowledgeSpace[];
  reload: () => Promise<void>;
}) {
  const vault = useVault();
  const [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState('');
  const saved = state.settings.enhancedParser;
  const [draft, setDraft] = useState<EnhancedParserDraft>({
    kind: saved.kind,
    enabled: saved.enabled,
    providerId: saved.providerId,
    baseUrl: saved.baseUrl,
    model: saved.model,
  });
  const provider = state.providers.find((p) => p.id === draft.providerId);
  const visual = draft.kind === 'vlm';
  const endpoint = (visual ? (provider?.baseUrl ?? '') : draft.baseUrl).trim().replace(/\/+$/, '');
  const same =
    saved.kind === draft.kind &&
    saved.providerId === draft.providerId &&
    saved.baseUrl === endpoint;
  const remote = isRemoteEndpointUrl(endpoint),
    needsConsent = remote && !(same && saved.cloudConsentAt);
  function update(changes: Partial<EnhancedParserDraft>) {
    setDraft({ ...draft, ...changes });
    setNotice('');
    setError('');
  }
  async function execute(key: string, run: () => Promise<string>) {
    setBusy(key);
    setError('');
    setNotice('');
    try {
      setNotice(await run());
      await reload();
    } catch (e) {
      setError(cleanIpcError(e));
    } finally {
      setBusy('');
    }
  }
  function request(test: boolean) {
    void execute(test ? 'test' : 'save', async () => {
      if (
        (draft.apiKey || (test && (visual ? provider?.hasApiKey : same && saved.hasApiKey))) &&
        !vault.status.unlocked &&
        !(await vault.ensureUnlocked())
      )
        return '';
      if (test) {
        const latency = await window.desktop.knowledge.testParser(draft);
        return (visual ? '视觉模型已响应' : '解析服务健康检查通过') + '（' + latency + ' ms）';
      }
      await window.desktop.knowledge.saveParser(draft);
      setDraft((prev) => ({
        ...prev,
        apiKey: undefined,
        clearApiKey: false,
        confirmCloudConsent: false,
      }));
      return '增强解析设置已保存。';
    });
  }
  return (
    <Card className="settings-tab-panel">
      <div className="kb-inline">
        <h3>知识空间授权</h3>
        <div className="spacer" />
        <GuidanceButton
          guideId="knowledge-agent"
          accessibleLabel="知识空间授权与增强解析使用指引"
        />
      </div>
      <div className="agent-settings-list">
        {spaces.map((space) => (
          <div key={space.id} className="agent-settings-row">
            <div className="agent-settings-row-info">
              <strong>{space.name}</strong>
              <small>
                {space.ready
                  ? space.accessMode === 'read-only'
                    ? '只读'
                    : '可读写'
                  : '未绑定本机目录'}
              </small>
            </div>
            <SpaceGrant
              space={space}
              disabled={!!busy}
              value={state.settings.authorizedSpaces[space.id] ?? []}
              onChange={(scope) =>
                void execute('grant', async () => {
                  const next = { ...state.settings.authorizedSpaces };
                  if (scope !== 'all' && !scope.length) delete next[space.id];
                  else next[space.id] = scope;
                  await window.desktop.agent.updateSettings({ authorizedSpaces: next });
                  return '已更新空间授权。';
                })
              }
            />
          </div>
        ))}
        {!spaces.length && <p>请先在知识库添加知识空间。</p>}
        <div className="agent-settings-row">
          <div className="agent-settings-row-info">
            <strong>增强解析</strong>
            <small>
              可选。基础解析在本机完成。可在知识空间设置中为扫描件和 PDF 指定自动处理的范围。
            </small>
          </div>
          <Switch
            aria-label="启用增强解析"
            checked={draft.enabled}
            disabled={!!busy}
            onChange={(enabled) => update({ enabled })}
          />
        </div>
        <div className="agent-settings-grid agent-parser">
          <label>
            解析服务
            <Select
              aria-label="解析服务"
              value={draft.kind}
              disabled={!!busy}
              onChange={(kind) =>
                update({
                  kind,
                  providerId: null,
                  baseUrl: '',
                  model: '',
                  apiKey: '',
                  confirmCloudConsent: false,
                })
              }
              options={[
                { label: 'Docling Serve', value: 'docling' },
                { label: 'MinerU 自部署服务', value: 'mineru' },
                { label: '视觉大模型（VLM）', value: 'vlm' },
              ]}
            />
          </label>
          {visual ? (
            <>
              <label>
                模型服务
                <Select
                  aria-label="增强解析的模型服务"
                  placeholder="选择已有服务"
                  value={draft.providerId ?? undefined}
                  disabled={!!busy}
                  onChange={(id) =>
                    update({
                      providerId: id,
                      model: state.providers.find((p) => p.id === id)?.defaultModel ?? '',
                      confirmCloudConsent: false,
                    })
                  }
                  options={state.providers
                    .filter((p) => p.enabled && p.protocol !== 'ollama')
                    .map((p) => ({ value: p.id, label: p.name }))}
                />
              </label>
              <label>
                视觉模型
                <Select
                  aria-label="视觉模型"
                  value={draft.model || undefined}
                  disabled={!!busy}
                  onChange={(model) => update({ model })}
                  options={provider?.models.map((value) => ({ label: value, value }))}
                />
              </label>
            </>
          ) : (
            <>
              <label>
                服务地址
                <Input
                  aria-label="增强解析服务地址"
                  placeholder={
                    draft.kind === 'docling' ? 'http://127.0.0.1:5001' : 'http://127.0.0.1:8000'
                  }
                  value={draft.baseUrl}
                  disabled={!!busy}
                  onChange={(e) => update({ baseUrl: e.target.value, confirmCloudConsent: false })}
                />
              </label>
              <label>
                访问密钥（可选）
                <Input.Password
                  aria-label="增强解析访问密钥"
                  autoComplete="off"
                  value={draft.apiKey ?? ''}
                  placeholder={
                    same && saved.hasApiKey ? '已加密保存，留空保持' : '由凭据库加密保存'
                  }
                  disabled={!!busy}
                  onChange={(e) => update({ apiKey: e.target.value, clearApiKey: false })}
                />
              </label>
            </>
          )}
        </div>
        {same && !visual && saved.hasApiKey && (
          <Checkbox
            checked={draft.clearApiKey}
            onChange={(e) => update({ clearApiKey: e.target.checked, apiKey: '' })}
          >
            清除已保存的访问密钥
          </Checkbox>
        )}
        <p className="field-hint">
          {visual
            ? '请使用支持图片的模型。PDF 逐页渲染后发送，单次最多 100 页。测试会发送一条短消息。'
            : '请填写服务根地址。连通测试只访问健康检查接口，实际解析会提交单个原文件。'}{' '}
          可以在文件详情中手动开始或取消。
        </p>
        {needsConsent && (
          <div className="agent-consent-box">
            <Checkbox
              checked={draft.confirmCloudConsent ?? false}
              onChange={(e) => update({ confirmCloudConsent: e.target.checked })}
            >
              我同意将手动选择和自动解析范围内的文件{visual ? '页面图像' : '原件'}发送到 {endpoint}
              。敏感待审文件会暂停外发，服务可能计费。
            </Checkbox>
          </div>
        )}
        <div className="agent-parser-actions">
          <Button
            type="primary"
            loading={busy === 'save'}
            disabled={!!busy || !!(draft.enabled && needsConsent && !draft.confirmCloudConsent)}
            onClick={() => request(false)}
          >
            保存增强解析设置
          </Button>
          {busy === 'test' ? (
            <Button onClick={() => void window.desktop.knowledge.cancel('test')}>取消测试</Button>
          ) : (
            <Button
              disabled={!!busy || !!(needsConsent && !draft.confirmCloudConsent)}
              onClick={() => request(true)}
            >
              测试增强解析连接
            </Button>
          )}
        </div>
        {notice && <div role="status">{notice}</div>}
        {error && <Alert type="error" showIcon title={error} />}
      </div>
    </Card>
  );
}
