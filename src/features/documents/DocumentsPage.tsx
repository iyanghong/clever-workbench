import { Button, Card, Dropdown, Empty, Input, Select } from 'antd';
import { useEffect, useRef, useState } from 'react';
import {
  BooksIcon,
  PlusIcon,
  MagnifyingGlassIcon,
  GearSixIcon,
  ArrowClockwiseIcon,
  FolderPlusIcon,
  UploadSimpleIcon,
  XIcon,
  CaretLeftIcon,
  CaretDownIcon,
} from '@phosphor-icons/react';
import type { ModuleProps } from '../../app/modules';
import type { Snapshot } from '../../types';
import type { DocumentRecord } from '../../document-types';
import {
  mediaLabels,
  type KnowledgeLocator,
  type KnowledgeSearchMatch,
  type KnowledgeCommand,
} from '../../knowledge-types';
import { useSaveGroup } from '../../shared/useSaveGroup';
import { GuidanceButton } from '../guidance/Guidance';
import { KnowledgeTree, parentOf, documentTags } from './KnowledgeTree';
import { DocumentEditor } from './DocumentEditor';
import { Dialog } from '../../shared/Dialog';
import { KnowledgeDialog, type LibraryDialog } from './KnowledgeDialogs';
import './knowledge.css';

export function DocumentsPage({ route, navigate, registerFlush, setContext }: ModuleProps) {
  const [snapshot, setSnapshot] = useState<Snapshot>(),
    [doc, setDoc] = useState<DocumentRecord | null>(null),
    [scope, setScope] = useState('all'),
    [tag, setTag] = useState<string>(),
    [kind, setKind] = useState<string>(),
    [spaceId, setSpaceId] = useState<string>(),
    [directory, setDirectory] = useState(''),
    [query, setQuery] = useState(''),
    [matches, setMatches] = useState<Map<string, KnowledgeSearchMatch> | null>(null),
    [locator, setLocator] = useState<KnowledgeLocator>(),
    [resultsFor, setResultsFor] = useState(''),
    [dialog, setDialog] = useState<LibraryDialog>(),
    [error, setError] = useState(''),
    [focusMode, setFocusMode] = useState(false),
    [busy, setBusy] = useState(false),
    [serial, setSerial] = useState(0);
  const saves = useSaveGroup(registerFlush),
    fileInput = useRef<HTMLInputElement>(null);
  const spaces = snapshot?.knowledgeSpaces ?? [];
  const space =
    spaces.find((s) => s.id === spaceId) ?? (spaceId === 'legacy' ? undefined : spaces[0]);
  const legacy = snapshot?.documents.filter((row) => !row.spaceId) ?? [];
  const writable = space?.accessMode === 'read-write' && space.ready;
  const filtered = !!(query || scope !== 'all' || kind || tag || route.project);
  const rows =
    snapshot?.documents.filter(
      (row) =>
        row.deletedAt === null &&
        (space ? row.spaceId === space.id : !row.spaceId) &&
        (scope === 'all' || row.systemId === (scope === 'common' ? null : scope)) &&
        (!tag || row.tags?.includes(tag)) &&
        (!kind || row.mediaKind === kind) &&
        (!route.project || route.project === 'all' || route.project === row.projectId) &&
        (!query.trim() || (resultsFor === query && matches?.has(row.id))),
    ) ?? [];
  const [batch, setBatch] = useState<string[]>();
  const [destination, setDestination] = useState<string>();
  const eligible = rows.filter(
    (r) => r.spaceId && !r.missingAt && !['other', 'legacy-office'].includes(r.mediaKind ?? ''),
  );
  function show(next: DocumentRecord | null) {
    setDoc(next);
    setSerial((v) => v + 1);
    if (!next || (!matches?.has(next.id) && next.id !== route.objectId && next.id !== doc?.id))
      setLocator(undefined);
    if (next) {
      setSpaceId(next.spaceId ?? 'legacy');
      setDirectory(parentOf(next.relativePath));
    } else setFocusMode(false);
  }
  useEffect(() => {
    let active = true;
    // A watch or parse notification can arrive while the initial snapshot is
    // loading. Coalesce it without dropping the requested document or location.
    let opening = true,
      loading = false,
      requested = false;
    const load = async () => {
      requested = true;
      if (loading) return;
      loading = true;
      try {
        while (active && requested) {
          requested = false;
          const next = await window.desktop.snapshot();
          if (!active) return;
          if (opening) {
            opening = false;
            if (route.objectId) {
              const record = await window.desktop.document(route.objectId).catch((cause) => {
                // A search result can disappear before navigation finishes.
                if (active) setSnapshot(next);
                throw cause;
              });
              if (!active) return;
              setLocator(route.locator);
              show(record);
            } else if (route.spaceId && next.knowledgeSpaces?.some((s) => s.id === route.spaceId)) {
              setSpaceId(route.spaceId);
            } else if (next.documents.some((d) => !d.spaceId)) {
              setSpaceId('legacy');
              setDialog('migrate');
            }
          }
          setSnapshot(next);
        }
      } catch (e) {
        if (active) setError(String(e));
      } finally {
        loading = false;
        if (active && requested) void load();
      }
    };
    const unsubscribe = window.desktop.knowledge.onChanged(() => void load());
    void load();
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    if (!snapshot || doc) return;
    setContext({
      systemId: scope === 'all' || scope === 'common' ? null : scope,
      projectId: route.project && route.project !== 'all' ? route.project : undefined,
      noteTarget: writable ? { spaceId: space?.id, directory } : undefined,
    });
  }, [!!snapshot, doc?.id, space?.id, directory, scope, writable, route.project]);
  useEffect(() => {
    let active = true;
    if (!query.trim()) {
      setMatches(null);
      setResultsFor('');
      return;
    }
    const task = setTimeout(
      () =>
        void window.desktop.knowledge
          .search(query)
          .then((hits) => {
            if (active) {
              setResultsFor(query);
              setMatches(new Map(hits.map((hit) => [hit.id, hit])));
            }
          })
          .catch((e) => setError(String(e))),
      120,
    );
    return () => {
      active = false;
      clearTimeout(task);
    };
  }, [query, snapshot]);
  async function act(job: () => void | Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await saves.flush();
      await job();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }
  async function submit(command: KnowledgeCommand) {
    await saves.flush();
    const result = await window.desktop.knowledge.execute(command);
    if (!result) return false;
    setSnapshot(result.snapshot);
    if (command.type === 'mount' || command.type === 'migrate') {
      show(null);
      setDirectory('');
      setSpaceId(result.createdId);
      setQuery('');
      setTag(undefined);
      setKind(undefined);
    } else if (command.type === 'folder') setDirectory(command.directory);
    else if (command.type === 'trash' || command.type === 'forget' || command.type === 'detach')
      show(null);
    else if (doc && ['move', 'relocate', 'rebind', 'configure'].includes(command.type))
      show(await window.desktop.document(doc.id));
    return true;
  }
  function create(extension = 'md') {
    void act(async () => {
      const result = await window.desktop.mutate({
        type: 'document.create',
        spaceId: space?.id,
        directory,
        extension,
        tags: tag ? [tag] : undefined,
        context: { systemId: scope === 'all' || scope === 'common' ? null : scope },
        projectId: route.project && route.project !== 'all' ? route.project : undefined,
      });
      setSnapshot(result.snapshot);
      setKind(undefined);
      setQuery('');
      show(await window.desktop.document(result.createdId!));
    });
  }
  function importFiles(files: File[], dir: string) {
    void act(async () => {
      if (!writable || !space) throw Error('请在可读写的知识空间中导入。');
      const errors: string[] = [];
      let selected: string | undefined;
      for (const file of files) {
        try {
          if (file.size > 100 * 1024 * 1024) throw Error('超过 100 MB，请用系统文件夹添加。');
          const result = await window.desktop.knowledge.execute({
            type: 'import',
            spaceId: space.id,
            directory: dir,
            name: file.name,
            bytes: new Uint8Array(await file.arrayBuffer()),
          });
          if (result) {
            setSnapshot(result.snapshot);
            selected = result.createdId;
          }
        } catch (e) {
          errors.push(file.name + ' · ' + String(e));
        }
      }
      if (selected) {
        setQuery('');
        setScope('all');
        setKind(undefined);
        setTag(undefined);
        show(await window.desktop.document(selected));
      }
      if (errors.length) setError(errors.join('；'));
    });
  }
  const back = () => void act(() => show(null));
  return (
    <main className="main documents-page knowledge-page" aria-busy={busy || !snapshot}>
      {batch && snapshot && (
        <Dialog
          title="多选提取台账"
          description="最多选择 20 份文档，合并到同一系统。请先在知识库放行敏感待审文件并授权 Agent 读取。"
          error={error}
          closeDisabled={busy}
          onClose={() => setBatch(undefined)}
        >
          <div className="kb-fields">
            <label>
              知识文档
              <Select
                mode="multiple"
                aria-label="待提取文档"
                showSearch
                optionFilterProp="label"
                placeholder="按相对路径查找"
                maxCount={20}
                value={batch}
                options={eligible.map((r) => ({
                  label: r.relativePath || r.title,
                  value: r.id,
                  disabled: r.sensitivityStatus === 'pending-review',
                }))}
                onChange={(ids) => {
                  setBatch(ids);
                  const owners = new Set(
                    eligible.filter((d) => ids.includes(d.id)).map((d) => d.systemId),
                  );
                  setDestination(owners.size === 1 ? ([...owners][0] ?? undefined) : undefined);
                }}
              />
            </label>
            <label>
              导入到系统
              <Select
                aria-label="导入到系统"
                value={destination}
                onChange={setDestination}
                placeholder="选择已有系统"
                options={snapshot.systems.map((s) => ({ value: s.id, label: s.name }))}
              />
            </label>
          </div>
          <div className="modal-actions">
            <Button disabled={busy} onClick={() => setBatch(undefined)}>
              取消
            </Button>
            <Button
              type="primary"
              loading={busy}
              disabled={!destination || !batch.length}
              onClick={() =>
                void act(async () => {
                  if (!destination) return;
                  await window.desktop.knowledge.ledger(batch, destination);
                  setBatch(undefined);
                  await navigate({
                    module: 'ledger',
                    objectId: destination,
                    section: 'knowledge-import',
                  });
                })
              }
            >
              继续导入
            </Button>
          </div>
        </Dialog>
      )}
      <header className="window-toolbar">
        <div className="breadcrumb">
          {doc && (
            <Button type="text" className="kb-back" aria-label="返回目录" onClick={back}>
              <CaretLeftIcon size={17} />
              目录
            </Button>
          )}
          <BooksIcon size={18} />
          <span>
            {route.project
              ? snapshot?.projects.find((p) => p.id === route.project)?.name + ' / '
              : ''}
            知识库
          </span>
        </div>
        <div className="spacer" />
        <GuidanceButton placement="documents" accessibleLabel="知识库使用指引" />
        <Button
          type="text"
          aria-label="刷新目录"
          title="刷新目录"
          disabled={busy}
          onClick={() =>
            void act(async () => {
              await submit({ type: 'refresh', spaceId: space?.id });
            })
          }
        >
          <ArrowClockwiseIcon size={16} />
        </Button>
        <Button
          type="text"
          disabled={!writable || busy}
          onClick={() => fileInput.current?.click()}
          aria-label="导入文件"
          title="导入文件"
        >
          <UploadSimpleIcon size={16} />
          <span className="kb-extra">导入文件</span>
        </Button>
        <input
          ref={fileInput}
          hidden
          type="file"
          multiple
          onChange={(e) => {
            importFiles(Array.from(e.target.files ?? []), directory);
            e.target.value = '';
          }}
        />
        <div className="kb-new">
          <Button
            type="primary"
            className="toolbar-new"
            disabled={!writable || busy}
            onClick={() => create()}
            aria-label="新建笔记"
          >
            <PlusIcon size={16} />
            新建笔记
          </Button>
          <Dropdown
            trigger={['click']}
            disabled={!writable || busy}
            menu={{
              items: [
                { key: 'md', label: 'Markdown 笔记' },
                { key: 'txt', label: '纯文本笔记' },
                ...['json', 'yaml', 'csv', 'log', 'html', 'sql', 'js', 'ts', 'py'].map((key) => ({
                  key,
                  label: '.' + key,
                })),
              ],
              onClick: ({ key }) => create(key),
            }}
          >
            <Button type="primary" disabled={!writable || busy} aria-label="选择笔记格式">
              <CaretDownIcon size={12} />
            </Button>
          </Dropdown>
        </div>
      </header>
      <div
        className={
          'documents-layout kb-layout ' + (doc ? 'with-detail ' : '') + (focusMode ? 'focused' : '')
        }
      >
        <Card className="documents-index">
          <div className="kb-inline">
            <Select
              aria-label="知识空间"
              className="kb-space"
              value={space?.id ?? 'legacy'}
              options={[
                ...spaces.map((s) => ({
                  value: s.id,
                  label:
                    s.name +
                    (!s.ready ? ' · 未就绪' : s.accessMode === 'read-only' ? ' · 只读' : ''),
                })),
                ...(legacy.length ? [{ value: 'legacy', label: '历史文档 · 只读' }] : []),
              ]}
              onChange={(id) =>
                void act(() => {
                  setSpaceId(id);
                  show(null);
                  setDirectory('');
                  setQuery('');
                  setTag(undefined);
                  setKind(undefined);
                })
              }
            />
            <Button
              type="text"
              title="管理知识空间"
              aria-label="管理知识空间"
              disabled={!space}
              onClick={() => setDialog('configure')}
            >
              <GearSixIcon size={17} />
            </Button>
            <Button
              type="text"
              title="添加知识空间"
              aria-label="添加知识空间"
              onClick={() => setDialog('mount')}
            >
              <PlusIcon size={17} />
            </Button>
          </div>
          {legacy.length > 0 && (
            <Button onClick={() => setDialog('migrate')}>迁出历史文档（{legacy.length}）</Button>
          )}
          {space && !space.ready && (
            <div className="kb-warning">
              目录未绑定或暂时不可用。原有关联仍保留。
              <Button
                type="link"
                onClick={() =>
                  void act(async () => {
                    await submit({ type: 'rebind', spaceId: space.id });
                  })
                }
              >
                重新绑定本地目录
              </Button>
            </div>
          )}
          {space?.issue && <p className="field-hint">{space.issue}</p>}
          <Input
            prefix={<MagnifyingGlassIcon size={15} />}
            allowClear
            aria-label="搜索文档"
            placeholder="搜索标题、标签与正文"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="kb-filters">
            <Select
              aria-label="文档范围"
              value={scope}
              onChange={(id) =>
                void act(() => {
                  show(null);
                  setScope(id);
                })
              }
            >
              <Select.Option value="all" data-value="all">
                全部文档
              </Select.Option>
              <Select.Option value="common" data-value="common">
                通用文档
              </Select.Option>
              {snapshot?.systems.map((s) => (
                <Select.Option key={s.id} value={s.id} data-value={s.id}>
                  {s.name}
                </Select.Option>
              ))}
            </Select>
            <Select
              aria-label="文件类型"
              placeholder="类型"
              allowClear
              value={kind}
              onChange={(value) =>
                void act(() => {
                  setKind(value);
                  show(null);
                })
              }
              options={Object.entries(mediaLabels).map(([value, label]) => ({ value, label }))}
            />
            <Select
              aria-label="筛选标签"
              placeholder="标签"
              allowClear
              showSearch
              value={tag}
              onChange={(value) =>
                void act(() => {
                  setTag(value);
                  show(null);
                })
              }
              options={snapshot ? documentTags(snapshot) : []}
            />
          </div>
          <div className="kb-inline kb-index-title">
            <span title={directory}>{query ? '搜索结果' : directory || '目录'}</span>
            <span className="spacer" />
            {space && (
              <Button
                size="small"
                disabled={busy || !eligible.length}
                onClick={() => {
                  setBatch([]);
                  setDestination(undefined);
                  setError('');
                }}
              >
                多选提取台账
              </Button>
            )}
            <Button
              type="text"
              title="新建子目录"
              aria-label="新建子目录"
              disabled={!writable}
              onClick={() => setDialog('folder')}
            >
              <FolderPlusIcon size={16} />
            </Button>
          </div>
          {snapshot && (
            <KnowledgeTree
              key={space?.id ?? 'legacy'}
              snapshot={snapshot}
              space={space}
              rows={rows}
              selected={doc?.id}
              directory={directory}
              filtered={filtered}
              onDirectory={(dir) =>
                void act(() => {
                  setDirectory(dir);
                  show(null);
                })
              }
              matches={matches}
              onSelect={(id) =>
                void act(async () => {
                  const next = await window.desktop.document(id);
                  setLocator(matches?.get(id)?.locator);
                  show(next);
                })
              }
              onImport={importFiles}
            />
          )}
        </Card>
        {snapshot && doc ? (
          <DocumentEditor
            key={doc.id + ':' + serial}
            document={doc}
            locator={locator}
            routeHeading={
              locator?.type === 'heading'
                ? locator.anchor
                : route.objectId === doc.id
                  ? route.heading
                  : undefined
            }
            snapshot={snapshot}
            navigate={navigate}
            registerFlush={saves.register}
            setContext={setContext}
            focused={focusMode}
            onToggleFocus={() => setFocusMode((v) => !v)}
            onSnapshot={setSnapshot}
            onError={setError}
            onDocument={show}
            openDialog={setDialog}
          />
        ) : (
          <section className="ledger-empty">
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={
                <>
                  <h2>{space?.name ?? '历史文档'}</h2>
                  <p>
                    {writable
                      ? '选择一份文档，或在此目录开始记录。'
                      : space?.ready
                        ? '请选择一份文档查看。'
                        : '本机目录未就绪，已有记录和引用仍会保留。'}
                  </p>
                </>
              }
            >
              {writable && <Button onClick={() => create()}>开始一份文档</Button>}
            </Empty>
          </section>
        )}
      </div>
      {dialog && (
        <KnowledgeDialog
          kind={dialog}
          space={space}
          directory={directory}
          doc={doc ? { ...doc, ...snapshot?.documents.find((d) => d.id === doc.id) } : null}
          recycled={legacy.filter((row) => row.deletedAt !== null).length}
          submit={submit}
          onClose={() => setDialog(undefined)}
        />
      )}
      {error && (
        <div className="error-banner" role="alert">
          <span>{error.replace(/^(?:Error: |Error invoking remote method '[^']+': )+/, '')}</span>
          <Button type="text" aria-label="关闭提示" onClick={() => setError('')}>
            <XIcon />
          </Button>
        </div>
      )}
    </main>
  );
}
