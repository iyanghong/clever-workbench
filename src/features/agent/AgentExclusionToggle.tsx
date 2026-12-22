import { useCallback, useEffect, useState } from 'react';
import { Button, Tooltip } from 'antd';
import { ShieldCheckIcon, ShieldSlashIcon } from '@phosphor-icons/react';
import { cleanIpcError } from '../../shared/ipc-error';
import './agent.css';

export function AgentExclusionToggle({
  kind,
  id,
  onError,
}: {
  kind: 'system' | 'document';
  id: string;
  onError?: (message: string) => void;
}) {
  const [excluded, setExcluded] = useState(false);
  const [busy, setBusy] = useState(false);

  const sync = useCallback(async () => {
    try {
      const state = await window.desktop.agent.state();
      const list =
        kind === 'system' ? state.settings.excludedSystemIds : state.settings.excludedDocumentIds;
      setExcluded(list.includes(id));
    } catch {
      /* Ignore transient load errors. */
    }
  }, [kind, id]);

  useEffect(() => {
    void sync();
    return window.desktop.agent.onEvent((event) => {
      if (event.kind === 'state-changed') void sync();
    });
  }, [sync]);

  const label = excluded ? '已禁止 Agent 读取与索引（点击恢复允许）' : '禁止 Agent 读取与索引';
  const short = excluded ? '已排除 Agent' : '排除 Agent';

  return (
    <Tooltip title={label}>
      <Button
        htmlType="button"
        type="text"
        size="small"
        className={`agent-exclusion-btn ${excluded ? 'excluded' : ''}`}
        aria-label={label}
        aria-pressed={excluded}
        disabled={busy}
        icon={excluded ? <ShieldSlashIcon size={15} /> : <ShieldCheckIcon size={15} />}
        onClick={async () => {
          setBusy(true);
          try {
            const next = await window.desktop.agent.setExcluded(kind, id, !excluded);
            const list = kind === 'system' ? next.excludedSystemIds : next.excludedDocumentIds;
            setExcluded(list.includes(id));
          } catch (cause) {
            onError?.(cleanIpcError(cause));
          } finally {
            setBusy(false);
          }
        }}
      >
        {short}
      </Button>
    </Tooltip>
  );
}
