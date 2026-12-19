import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Input, Tag } from 'antd';
import { PlusIcon } from '@phosphor-icons/react';
import type { ToolSource, SourceDraft } from '../../marketplace-types';
import { Dialog } from '../../shared/Dialog';
import { useVault } from '../vault/VaultProvider';

const empty: SourceDraft = {
  name: '',
  repoUrl: '',
  branch: 'main',
  subdir: '',
  enabled: true,
  authMode: 'none',
  transport: 'auto',
};
function edit({
  id,
  name,
  repoUrl,
  branch,
  subdir,
  transport,
  authMode,
  enabled,
}: ToolSource): SourceDraft {
  return { id, name, repoUrl, branch, subdir, transport, authMode, enabled };
}
export function SourcesDialog({
  sources,
  refresh,
  onClose,
}: {
  sources: ToolSource[];
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<SourceDraft>(),
    [deleting, setDeleting] = useState<ToolSource>();
  const [pending, setPending] = useState(''),
    [error, setError] = useState(''),
    [message, setMessage] = useState('');
  const { ensureUnlocked, status } = useVault();
  const api = window.desktop.marketplace;
  const token = useRef<HTMLInputElement>(null);
  const current = sources.find((s) => s.id === draft?.id);
  const busy = !!pending;
  function change(value: Partial<SourceDraft>) {
    setDraft((previous) => previous && { ...previous, ...value });
    setMessage('');
    setError('');
  }
  useEffect(() => {
    if (status.initialized && !status.unlocked && token.current) token.current.value = '';
  }, [status.initialized, status.unlocked]);
  async function perform(label: string, fn: () => Promise<void>) {
    setPending(label);
    setError('');
    setMessage('');
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    } finally {
      setPending('');
    }
  }
  function submit(test: boolean) {
    if (!draft) return;
    void perform(test ? '测试连接' : '保存工具源', async () => {
      if ((draft.authMode === 'token' || current?.hasToken) && !(await ensureUnlocked())) return;
      const input = { ...draft, token: token.current?.value || undefined };
      if (test) {
        const count = await api.testSource(input);
        setMessage('连接成功，读取到 ' + count + ' 个工具。');
        return;
      }
      const source = await api.saveSource(input);
      await refresh();
      setDraft(undefined);
      setMessage(source.lastError ? '源已保存，同步失败。' + source.lastError : '已保存工具源。');
    });
  }
  function close() {
    if (busy) return;
    if (deleting) {
      setDeleting(undefined);
      setError('');
      return;
    }
    if (draft) {
      setDraft(undefined);
      setError('');
      setMessage('');
      return;
    }
    onClose();
  }
  return (
    <Dialog
      title="管理工具源"
      onClose={close}
      error={error}
      closeDisabled={busy}
      className="modal tool-dialog sources-dialog"
    >
      {deleting ? (
        <>
          <p>删除「{deleting.name}」及本机保存的访问凭据和索引？已安装的工具会保留。</p>
          <div className="modal-actions">
            <Button disabled={busy} onClick={close}>
              取消
            </Button>
            <Button
              danger
              type="primary"
              loading={busy}
              onClick={() =>
                void perform('删除', async () => {
                  if (deleting.hasToken && !(await ensureUnlocked())) return;
                  await api.removeSource(deleting.id);
                  await refresh();
                  setDeleting(undefined);
                })
              }
            >
              确认删除
            </Button>
          </div>
        </>
      ) : draft ? (
        <form
          className="source-editor"
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            submit(false);
          }}
        >
          <label>
            源名称
            <Input
              required
              autoFocus
              maxLength={100}
              value={draft.name}
              placeholder="例如，研发团队"
              onChange={(e) => change({ name: e.target.value })}
            />
          </label>
          <label>
            Git 仓库地址
            <Input
              required
              value={draft.repoUrl}
              spellCheck={false}
              placeholder="HTTPS、SSH 或静态目录地址"
              onChange={(e) => change({ repoUrl: e.target.value })}
            />
          </label>
          <div className="source-pair">
            <label>
              分支或标签
              <Input
                value={draft.branch}
                placeholder="main"
                onChange={(e) => change({ branch: e.target.value })}
              />
            </label>
            <label>
              子目录
              <Input
                value={draft.subdir}
                placeholder="留空表示仓库根目录"
                onChange={(e) => change({ subdir: e.target.value })}
              />
            </label>
          </div>
          <div className="source-pair">
            <label>
              拉取方式
              <select
                value={draft.transport}
                onChange={(e) => change({ transport: e.target.value as SourceDraft['transport'] })}
              >
                <option value="auto">自动选择</option>
                <option value="https">HTTPS 直连</option>
                <option value="git-cli">本机 Git</option>
              </select>
            </label>
            <label>
              访问凭据
              <select
                value={draft.authMode}
                onChange={(e) => change({ authMode: e.target.value as SourceDraft['authMode'] })}
              >
                <option value="none">无 Token / SSH 密钥</option>
                <option value="token">加密保存 Token</option>
                <option value="git-credential">Git 凭据助手</option>
              </select>
            </label>
          </div>
          {draft.authMode === 'token' ? (
            <>
              <label>
                访问 Token
                <input
                  ref={token}
                  type="password"
                  autoComplete="new-password"
                  maxLength={8192}
                  placeholder={current?.hasToken ? '已保存，留空保留原值' : '输入只读 Token'}
                />
              </label>
              {current?.hasToken && (
                <Button type="link" onClick={() => change({ authMode: 'none' })}>
                  清除已保存的 Token
                </Button>
              )}
            </>
          ) : (
            current?.hasToken && <p>保存后会移除原有 Token。</p>
          )}
          <Checkbox
            checked={draft.enabled}
            onChange={(event) => change({ enabled: event.target.checked })}
          >
            启用工具源并在保存时同步
          </Checkbox>
          <div className="modal-actions">
            <Button disabled={busy} onClick={close}>
              取消
            </Button>
            <Button loading={pending === '测试连接'} disabled={busy} onClick={() => submit(true)}>
              测试连接
            </Button>
            <Button
              type="primary"
              htmlType="submit"
              disabled={busy}
              loading={pending === '保存工具源'}
            >
              保存工具源
            </Button>
          </div>
        </form>
      ) : (
        <>
          <p>索引保存在本机。停用工具源后，已安装的工具仍可离线使用。</p>
          {sources.map((source) => (
            <section key={source.id} className="source-row">
              <div>
                <strong>{source.name}</strong>
                {source.builtin && <Tag>预置</Tag>}
                {source.hasToken && <Tag>已加密</Tag>}
                <div>{source.repoUrl}</div>
                <small>
                  {source.branch} · {source.subdir || '根目录'} ·{' '}
                  {source.registry?.tools.length ?? 0} 个工具
                </small>
                {source.lastError && <p className="tool-error">{source.lastError}</p>}
              </div>
              <div className="source-controls">
                <Button
                  type="text"
                  disabled={busy}
                  aria-label={'编辑 ' + source.name}
                  onClick={() =>
                    void perform('编辑', async () => {
                      if (!source.hasToken || (await ensureUnlocked())) setDraft(edit(source));
                    })
                  }
                >
                  编辑
                </Button>
                <Button
                  type="text"
                  disabled={busy}
                  aria-label={(source.enabled ? '停用 ' : '启用 ') + source.name}
                  onClick={() =>
                    void perform('切换', async () => {
                      if (source.hasToken && !(await ensureUnlocked())) return;
                      await api.saveSource({ ...edit(source), enabled: !source.enabled });
                      await refresh();
                    })
                  }
                >
                  {source.enabled ? '停用' : '启用'}
                </Button>
                {!source.builtin && (
                  <Button
                    type="text"
                    disabled={busy}
                    danger
                    aria-label={'删除 ' + source.name}
                    onClick={() => setDeleting(source)}
                  >
                    删除
                  </Button>
                )}
              </div>
            </section>
          ))}
          <div className="modal-actions">
            <Button
              type="primary"
              icon={<PlusIcon />}
              disabled={busy}
              onClick={() => {
                setDraft({ ...empty });
                setMessage('');
                setError('');
              }}
            >
              新增工具源
            </Button>
          </div>
        </>
      )}
      {message && <p role="status">{message}</p>}
      {busy && <p role="status">正在{pending}…</p>}
    </Dialog>
  );
}
