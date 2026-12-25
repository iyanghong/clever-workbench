import { Alert, Button, Checkbox, Input, Progress, Select, Spin } from 'antd';
import { FileArrowUpIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { Snapshot } from '../../types';
import type { ModelProvider } from '../../agent-types';
import {
  ledgerImportKinds,
  type ImportPlan,
  type LedgerImportKind,
  type LedgerImportState,
} from '../../ledger-import-types';
import { Dialog } from '../../shared/Dialog';
import { useVault } from '../vault/VaultProvider';
import { cleanIpcError } from '../../shared/ipc-error';
type Kind = LedgerImportKind | 'all';
export function ImportPreparation({
  snapshot,
  job,
  systemId,
  kind,
  setKind,
  working,
  perform,
}: {
  snapshot: Snapshot;
  job?: LedgerImportState | null;
  systemId: string;
  kind: Kind;
  setKind: (kind: Kind) => void;
  working: boolean;
  perform: (op: () => Promise<unknown>) => Promise<void>;
}) {
  const api = window.desktop.localLedgerImport;
  const vault = useVault();
  const [docs, setDocs] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [services, setServices] = useState<ModelProvider[]>([]);
  const [providerId, setProvider] = useState('');
  const [model, setModel] = useState('');
  const [plan, setPlan] = useState<ImportPlan>();
  const [consent, setConsent] = useState('');
  const [risk, setRisk] = useState(false);
  const [error, setError] = useState('');
  const active = services.find((p) => p.id === providerId);
  const busy = job?.phase === 'analyzing' || job?.phase === 'parsing';
  const id = job?.id;
  useEffect(
    () =>
      window.desktop.onVaultStatus((status) => {
        if (!status.unlocked) setText('');
      }),
    [],
  );
  useEffect(() => {
    let live = true;
    window.desktop.agent
      .state()
      .then(({ providers, settings }) => {
        if (!live) return;
        const available = providers.filter((p) => p.enabled);
        setServices(available);
        const selected = available.find((p) => p.id === settings.defaultProviderId) ?? available[0];
        if (selected) {
          setProvider(selected.id);
          setModel(selected.defaultModel);
        }
      })
      .catch((e) => live && setError(cleanIpcError(e)));
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    setConsent('');
    setPlan(undefined);
    setRisk(false);
    if (!id || !providerId || !model || busy) return;
    setError('');
    api
      .plan({ id, providerId, model })
      .then((p) => {
        if (live) setPlan(p);
      })
      .catch((e) => live && setError(cleanIpcError(e)));
    return () => {
      live = false;
    };
  }, [id, providerId, model, busy]);
  const input = { systemId, kind, documentIds: docs, text };
  const prepare = (file = false) =>
    perform(async () => {
      const result = file ? await api.chooseFile(input) : await api.prepare(input);
      if (result) {
        setText('');
        setDocs([]);
      }
    });
  const start = () =>
    perform(async () => {
      if (!id || !plan) return;
      if (plan.needsKey && !(await vault.ensureUnlocked())) return;
      await api.analyze({
        id,
        providerId,
        model,
        consent,
        riskConsent: risk ? plan.riskToken : undefined,
      });
      setRisk(false);
    });
  const options = snapshot.documents
    .filter(
      (d) =>
        !d.deletedAt &&
        !d.missingAt &&
        d.spaceId &&
        !['other', 'legacy-office'].includes(d.mediaKind ?? ''),
    )
    .map((d) => ({ value: d.id, label: d.relativePath || d.title }));
  return (
    <section className="import-setup-card" aria-label="导入设置">
      <section className="import-setup-group">
        <h2>来源资料</h2>
        {!job ? (
          <>
            <div className="import-setup-row">
              <label htmlFor="import-kind">提取类型</label>
              <Select
                id="import-kind"
                aria-label="提取类型"
                value={kind}
                onChange={setKind}
                options={[
                  { value: 'all', label: '全部类型' },
                  ...Object.entries(ledgerImportKinds).map(([value, label]) => ({ value, label })),
                ]}
              />
            </div>
            <div className="import-setup-row">
              <label htmlFor="import-documents">知识文档</label>
              <Select
                id="import-documents"
                aria-label="知识文档"
                mode="multiple"
                placeholder="选择一份或多份已授权文档"
                value={docs}
                onChange={setDocs}
                options={options}
                showSearch
                optionFilterProp="label"
                maxTagCount="responsive"
              />
            </div>
            <div className="import-setup-row">
              <label htmlFor="ledger-source">粘贴文本</label>
              <Input.TextArea
                id="ledger-source"
                autoComplete="off"
                spellCheck={false}
                value={text}
                onChange={(e) => setText(e.target.value)}
                autoSize={{ minRows: 3, maxRows: 7 }}
                placeholder="可粘贴交接说明、配置或表格。只在本次导入中使用。"
              />
            </div>
            <div className="local-import-actions">
              <Button
                icon={<FileArrowUpIcon />}
                disabled={working}
                onClick={() => void prepare(true)}
              >
                选择文件
              </Button>
              <Button
                type="primary"
                disabled={working || (!docs.length && !text.trim())}
                onClick={() => void prepare()}
              >
                本机预检
              </Button>
            </div>
            <small>
              可同时选择多份文件。支持
              Excel、CSV、Word、PDF、PPT、Markdown、文本、配置和图片。临时文件不会加入知识库。
            </small>
          </>
        ) : (
          <>
            <div className="local-import-footer">
              <strong>{job.filename}</strong>
              {!busy && (
                <Button disabled={working} onClick={() => void perform(() => api.discard(job.id))}>
                  重新选择资料
                </Button>
              )}
            </div>
            <small>
              {job.sourceCount} 处来源 · {job.passwordSources.length} 个密码引用 ·{' '}
              {job.origins?.filter((o) => o.pages).length ?? 0} 份需增强解析
            </small>
          </>
        )}
      </section>
      <section className="import-setup-group">
        <h2>模型服务</h2>
        {active ? (
          <>
            <div className="import-setup-row">
              <label htmlFor="import-provider">服务</label>
              <Select
                id="import-provider"
                aria-label="本次提取服务"
                disabled={busy || working}
                value={active.id}
                options={services.map((p) => ({ value: p.id, label: p.name }))}
                onChange={(id) => {
                  setProvider(id);
                  setModel(services.find((p) => p.id === id)!.defaultModel);
                }}
              />
            </div>
            <div className="import-setup-row">
              <label htmlFor="import-model">模型</label>
              <Select
                id="import-model"
                aria-label="本次提取模型"
                disabled={busy || working}
                value={model}
                onChange={setModel}
                options={active.models.map((value) => ({ value, label: value }))}
              />
            </div>
          </>
        ) : (
          <Alert type="info" title="请先在设置 → 工作台 Agent → 模型服务中添加并启用模型。" />
        )}
        {plan && !plan.detail && (
          <Alert
            type="info"
            title="已关闭台账详情读取。本次仅在本机比对已有台账，可在 Agent 授权策略中开启。"
          />
        )}
        {plan?.remote && job && (
          <Alert
            type="warning"
            showIcon
            title="确认本次外发范围"
            description={
              <>
                <p>
                  {job.origins?.map((o) => o.label).join('、')} · 本机已隔离{' '}
                  {job.passwordSources.length} 个密码。请检查未标注的敏感内容。
                </p>
                <p>
                  脱敏资料、纠偏指令和目标系统 {plan.count} 条非凭据台账摘要将交给 {active?.name}（
                  {active?.baseUrl}）。{plan.parser && '增强解析服务为 ' + plan.parser}
                </p>
                <Checkbox
                  checked={consent === plan.token}
                  onChange={(e) => setConsent(e.target.checked ? plan.token : '')}
                >
                  允许本次导入外发至上述服务
                </Checkbox>
              </>
            }
          />
        )}
        {error && <Alert type="error" title={error} />}
        {job?.error && <Alert type="error" title={job.error} />}
      </section>
      {job && (
        <footer className="import-setup-footer">
          <div className="import-setup-status" role="status">
            {busy && <Spin size="small" />}
            {job.progress.message}
          </div>
          {busy ? (
            <Button onClick={() => void perform(() => api.cancel(job.id))}>取消分析</Button>
          ) : (
            <Button
              type="primary"
              loading={working}
              disabled={!plan || (plan.remote && plan.token !== consent)}
              onClick={() => (plan?.riskToken ? setRisk(true) : void start())}
            >
              开始提取
            </Button>
          )}
          {busy && job.progress.total > 1 && (
            <Progress percent={Math.floor((100 * job.progress.completed) / job.progress.total)} />
          )}
        </footer>
      )}
      {risk && plan && (
        <Dialog
          title="高风险操作 · 上传未脱敏的图片或扫描件"
          onClose={() => setRisk(false)}
          description="图片和扫描件在上传前无法识别并遮盖密码，可能把明文凭据交给云端。建议先打码或使用本机解析服务。"
        >
          <p>{plan.parser}</p>
          <p>
            {job?.origins
              ?.filter((o) => o.pages)
              .map((o) => o.label)
              .join('、')}
          </p>
          <div className="modal-actions">
            <Button onClick={() => setRisk(false)}>返回检查</Button>
            <Button type="primary" danger loading={working} onClick={() => void start()}>
              确认上传未脱敏原件
            </Button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
