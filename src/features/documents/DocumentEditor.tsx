import { FilePreview } from './FilePreview';
import { textFile, type KnowledgeLocator } from '../../knowledge-types';
import { documentTags, parentOf } from './KnowledgeTree';
import { TextEditor } from './TextEditor';
import type { LibraryDialog } from './KnowledgeDialogs';
import { markNewRecordChanged } from '../../shared/new-record';
import { App, Button, Card, Dropdown, Empty, Input, Select } from 'antd';
import { useEffect, useRef, useState } from 'react';
import {
  NotePencilIcon,
  PlusIcon,
  MagnifyingGlassIcon,
  TrashIcon,
  ArrowUpRightIcon,
  XIcon,
  ArrowCounterClockwiseIcon,
  ArrowsOutSimpleIcon,
  ArrowsInSimpleIcon,
  ListBulletsIcon,
  DownloadSimpleIcon,
  CheckCircleIcon,
  CaretDownIcon,
  FolderSimpleIcon,
} from '@phosphor-icons/react';
import { DocumentOutline, useDocumentOutline } from './DocumentOutline';
import type { ModuleProps } from '../../app/modules';
import type { Snapshot } from '../../types';
import type { DocumentEdit, DocumentRecord } from '../../document-types';
import { exportFormatLabels, type ExportFormat } from '../../export-types';
import { Editor } from '../../components/Editor';
import { ContextPicker, contextLabel } from '../../shared/ContextPicker';
import { useAutosave } from '../../shared/useAutosave';
import { useSaveGroup } from '../../shared/useSaveGroup';
import { dateLabel } from '../../domain';
import { Dialog } from '../../shared/Dialog';
import { GuidanceButton } from '../guidance/Guidance';
import { AgentExclusionToggle } from '../agent/AgentExclusionToggle';
import { DocumentAgentMenu } from '../agent/AgentLauncher';

function formatSize(size = 0) {
  return size < 1024
    ? size + ' B'
    : size < 1024 * 1024
      ? (size / 1024).toFixed(1) + ' KB'
      : (size / 1024 / 1024).toFixed(1) + ' MB';
}

