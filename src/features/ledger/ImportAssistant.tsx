import { createContext, useContext, useEffect, useState, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Alert, Button, Checkbox, Input, Select } from 'antd';
import type { LedgerImportState, ImportDraft, ImportPlan } from '../../ledger-import-types';
import type { ModelProvider } from '../../agent-types';
import { cleanIpcError } from '../../shared/ipc-error';
import { useVault } from '../vault/VaultProvider';

type Panel = {
  id: string;
  open: boolean;
  dedicated: boolean;
  outlet: HTMLDivElement | null;
  attach: (el: HTMLDivElement | null) => void;
  bind: (id: string) => void;
  switchMode: (dedicated: boolean) => void;
  show: () => void;
};
const Context = createContext<Panel | null>(null);
export function useImportPanel() {
  return useContext(Context)!;
}
export function ImportPanelProvider({
  children,
  open,
  setOpen,
}: {
  children: ReactNode;
  open: boolean;
  setOpen: (v: boolean) => void;
}) {
  const [id, bind] = useState('');
  const [dedicated, switchMode] = useState(true);
  const [outlet, attach] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!id) return;
    switchMode(true);
    if (window.innerWidth > 960) setOpen(true);
    return () => setOpen(false);
  }, [id, setOpen]);
  return (
    <Context.Provider
      value={{
        id,
        open,
        dedicated: !!id && dedicated,
        outlet,
        attach,
        bind,
        switchMode,
        show: () => {
          switchMode(true);
          setOpen(true);
        },
      }}
    >
      {children}
    </Context.Provider>
  );
}

export function ImportAssistant({
  job,
  candidates,
  newEnvironments,
  activeId,
  disabled,
}: ImportDraft & { job: LedgerImportState; activeId?: string; disabled: boolean }) {
  const { bind, outlet } = useImportPanel();
  const vault = useVault();
  const api = window.desktop.localLedgerImport;
  const [command, setCommand] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [choose, setChoose] = useState(!job.providerId);
  const [providers, setProviders] = useState<ModelProvider[]>([]);
  const [model, setModel] = useState('');
  const [providerId, setProvider] = useState('');
  const [plan, setPlan] = useState<ImportPlan>();
  const [consent, setConsent] = useState('');
  const feed = useRef<HTMLDivElement>(null);
  const running = job.refining || busy;
  useEffect(() => {
    bind(job.id);
    return () => bind('');
  }, [job.id, bind]);
  useEffect(() => {
    if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [job.conversation, outlet, running]);
  useEffect(() => {
    setCommand('');
  }, [job.lockVersion]);
  useEffect(() => {
    let live = true;
    if (choose)
      window.desktop.agent
        .state()
        .then((state) => {
          if (!live) return;
          const list = state.providers.filter((p) => p.enabled);
          const active =
            list.find((p) => p.id === (job.providerId ?? state.settings.defaultProviderId)) ??
            list[0];
          setProviders(list);
          if (active) {
            setProvider(active.id);
            setModel(active.defaultModel);
          }
        })
        .catch((e) => live && setError(cleanIpcError(e)));
    return () => {
      live = false;
    };
  }, [choose, job.providerId]);
  useEffect(() => {
    let live = true;
    setConsent('');
    setPlan(undefined);
    if (!choose || !providerId || !model) return;
    setError('');
    api
      .plan({ id: job.id, providerId, model })
      .then((p) => {
        if (live) setPlan(p);
      })
      .catch((e) => live && setError(cleanIpcError(e)));
    return () => {
      live = false;
    };
  }, [choose, job.id, providerId, model]);
  if (!outlet) return null;
  const locked = disabled || running || (choose && (!plan || (plan.remote && !consent)));
  async function perform(fn: () => Promise<unknown>) {
    setError('');
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setError(cleanIpcError(e));
    } finally {
      setBusy(false);
    }
  }
  function send(value: string) {
    if (locked || !value.trim()) return;
    void perform(async () => {
      if (choose && plan?.needsKey && !(await vault.ensureUnlocked())) return;
      await api.refine({
        id: job.id,
        candidates,
        newEnvironments,
        revision: job.revision ?? 0,
        command: value.trim(),
        selection: choose ? { id: job.id, providerId, model, consent } : undefined,
      });
      setCommand('');
      setChoose(false);
    });
  }
  const canUndo =
    job.undoToken &&
    JSON.stringify([job.candidates, job.environments ?? []]) ===
      JSON.stringify([candidates, newEnvironments]);
  const provider = providers.find((p) => p.id === providerId);
  return createPortal(
    <>
      <div className="import-chat-feed" role="log" ref={feed}>
        <p>本次对话仅在内存中保留。可以要求合并连接、批量改环境，或追问来源。请勿输入密码。</p>
        {job.conversation?.map((item, i) => (
          <div className={'import-chat-message ' + item.role} key={i}>
            <strong>{item.role === 'user' ? '我' : '工作台 Agent'}</strong>
            <p>{item.content}</p>
          </div>
        ))}
        {canUndo && (
          <Button
            size="small"
            disabled={running || disabled}
            onClick={() => void perform(() => api.undo(job.id, job.undoToken!))}
          >
            撤销此次调整
          </Button>
        )}
        {running && <p role="status">正在核对来源和候选…</p>}
      </div>
      {error && <Alert type="error" title={error} closable onClose={() => setError('')} />}
      {choose ? (
        <>
          {!providers.length && <p>请在设置中启用模型服务。</p>}
          <Select
            aria-label="纠偏模型服务"
            value={providerId}
            disabled={running}
            options={providers.map((p) => ({ value: p.id, label: p.name }))}
            onChange={(id) => {
              setProvider(id);
              setModel(providers.find((p) => p.id === id)!.defaultModel);
            }}
          />
          <Select
            aria-label="纠偏模型"
            value={model}
            disabled={running}
            options={provider?.models.map((value) => ({ value, label: value }))}
            onChange={setModel}
          />
          {plan?.remote && (
            <Checkbox
              checked={consent === plan.token}
              onChange={(e) => setConsent(e.target.checked ? plan.token : '')}
            >
              确认将脱敏来源、校对草稿、纠偏对话和 {plan.count} 条非凭据台账摘要发至{' '}
              {provider?.baseUrl}
            </Checkbox>
          )}
        </>
      ) : (
        <Button size="small" type="text" disabled={running} onClick={() => setChoose(true)}>
          {job.model} · 切换服务
        </Button>
      )}
      <Input.TextArea
        aria-label="导入纠偏指令"
        autoComplete="off"
        value={command}
        disabled={running}
        maxLength={8000}
        autoSize={{ minRows: 3, maxRows: 7 }}
        onChange={(e) => setCommand(e.target.value)}
        placeholder="例如，把主备库合并为一个数据库"
        onPressEnter={(e) => {
          if (!e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send(command);
          }
        }}
      />
      <div className="local-import-actions">
        {job.refining ? (
          <Button onClick={() => void api.stopRefinement(job.id)}>停止调整</Button>
        ) : (
          <>
            {activeId && (
              <Button
                disabled={locked}
                onClick={() => send('请对候选 ' + activeId + ' 建议区分名称并改名，避开同名冲突。')}
              >
                建议区分名称
              </Button>
            )}
            <Button
              type="primary"
              disabled={locked || !command.trim()}
              onClick={() => send(command)}
            >
              发送纠偏指令
            </Button>
          </>
        )}
      </div>
    </>,
    outlet,
  );
}
