import { Button, Checkbox, Input, Select } from 'antd';
import { SpaceGrant } from './SpacePermissions';
import { useState, useEffect } from 'react';
import type { KnowledgeCommand, KnowledgeSpace, SpaceAccess } from '../../knowledge-types';
import type { DocumentRecord } from '../../document-types';
import { Dialog } from '../../shared/Dialog';
import { inFolder } from './KnowledgeTree';

export type LibraryDialog =
  'mount' | 'configure' | 'migrate' | 'folder' | 'move' | 'relocate' | 'trash' | 'forget';
const titles: Record<LibraryDialog, string> = {
  mount: '添加知识空间',
  configure: '管理知识空间',
  migrate: '迁出历史文档',
  folder: '新建子目录',
  move: '重命名或移动',
  relocate: '重新定位文件',
  trash: '移入系统废纸篓',
  forget: '清理失联记录',
};
export function KnowledgeDialog({
  kind,
  space,
  directory,
  doc,
  recycled,
  onClose,
  submit,
}: {
  kind: LibraryDialog;
  space?: KnowledgeSpace;
  directory: string;
  doc?: DocumentRecord | null;
  recycled: number;
  onClose: () => void;
  submit: (command: KnowledgeCommand) => Promise<boolean>;
}) {
  const [original] = useState(doc);
  const [name, setName] = useState(
      kind === 'configure' ? space!.name : kind === 'move' ? (doc!.relativePath ?? '') : '',
    ),
    [mode, setMode] = useState<SpaceAccess>(
      kind === 'configure' ? space!.accessMode : 'read-write',
    ),
    [isDefault, setDefault] = useState(space?.isDefault ?? false),
    [discard, setDiscard] = useState(false),
    [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  type Rules = NonNullable<Extract<KnowledgeCommand, { type: 'configure' }>['rules']>;
  const [rules, setRules] = useState<Rules>();
  useEffect(() => {
    if (kind !== 'configure' || !space) return;
    let active = true;
    void window.desktop.agent
      .state()
      .then(({ settings }) => {
        if (active)
          setRules({
            agent: settings.authorizedSpaces[space.id] ?? [],
            automatic: space.autoEnhancedParse
              ? 'all'
              : (settings.enhancedParser.autoScanDirectories[space.id] ?? []),
          });
      })
      .catch((e) => {
        if (active) setError(String(e));
      });
    return () => {
      active = false;
    };
  }, [kind, space?.id]);
  async function send(command: KnowledgeCommand) {
    setBusy(true);
    setError('');
    try {
      if (await submit(command)) onClose();
    } catch (e) {
      setError(String(e).replace(/^(?:Error: |Error invoking remote method '[^']+': )+/, ''));
    } finally {
      setBusy(false);
    }
  }
  function save() {
    if (busy || (discard && !confirm)) return;
    const spaceId = space?.id ?? '';
    switch (kind) {
      case 'configure':
        return send({ type: kind, name, accessMode: mode, isDefault, spaceId, rules });
      case 'mount':
        return send({ type: kind, name, accessMode: mode });
      case 'migrate':
        return send({ type: kind, trash: discard ? 'discard' : 'export' });
      case 'folder':
        return send({ type: kind, spaceId, directory: inFolder(directory, name) });
      case 'move':
      case 'relocate':
        return send({ type: kind, id: doc!.id, target: name });
      case 'trash':
        return send({
          type: kind,
          id: original!.id,
          version: {
            relativePath: original!.relativePath!,
            contentHash: original!.contentHash!,
            fileMtime: original!.fileMtime!,
          },
        });
      case 'forget':
        return send({ type: kind, id: original!.id });
    }
  }
  return (
    <Dialog title={titles[kind]} error={error} closeDisabled={busy} onClose={onClose}>
      <form
        className="kb-fields"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy) void save();
        }}
      >
        {(kind === 'mount' || kind === 'configure') && (
          <>
            <label>
              空间名称
              <Input
                autoFocus
                required
                maxLength={100}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如，交付资料"
              />
            </label>
            <label>
              访问模式
              <Select
                aria-label="访问模式"
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'read-write', label: '可读写' },
                  { value: 'read-only', label: '只读' },
                ]}
              />
            </label>
            <p className="field-hint">
              原文件保存在本机文件夹。工作台备份仅含文件关联和空间设置，请另行备份原文件。
            </p>
            {kind === 'configure' && (
              <>
                <Checkbox
                  checked={isDefault}
                  onChange={(e) => setDefault(e.target.checked)}
                  disabled={space!.isDefault}
                >
                  用作新笔记的默认空间
                </Checkbox>
                {rules && (
                  <>
                    <SpaceGrant
                      space={space!}
                      value={rules.agent}
                      onChange={(agent) => setRules({ ...rules, agent })}
                    />
                    <SpaceGrant
                      mode="automatic"
                      space={space!}
                      value={rules.automatic}
                      onChange={(automatic) => setRules({ ...rules, automatic })}
                    />
                  </>
                )}
                <div className="kb-inline">
                  <Button
                    disabled={busy}
                    onClick={() => void send({ type: 'rebind', spaceId: space!.id })}
                  >
                    重新绑定本地目录
                  </Button>
                  {space!.bound && (
                    <Button
                      disabled={busy}
                      onClick={() => void send({ type: 'detach', spaceId: space!.id })}
                    >
                      卸载空间
                    </Button>
                  )}
                </div>
                <p className="field-hint">
                  卸载只断开本机目录，保留文件、标签和引用。重新绑定时请选择同一批资料。
                </p>
              </>
            )}
          </>
        )}
        {kind === 'migrate' && (
          <>
            <p>
              请选择一个本地目录。工作台将按系统分组导出 Markdown
              和相对路径图片，保留原有引用。重名文件会自动添加编号。
            </p>
            <p>迁出后，笔记和图片由你选择的文件夹保存。请为该文件夹单独设置备份或同步。</p>
            {!!recycled && (
              <>
                <p>
                  另有 {recycled} 份旧回收站文档，默认导出到 <code>_migrated_trash</code> 子目录。
                </p>
                <Checkbox
                  checked={discard}
                  onChange={(e) => {
                    setDiscard(e.target.checked);
                    setConfirm(false);
                  }}
                >
                  放弃旧回收站文档
                </Checkbox>
                {discard && (
                  <Checkbox checked={confirm} onChange={(e) => setConfirm(e.target.checked)}>
                    确认永久丢弃这 {recycled} 份旧文档
                  </Checkbox>
                )}
              </>
            )}
          </>
        )}
        {kind === 'folder' && (
          <label>
            子目录名称
            <Input required autoFocus value={name} onChange={(e) => setName(e.target.value)} />
          </label>
        )}
        {(kind === 'move' || kind === 'relocate') && (
          <label>
            空间内相对路径
            <Input
              required
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如，归档/部署说明.md"
            />
            <span className="field-hint">
              {kind === 'move'
                ? '保留扩展名，目标目录须已存在。移动 Markdown 时会复制相对路径图片并保留原图。'
                : '请填写同一空间内已存在的文件路径。原标签和引用将沿用。'}
            </span>
          </label>
        )}
        {kind === 'trash' && (
          <p>
            将原文件“{original?.relativePath}”移入系统废纸篓？文档标签和业务归属会从知识库移除。
          </p>
        )}
        {kind === 'forget' && (
          <p>清理“{doc?.relativePath}”的失联记录和标签？磁盘上的文件不会被删除。</p>
        )}
        <div className="modal-actions">
          <Button disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            type="primary"
            danger={kind === 'trash' || kind === 'forget' || discard}
            htmlType="submit"
            loading={busy}
            disabled={discard && !confirm}
          >
            {kind === 'mount'
              ? '选择文件夹'
              : kind === 'migrate'
                ? '选择目录并迁出'
                : kind === 'trash'
                  ? '移入废纸篓'
                  : kind === 'forget'
                    ? '清理记录'
                    : '保存'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