export function DocumentEditor({
  document,
  routeHeading,
  locator,
  snapshot,
  navigate,
  registerFlush,
  focused,
  onToggleFocus,
  onSnapshot,
  onError,
  onDocument,
  openDialog,
  setContext,
}: {
  document: DocumentRecord;
  openDialog: (name: LibraryDialog) => void;
  routeHeading?: string;
  locator?: KnowledgeLocator;
  setContext: ModuleProps['setContext'];
  snapshot: Snapshot;
  navigate: ModuleProps['navigate'];
  registerFlush: ModuleProps['registerFlush'];
  focused: boolean;
  onToggleFocus: () => void;
  onSnapshot: (snapshot: Snapshot) => void;
  onError: (message: string) => void;
  onDocument: (document: DocumentRecord | null) => void;
}) {
  const editorFlush = useRef(() => {});
  const pending = useRef<Promise<void>>(Promise.resolve());
  const baseline = useRef({
    contentHash: document.contentHash,
    fileMtime: document.fileMtime,
    relativePath: document.relativePath,
  });
  const savedBody = useRef(document.markdown);
  const [conflict, setConflict] = useState<DocumentRecord | null>(null);
  const [busy, setBusy] = useState(false),
    [dialogError, setDialogError] = useState('');
  const [source, setSource] = useState(document.extension === 'csv' && !document.fileSize);
  const [target, setTarget] = useState<string>(),
    [importOpen, setImportOpen] = useState(false);
  const summary = snapshot.documents.find((d) => d.id === document.id) ?? document;
  const space = snapshot.knowledgeSpaces?.find((s) => s.id === document.spaceId);
  const legacy = !document.spaceId;
  const markdown = legacy || document.extension === 'md' || document.extension === 'markdown';
  const editable = !!(
    space?.ready &&
    space.accessMode === 'read-write' &&
    !document.missingAt &&
    !document.fileError &&
    textFile(document.extension)
  );
  const focusLabel = focused
    ? '退出专注'
    : editable && (document.extension !== 'csv' || source)
      ? '专注编辑'
      : '专注查看';
  const owners = [
    ...snapshot.services.filter((s) => s.documentIds?.includes(document.id)),
    ...snapshot.deploymentNodes.filter((n) => n.documentIds?.includes(document.id)),
    ...snapshot.operations.filter((o) => o.documentId === document.id),
  ];
  const form = useAutosave<DocumentEdit>(
    {
      title: document.title,
      tags: document.tags,
      markdown: document.markdown,
      content: document.content,
      projectId: document.projectId,
      systemId: document.systemId,
      environmentId: document.environmentId,
      resourceId: document.resourceId,
    },
    async (value) => {
      try {
        if (!editable && value.markdown !== savedBody.current)
          throw Error('当前目录无法写入，请重新连接知识空间再试。');
        const result = await window.desktop.mutate(
          editable
            ? { ...value, ...baseline.current, type: 'document.edit', id: document.id }
            : {
                type: 'document.properties',
                id: document.id,
                title: value.title,
                systemId: value.systemId,
                environmentId: value.environmentId,
                resourceId: value.resourceId,
                projectId: value.projectId,
                tags: value.tags,
              },
        );
        const updated = result.snapshot.documents.find((row) => row.id === document.id)!;
        savedBody.current = value.markdown;
        baseline.current = {
          fileMtime: updated.fileMtime,
          contentHash: updated.contentHash,
          relativePath: updated.relativePath,
        };
        onSnapshot(result.snapshot);
      } catch (e) {
        if (String(e).includes('外部修改')) setConflict(await window.desktop.document(document.id));
        throw e;
      }
    },
    onError,
    pending,
    editorFlush,
  );
  useEffect(() => {
    if (legacy) return;
    const current = baseline.current;
    if (
      current.contentHash === summary.contentHash &&
      current.fileMtime === summary.fileMtime &&
      document.missingAt === summary.missingAt &&
      current.relativePath === summary.relativePath &&
      !(document.fileError && space?.ready && !summary.missingAt)
    )
      return;
    let active = true;
    void pending.current
      .then(async () => {
        if (!active) return;
        editorFlush.current();
        const next = await window.desktop.document(document.id);
        if (!active) return;
        editorFlush.current();
        if (form.dirty.current) setConflict(next);
        else if (
          next.markdown !== document.markdown ||
          next.contentHash !== document.contentHash ||
          next.fileMtime !== document.fileMtime ||
          next.relativePath !== document.relativePath ||
          next.missingAt !== document.missingAt ||
          next.fileError !== document.fileError
        )
          onDocument(next);
      })
      .catch((e) => onError(String(e)));
    return () => {
      active = false;
    };
  }, [
    summary.contentHash,
    summary.fileMtime,
    summary.relativePath,
    summary.missingAt,
    space?.ready,
  ]);
  async function resolveConflict(mode: 'copy' | 'disk' | 'overwrite') {
    if (!conflict || busy) return;
    setDialogError('');
    setBusy(true);
    try {
      if (mode === 'copy') {
        const draft = form.value;
        const result = await window.desktop.mutate({
          type: 'document.create',
          spaceId: document.spaceId,
          directory: parentOf(document.relativePath),
          initial: {
            title: (draft.title || '笔记') + ' 副本',
            markdown: draft.markdown,
            content: draft.content,
          },
          extension: document.extension,
          tags: draft.tags,
          projectId: draft.projectId,
          context: {
            systemId: draft.systemId,
            environmentId: draft.environmentId,
            resourceId: draft.resourceId,
          },
        });
        onSnapshot(result.snapshot);
        onDocument(await window.desktop.document(result.createdId!));
      } else if (mode === 'disk') onDocument(await window.desktop.document(document.id));
      else {
        baseline.current = {
          contentHash: conflict.contentHash,
          fileMtime: conflict.fileMtime,
          relativePath: conflict.relativePath,
        };
        await form.flush();
        setConflict(null);
      }
      onError('');
    } catch (e) {
      setDialogError(String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    setContext({
      systemId: form.value.systemId,
      environmentId: form.value.environmentId,
      resourceId: form.value.resourceId,
      projectId: form.value.projectId,
      noteTarget:
        space?.ready && space.accessMode === 'read-write'
          ? { spaceId: space.id, directory: parentOf(document.relativePath) }
          : undefined,
      pageObject: document.deletedAt
        ? null
        : { kind: 'document', id: document.id, title: form.value.title || '未命名文档' },
    });
  }, [
    document.id,
    document.deletedAt,
    form.value.title,
    form.value.systemId,
    form.value.environmentId,
    form.value.resourceId,
    form.value.projectId,
  ]);
  const latest = useRef(form.value);
  latest.current = form.value;
  const sectionRef = useRef<HTMLElement>(null);
  const outline = useDocumentOutline(sectionRef, focused);
  const scrolledHeadingRef = useRef<string>('');
  useEffect(() => {
    const targetHeading = routeHeading?.trim();
    if (!targetHeading) return;
    const key = `${document.id}:${targetHeading}`;
    if (scrolledHeadingRef.current === key) return;
    const normalize = (s: string) =>
      s
        .replace(/^\s*#{1,6}\s+/, '')
        .trim()
        .toLowerCase();
    const leaf = normalize(targetHeading.split(' / ').at(-1) ?? targetHeading);
    const full = normalize(targetHeading);
    const match =
      outline.headings.find((h) => normalize(h.text) === leaf) ??
      outline.headings.find((h) => normalize(h.text) === full) ??
      outline.headings.find(
        (h) => normalize(h.text).includes(leaf) || leaf.includes(normalize(h.text)),
      );
    if (match) {
      scrolledHeadingRef.current = key;
      outline.navigate(match.id);
    }
  }, [document.id, routeHeading, outline.headings, outline.navigate]);
  const { message } = App.useApp();
  const exportTrigger = useRef<HTMLButtonElement>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  useEffect(() => registerFlush(form.flush), [registerFlush, form.flush]);
  const [propertiesOpen, setPropertiesOpen] = useState(false);
  const deleted = legacy;
  const command = async (type: 'approve' | 'open' | 'reveal') => {
    try {
      await form.flush();
      const result = await window.desktop.knowledge.execute(
        type === 'approve'
          ? { type, id: document.id, hash: summary.contentHash! }
          : { type, id: document.id },
      );
      if (result) onSnapshot(result.snapshot);
    } catch (e) {
      onError(String(e));
    }
  };
  async function extract(systemId?: string | null) {
    if (!systemId) {
      setImportOpen(true);
      return;
    }
    try {
      setBusy(true);
      setDialogError('');
      await form.flush();
      await window.desktop.knowledge.ledger(document.id, systemId);
      setImportOpen(false);
      await navigate({ module: 'ledger', objectId: systemId, section: 'knowledge-import' });
    } catch (e) {
      if (importOpen) setDialogError(String(e));
      else onError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const scopeName = contextLabel(snapshot, form.value) || '通用文档';
  async function exportDocument(format: ExportFormat) {
    if (busy || exporting) return;
    exportTrigger.current?.focus({ preventScroll: true });
    setExporting(true);
    onError('');
    try {
      const target = await window.desktop.exportDocument(document.id, format);
      if (target) void message.success(`已导出 ${exportFormatLabels[format]} 文件`);
    } catch (cause) {
      onError(String(cause));
    } finally {
      setExporting(false);
    }
  }
  return (
    <section
      ref={sectionRef}
      className="document-editor"
      aria-label="文档详情"
      data-outline={focused && outline.open ? outline.layout : undefined}
    >
      <header className="document-heading">
        <div className="document-title-row">
          <Input
            className="document-title"
            aria-label="文档标题"
            placeholder="未命名文档"
            title={form.value.title || undefined}
            value={form.value.title}
            disabled={deleted}
            onChange={(event) => form.change({ ...form.value, title: event.target.value })}
          />
          <div className="document-header-actions">
            {markdown && !document.missingAt && !document.fileError && (
              <Dropdown
                trigger={['click']}
                placement="bottomRight"
                autoFocus
                open={exportMenuOpen}
                onOpenChange={setExportMenuOpen}
                disabled={busy || exporting}
                menu={{
                  'aria-label': '导出格式',
                  onKeyDown: (event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      setExportMenuOpen(false);
                      exportTrigger.current?.focus({ preventScroll: true });
                    }
                  },
                  items: (['pdf', 'docx', 'markdown'] as const).map((format) => ({
                    key: format,
                    label: exportFormatLabels[format],
                    onClick: () => void exportDocument(format),
                  })),
                }}
              >
                <Button
                  ref={exportTrigger}
                  type="text"
                  className="document-action"
                  aria-label={exporting ? '正在导出…' : '导出文档'}
                  title="导出文档"
                  icon={<DownloadSimpleIcon size={15} />}
                  aria-haspopup="menu"
                  aria-expanded={exportMenuOpen}
                  disabled={busy}
                  aria-busy={exporting}
                  aria-disabled={busy || exporting}
                  loading={exporting}
                  onKeyDown={(event) => {
                    if (!exporting && event.key === 'ArrowDown') {
                      event.preventDefault();
                      setExportMenuOpen(true);
                    }
                  }}
                >
                  <span>
                    {exporting ? (
                      '正在导出…'
                    ) : (
                      <>
                        导出<span className="document-action-suffix">文档</span>
                      </>
                    )}
                  </span>
                </Button>
              </Dropdown>
            )}
            {focused && markdown && (
              <Button
                htmlType="button"
                type="text"
                className="document-action document-outline-toggle"
                aria-label="大纲"
                title="大纲"
                icon={<ListBulletsIcon size={15} />}
                aria-expanded={outline.open}
                aria-controls="document-focus-outline"
                onClick={() => outline.setOpen((open) => !open)}
              >
                大纲
              </Button>
            )}
            {!legacy && (
              <>
                <DocumentAgentMenu
                  document={summary}
                  available={!!space?.ready && !document.fileError}
                  title={form.value.title}
                  systemId={form.value.systemId}
                />
                {summary.sensitivityStatus !== 'pending-review' && (
                  <AgentExclusionToggle kind="document" id={document.id} onError={onError} />
                )}
              </>
            )}
            <Button
              htmlType="button"
              type="text"
              className="document-action"
              aria-label={focusLabel}
              title={focusLabel}
              icon={focused ? <ArrowsInSimpleIcon size={15} /> : <ArrowsOutSimpleIcon size={15} />}
              aria-pressed={focused}
              onClick={onToggleFocus}
            >
              <span>
                {focusLabel.slice(0, 2)}
                <span className="document-action-suffix">{focusLabel.slice(2)}</span>
              </span>
            </Button>
          </div>
        </div>
        <div className="document-byline">
          {!focused && (
            <div className="document-metadata">
              {form.value.systemId ? (
                <Button
                  type="text"
                  className="document-scope-link"
                  aria-label="回到关联对象"
                  title={`打开台账中的${scopeName}`}
                  onClick={() =>
                    void navigate({
                      module: 'ledger',
                      objectId:
                        form.value.resourceId ?? form.value.environmentId ?? form.value.systemId!,
                    })
                  }
                >
                  <FolderSimpleIcon size={14} />
                  <span className="document-scope-name">{scopeName}</span>
                  <ArrowUpRightIcon size={12} />
                </Button>
              ) : (
                <span className="document-scope-link">
                  <FolderSimpleIcon size={14} />
                  通用文档
                </span>
              )}
              <Button
                type="text"
                className="document-properties-toggle"
                aria-expanded={propertiesOpen}
                aria-controls={propertiesOpen ? 'document-properties' : undefined}
                onClick={() => setPropertiesOpen((open) => !open)}
              >
                文档属性
                <CaretDownIcon size={12} />
              </Button>
            </div>
          )}
          {deleted ? (
            <span className="document-trash-status">历史文档 · 只读</span>
          ) : (
            <Button
              type="text"
              className="document-save-status"
              data-failed={form.status.startsWith('保存失败') || undefined}
              icon={form.status === '已保存' ? <CheckCircleIcon size={14} /> : undefined}
              onClick={() => void form.flush().catch((cause) => onError(String(cause)))}
            >
              {form.status}
            </Button>
          )}
        </div>
        {!focused && propertiesOpen && (
          <div
            id="document-properties"
            className="document-properties"
            role="group"
            aria-label="文档属性"
          >
            <div className="document-property-fields">
              <ContextPicker
                mode="system"
                unassignedSystemLabel="通用文档"
                snapshot={snapshot}
                value={form.value}
                disabled={deleted}
                onChange={(context) => form.change({ ...form.value, ...context })}
              />
              <label>
                项目（可选）
                <Select
                  aria-label="文档所属项目"
                  value={form.value.projectId ?? ''}
                  disabled={deleted}
                  onChange={(event) => {
                    markNewRecordChanged();
                    return form.change({ ...form.value, projectId: event || null });
                  }}
                >
                  <Select.Option data-value={String('')} value="">
                    未分类
                  </Select.Option>
                  {snapshot.projects.map((project) => (
                    <Select.Option
                      data-value={String(project.id)}
                      key={project.id}
                      value={project.id}
                    >
                      {project.name}
                      {project.archivedAt ? ' · 已归档' : ''}
                    </Select.Option>
                  ))}
                </Select>
              </label>
              <ContextPicker
                mode="details"
                snapshot={snapshot}
                value={form.value}
                disabled={deleted}
                onChange={(context) => form.change({ ...form.value, ...context })}
              />
              <label>
                文档标签
                <Select
                  mode="tags"
                  aria-label="文档标签"
                  value={form.value.tags ?? []}
                  disabled={legacy}
                  options={documentTags(snapshot)}
                  tokenSeparators={['，', ',']}
                  onChange={(tags) => form.change({ ...form.value, tags })}
                />
              </label>
            </div>
            {owners.length > 0 && (
              <div className="document-created">
                被引用于 {owners.map((row) => row.name).join('、')}
              </div>
            )}
            <span className="document-created">创建于 {dateLabel(document.createdAt)}</span>
          </div>
        )}
        {!legacy && space?.ready && !document.missingAt && (
          <div className="kb-file-actions">
            <small title={summary.relativePath}>
              {summary.extension?.toUpperCase()} · {formatSize(summary.fileSize)} ·{' '}
              {dateLabel(summary.fileMtime ?? 0)}
            </small>
            <div className="spacer" />
            {document.extension === 'csv' && (
              <Button
                size="small"
                type="text"
                onClick={() =>
                  void form
                    .flush()
                    .then(() => setSource((v) => !v))
                    .catch((e) => onError(String(e)))
                }
              >
                {source ? '查看表格' : editable ? '编辑 CSV' : '查看源码'}
              </Button>
            )}
            {document.spaceId &&
              !document.missingAt &&
              !['other', 'legacy-office'].includes(document.mediaKind!) && (
                <Button
                  size="small"
                  onClick={() => void extract(form.value.systemId)}
                  disabled={busy}
                >
                  提取台账
                </Button>
              )}
            {!['text', 'other'].includes(document.mediaKind!) && (
              <Button type="text" size="small" onClick={() => void command('open')}>
                用本机应用打开
                <ArrowUpRightIcon />
              </Button>
            )}
            <Button
              type="text"
              size="small"
              title="在文件夹中显示"
              aria-label="在文件夹中显示"
              onClick={() => void command('reveal')}
            >
              <FolderSimpleIcon size={16} />
            </Button>
          </div>
        )}
      </header>
      {summary.sensitivityStatus === 'pending-review' && (
        <div className="kb-warning kb-review" role="alert">
          <span>疑似凭据，已暂停外发和 Agent 读取。{summary.sensitivityFindings?.join('、')}</span>
          <AgentExclusionToggle kind="document" id={document.id} onError={onError} />
          <Button
            size="small"
            disabled={!space?.ready || !!document.missingAt || !!document.fileError}
            onClick={() => void command('approve')}
          >
            确认无敏并放行
          </Button>
        </div>
      )}
      {summary.scanSuspected && (
        <div className="kb-scan">疑似扫描件或以图片为主，可使用增强解析提取文字。</div>
      )}
      {document.missingAt || document.fileError || (!legacy && !space?.ready) ? (
        <div className="kb-unavailable" role="status">
          <h3>{document.missingAt ? '文件已失联' : '文件暂不可用'}</h3>
          <p>
            {document.fileError || '文档属性与台账引用仍保留。请检查文件位置或重新绑定本地目录。'}
          </p>
          {document.missingAt && space?.ready ? (
            <Button onClick={() => openDialog('relocate')}>重新定位文件</Button>
          ) : (
            <Button onClick={() => openDialog('configure')}>管理知识空间</Button>
          )}
        </div>
      ) : markdown ? (
        <Editor
          markdown={form.value.markdown}
          note={legacy ? undefined : document}
          readOnly={!editable}
          flushRef={editorFlush}
          pendingRef={pending}
          onChange={(content, markdown) => {
            const value = { ...latest.current, content, markdown };
            latest.current = value;
            form.change(value);
          }}
          onError={onError}
        />
      ) : textFile(document.extension) && (document.extension !== 'csv' || source) ? (
        <TextEditor
          line={locator?.type === 'line' ? Number(locator.anchor) : undefined}
          value={form.value.markdown}
          extension={document.extension!}
          flushRef={editorFlush}
          readOnly={!editable}
          onChange={(markdown) => form.change({ ...form.value, markdown })}
        />
      ) : (
        <FilePreview
          record={document}
          locator={locator}
          onError={onError}
          writable={!!(space?.ready && space.accessMode === 'read-write')}
          flush={form.flush}
          saveNote={async () => {
            await form.flush();
            const result = await window.desktop.knowledge.saveNote(document.id);
            onSnapshot(result.snapshot);
            onDocument(await window.desktop.document(result.createdId!));
          }}
        />
      )}
      <div className="document-footer">
        <span className="kb-path" title={summary.relativePath}>
          {space?.name}
          {summary.relativePath ? ' / ' + summary.relativePath : ''}
        </span>
        {space?.accessMode === 'read-only' && <small>只读</small>}
        <div className="spacer" />
        {document.missingAt ? (
          <Button type="text" danger onClick={() => openDialog('forget')}>
            清理失联记录
          </Button>
        ) : (
          !legacy && (
            <>
              <Button
                type="text"
                disabled={!space?.ready || space.accessMode === 'read-only'}
                onClick={() =>
                  void form
                    .flush()
                    .then(() => openDialog('move'))
                    .catch((e) => onError(String(e)))
                }
              >
                重命名或移动
              </Button>
              <Button
                type="text"
                disabled={!space?.ready || space.accessMode === 'read-only' || busy || exporting}
                title="移入系统废纸篓"
                aria-label="删除文档"
                onClick={() =>
                  void form
                    .flush()
                    .then(() => openDialog('trash'))
                    .catch((e) => onError(String(e)))
                }
              >
                <TrashIcon size={15} />
              </Button>
            </>
          )
        )}
      </div>
      {focused && outline.open && (
        <DocumentOutline
          layout={outline.layout}
          headings={outline.headings}
          activeId={outline.activeId}
          onLayout={outline.setLayout}
          onClose={() => outline.setOpen(false)}
          onNavigate={outline.navigate}
        />
      )}
      {importOpen && (
        <Dialog
          title="提取台账"
          error={dialogError}
          closeDisabled={busy}
          onClose={() => setImportOpen(false)}
        >
          <div className="kb-fields">
            <label>
              导入到系统
              <Select
                aria-label="导入到系统"
                placeholder="选择已有系统"
                value={target}
                onChange={setTarget}
                options={snapshot.systems.map((s) => ({ value: s.id, label: s.name }))}
              />
            </label>
            <p>
              {snapshot.systems.length
                ? '继续后选择模型服务，在校对台确认后保存。'
                : '请先在技术台账添加一个系统。'}
            </p>
          </div>
          <div className="modal-actions">
            <Button onClick={() => setImportOpen(false)} disabled={busy}>
              取消
            </Button>
            <Button
              type="primary"
              loading={busy}
              disabled={!target}
              onClick={() => void extract(target)}
            >
              继续导入
            </Button>
          </div>
        </Dialog>
      )}
      {conflict && (
        <Dialog
          title="文件在外部被修改"
          error={dialogError}
          className="modal kb-conflict"
          onClose={() => setConflict(null)}
          closeDisabled={busy}
        >
          <p>自动保存已暂停。请比较两个版本，再决定如何保留修改。</p>
          <p className="kb-location">
            {document.relativePath !== conflict.relativePath ? '文件已移至 ' : '当前文件 '}
            {conflict.relativePath}
          </p>
          <div className="kb-compare">
            <section>
              <h3>本地编辑</h3>
              <pre>{form.value.markdown}</pre>
            </section>
            <section>
              <h3>磁盘版本</h3>
              <pre>{conflict.fileError || conflict.markdown}</pre>
            </section>
          </div>
          <div className="modal-actions">
            <Button disabled={busy} onClick={() => void resolveConflict('disk')}>
              采用磁盘版本
            </Button>
            <Button
              disabled={busy || !!conflict.missingAt || !!conflict.fileError}
              danger
              onClick={() => void resolveConflict('overwrite')}
            >
              覆盖磁盘
            </Button>
            <Button disabled={busy} type="primary" onClick={() => void resolveConflict('copy')}>
              另存为副本
            </Button>
          </div>
        </Dialog>
      )}
    </section>
  );
}
