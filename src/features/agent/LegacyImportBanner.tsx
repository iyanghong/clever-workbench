import { Alert, Button, Space } from 'antd';
import { useEffect, useState } from 'react';
import type { LegacyImportInfo } from '../../ledger-import-types';
import { cleanIpcError } from '../../shared/ipc-error';
import { useVault } from '../vault/VaultProvider';

export function LegacyImportBanner({ onChange }: { onChange: () => Promise<unknown> }) {
  const vault = useVault();
  const [info, setInfo] = useState<LegacyImportInfo>({});
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const api = window.desktop.localLedgerImport;
  useEffect(() => {
    let live = true;
    api
      .legacyInfo()
      .then((i) => live && setInfo(i))
      .catch((e) => live && setError(cleanIpcError(e)));
    return () => {
      live = false;
    };
  }, []);
  const { service, directory } = info;
  async function handle(action: 'migrate' | 'ignore') {
    if (!service || busy) return;
    setBusy(true);
    setError('');
    try {
      if (action === 'migrate' && !(await vault.ensureUnlocked())) return;
      setInfo(await api.handleLegacy(action, service.token));
      if (action === 'migrate') {
        setNotice('服务已迁入。使用前请先在模型服务中确认云端外发告知。');
        await onChange();
      }
    } catch (e) {
      setError(cleanIpcError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {error && <Alert type="error" title={error} />}
      {notice && <Alert type="success" title={notice} closable />}
      {service && (
        <Alert
          type="info"
          title="发现旧版分析模型配置"
          description={
            <>
              <p style={{ overflowWrap: 'anywhere' }}>
                {service.name} · {service.model} · {service.baseUrl}
              </p>
              <p>确认迁入后，原密钥将由凭据库加密保存。迁移不会发起模型请求。</p>
              <Space wrap>
                <Button type="primary" loading={busy} onClick={() => void handle('migrate')}>
                  一键迁入模型服务
                </Button>
                <Button disabled={busy} onClick={() => void handle('ignore')}>
                  忽略此配置
                </Button>
              </Space>
            </>
          }
        />
      )}
      {directory && (
        <Alert
          type="info"
          closable
          title="旧版本的本机模型仍占用磁盘"
          description={
            <span style={{ overflowWrap: 'anywhere' }}>
              请先确认其他程序不再依赖这些文件，再手动清理目录 {directory}。工作台不会删除它们。
            </span>
          }
        />
      )}
    </>
  );
}
