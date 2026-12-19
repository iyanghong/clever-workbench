import { findTool } from './registry';
import { useEffect, useState } from 'react';
import { Button, Checkbox, Tag } from 'antd';
import { Dialog } from '../../shared/Dialog';
import type { InstallPreview, InstalledTool, ToolManifest } from '../../marketplace-types';

const labels: Record<string, string> = {
  storage: '保存独立偏好',
  clipboard: '读写剪贴板',
  'file-read': '读取手选文件',
  'file-write': '保存手选文件',
  'tools:invoke': '调用全部工具',
  'host:ui:navigate': '打开工作台页面',
  'host:tasks:read': '读取任务',
  'host:tasks:write': '创建任务',
  'host:ledger:read': '读取台账摘要',
  'host:documents:read': '读取技术文档',
  'host:documents:write': '创建技术文档',
  'host:search:read': '搜索工作台',
};
function permissionLabel(key: string) {
  const [kind, id, name] = key.split(':');
  if (kind !== 'tool') return labels[key] ?? key;
  const title = findTool(id)?.title ?? id;
  return name === 'open'
    ? '打开' + title
    : '调用 ' + title + ' · ' + (name === '*' ? '全部动作' : name);
}
function Declarations({ tool, previous }: { tool: ToolManifest; previous?: string[] }) {
  return (
    <dl className="tool-metadata">
      <dt>声明权限</dt>
      <dd>
        {tool.permissions.length
          ? tool.permissions.map((permission) => (
              <Tag key={permission} title={permission}>
                {previous && !previous.includes(permission) && '新增 · '}
                {permissionLabel(permission)}
              </Tag>
            ))
          : '无'}
      </dd>
      <dt>可调用动作</dt>
      <dd>
        {tool.actions.length
          ? tool.actions.map((action) => (
              <div key={action.name}>
                {action.title} · {action.mode === 'ui' ? '打开界面' : '无头执行'} ·{' '}
                {action.effect === 'read' ? '只读' : '写入'} <code>{action.name}</code>
              </div>
            ))
          : '无'}
      </dd>
    </dl>
  );
}
export function ToolDetails({
  tool,
  onClose,
  returnFocus,
}: {
  tool: {
    id: string;
    title: string;
    description: string;
    version: string;
    external?: InstalledTool;
  };
  onClose: () => void;
  returnFocus?: HTMLElement | null;
}) {
  const [builtin, setBuiltin] = useState<ToolManifest>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (tool.external || tool.id === 'zip-text') return;
    let current = true;
    void window.desktop.marketplace
      .builtinManifest(tool.id)
      .then((value) => {
        if (current) setBuiltin(value);
      })
      .catch(() => {
        if (current) setError('无法读取随应用安装的离线包。');
      });
    return () => {
      current = false;
    };
  }, [tool.id, tool.external]);
  return (
    <Dialog
      error={error}
      title="工具详情"
      onClose={onClose}
      returnFocus={returnFocus}
      className="modal tool-dialog"
    >
      <h3>
        {tool.title} · v{tool.version}
      </h3>
      <p>{tool.description}</p>
      <dl className="tool-metadata">
        <dt>工具 ID</dt>
        <dd>{tool.id}</dd>
        <dt>来源</dt>
        <dd>{tool.external?.sourceName ?? '内置'}</dd>
        {tool.external && (
          <>
            <dt>作者</dt>
            <dd>{tool.external.author}</dd>
            <dt>SHA-256</dt>
            <dd>
              <code>{tool.external.packageHash}</code>
            </dd>
          </>
        )}
      </dl>
      {tool.external ? (
        <Declarations tool={tool.external} />
      ) : (
        <p>
          随工作台安装和更新，无法卸载。
          {tool.id === 'zip-text' && '需要本机文件处理能力，无法导出。'}
        </p>
      )}
      {builtin && (
        <>
          <h3>离线包能力</h3>
          <Declarations tool={builtin} />
        </>
      )}
    </Dialog>
  );
}
const kinds = {
  install: '新增安装',
  upgrade: '升级',
  reinstall: '重装',
  downgrade: '降级',
  'builtin-skip': '已内置，跳过',
  invalid: '校验失败',
};
export function InstallDialog({
  preview,
  onClose,
  submit,
  busy,
  error,
  returnFocus,
}: {
  preview: InstallPreview;
  onClose: () => void;
  submit: (ids: string[]) => void;
  busy: boolean;
  error: string;
  returnFocus?: HTMLElement | null;
}) {
  const [ids, setIds] = useState(() =>
    preview.items
      .filter(
        (i) =>
          !['builtin-skip', 'invalid', 'downgrade'].includes(i.kind) ||
          (!preview.bundle && i.kind === 'downgrade'),
      )
      .map((i) => i.id),
  );
  return (
    <Dialog
      title={preview.bundle ? '导入工具合集' : '确认导入工具'}
      className="modal tool-dialog"
      onClose={onClose}
      closeDisabled={busy}
      error={error}
      returnFocus={returnFocus}
    >
      <p>来自{preview.sourceName}。工具在断网沙箱中运行。请核对来源和权限，安装后可立即使用。</p>
      {preview.items.map((item) => (
        <section className="install-item" key={item.id}>
          <h3>
            {preview.bundle && (
              <Checkbox
                aria-label={'安装 ' + item.name}
                checked={ids.includes(item.id)}
                disabled={busy || !item.manifest || item.kind === 'builtin-skip'}
                onChange={(e) =>
                  setIds(e.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id))
                }
              />
            )}
            {item.name} <Tag>{kinds[item.kind]}</Tag>
          </h3>
          <div>
            {item.id} · {item.previous && 'v' + item.previous + ' → '}v{item.version}{' '}
            {item.manifest && ' · ' + item.manifest.author}
          </div>
          {item.error ? (
            <p className="tool-error">{item.error}</p>
          ) : (
            item.manifest && (
              <>
                <p>{item.manifest.description}</p>
                {item.changelog && <p>版本说明　{item.changelog}</p>}
                <p className="tool-hash">
                  SHA-256 {preview.verified ? '已核对索引' : '文件摘要'} <code>{item.sha256}</code>
                </p>
                <Declarations tool={item.manifest} previous={item.previousPermissions} />
              </>
            )
          )}
        </section>
      ))}
      <div className="modal-actions">
        <Button onClick={onClose} disabled={busy}>
          取消
        </Button>
        <Button type="primary" disabled={!ids.length} loading={busy} onClick={() => submit(ids)}>
          {busy
            ? '正在安装…'
            : preview.bundle
              ? '安装所选工具（' + ids.length + '）'
              : '确认' +
                (preview.items[0].kind === 'install' ? '安装' : kinds[preview.items[0].kind])}
        </Button>
      </div>
    </Dialog>
  );
}
