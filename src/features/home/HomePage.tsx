import { Avatar, Button, Checkbox, Input, Card, Col, Row, Statistic, Typography } from 'antd';
import { PageHeading } from '../../shared/WorkspaceUI';
import { GuidanceButton } from '../guidance/Guidance';
import { scopeFor } from '../../ledger-workspace-types';
import { useEffect, useRef, useState } from 'react';
import {
  CheckIcon,
  PlusIcon,
  NotePencilIcon,
  StackIcon,
  GlobeIcon,
  UserCircleIcon,
  ArrowUpIcon,
  ArrowDownIcon,
  XIcon,
} from '@phosphor-icons/react';
import type { ModuleProps } from '../../app/modules';
import { routeForHit } from '../../app/modules';
import type { Draft, Snapshot, TaskSummary } from '../../types';
import type { Favorite } from '../../home-types';
import { emptyContent, dateLabel } from '../../domain';
import { useSaveGroup } from '../../shared/useSaveGroup';
import { useAutosave } from '../../shared/useAutosave';
import { contextLabel } from '../../shared/ContextPicker';
import { CopyValue } from '../../shared/CopyValue';
import { SecretCopyButton } from '../vault/SecretCopyButton';
import { Dialog } from '../../shared/Dialog';
import { AccessActions } from '../ledger/AccessActions';
import { ExternalIcon } from '../tools/ToolIcon';
import { findTool, registeredTools } from '../tools/registry';
import { sortTasks, taskUrgency } from '../../task-list';
import { useTaskClock } from '../../shared/useTaskClock';
import { TaskTagChips } from '../tasks/TaskTags';
import { TaskTiming } from '../tasks/TaskTiming';
const emptyTasks: TaskSummary[] = [];

export function HomePage({ navigate, registerFlush, setContext }: ModuleProps) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null),
    [error, setError] = useState(''),
    [choosing, setChoosing] = useState(false),
    [query, setQuery] = useState(''),
    [composer, setComposer] = useState(0),
    [undo, setUndo] = useState<string | null>(null);
  const saves = useSaveGroup(registerFlush);
  const [favoritePending, setFavoritePending] = useState<Record<string, boolean>>({});
  const favoriteQueue = useRef(Promise.resolve());
  useEffect(() => saves.register(() => favoriteQueue.current), [saves.register]);
  useEffect(() => {
    setContext({});
    void window.desktop
      .snapshot()
      .then(setSnapshot)
      .catch((cause) => setError(String(cause)));
  }, []);
  async function createDocument() {
    try {
      await saves.flush();
      const result = await window.desktop.mutate({ type: 'document.create' });
      await navigate({ module: 'documents', objectId: result.createdId });
    } catch (cause) {
      setError(String(cause));
    }
  }
  async function favorite(item: Favorite, pinned: boolean) {
    const key = `${item.kind}:${item.id}`;
    setFavoritePending((previous) => ({ ...previous, [key]: pinned }));
    const job = favoriteQueue.current
      .catch(() => {})
      .then(async () => {
        setSnapshot(
          (await window.desktop.mutate({ type: 'favorite.set', ...item, pinned })).snapshot,
        );
      });
    favoriteQueue.current = job.catch(() => {});
    try {
      await job;
    } catch (cause) {
      setError(String(cause));
    } finally {
      setFavoritePending((previous) => {
        const next = { ...previous };
        delete next[key];
        return next;
      });
    }
  }
  async function complete(id: string, done: boolean) {
    try {
      setSnapshot(
        (await window.desktop.mutate({ type: 'task.complete', id, complete: done })).snapshot,
      );
      setUndo(done ? id : null);
    } catch (cause) {
      setError(String(cause));
    }
  }
  const now = useTaskClock(snapshot?.tasks ?? emptyTasks);
  const pending = sortTasks(
    (snapshot?.tasks ?? emptyTasks).filter(
      (item) => item.deletedAt === null && item.completedAt === null,
    ),
    'created',
    now,
  );
  const recent = snapshot?.documents.filter((item) => item.deletedAt === null).slice(0, 6) ?? [];
  function scopeName(kind: 'resource' | 'access', id: string, environmentId: string | null) {
    if (!snapshot) return '';
    const scope = scopeFor(snapshot.scopes, kind, id, environmentId);
    return scope.environmentIds.length
      ? scope.environmentIds
          .map((id) => snapshot.environments.find((e) => e.id === id)?.name)
          .join('、')
      : '系统通用';
  }
  function favoriteInfo(item: Favorite) {
    if (!snapshot) return null;
    if (item.kind === 'tool') {
      const installed = snapshot.installedTools?.find((tool) => tool.id === item.id);
      if (installed)
        return {
          title: installed.name,
          context: '已安装工具 · v' + installed.version,
          account: null,
          access: null,
        };
      const tool = findTool(item.id);
      return tool ? { title: tool.title, context: '本地工具', account: null, access: null } : null;
    }
    if (item.kind === 'system') {
      const system = snapshot.systems.find((value) => value.id === item.id);
      return system
        ? {
            title: system.name,
            context:
              snapshot.projects.find((project) => project.id === system.currentProjectId)?.name ??
              '长期系统',
            account: null,
            access: null,
          }
        : null;
    }
    if (item.kind === 'access') {
      const access = snapshot.accessEntries.find((value) => value.id === item.id);
      return access
        ? {
            title: access.name,
            context: `${snapshot.systems.find((s) => s.id === access.systemId)?.name} / ${scopeName('access', access.id, access.environmentId)}`,
            account: null,
            access,
          }
        : null;
    }
    const account = snapshot.accounts.find((value) => value.id === item.id);
    if (!account) return null;
    const environment = snapshot.environments.find((value) => value.id === account.environmentId);
    return {
      title: account.name,
      context: [
        snapshot.systems.find((s) => s.id === account.systemId)?.name,
        account.resourceId
          ? scopeName('resource', account.resourceId, account.environmentId)
          : account.accessId
            ? scopeName('access', account.accessId, account.environmentId)
            : (environment?.name ?? '通用'),
        account.resourceId
          ? snapshot.resources.find((r) => r.id === account.resourceId)?.name
          : snapshot.accessEntries.find((e) => e.id === account.accessId)?.name,
      ]
        .filter(Boolean)
        .join(' / '),
      access: null,
      account,
    };
  }
  const candidates: Favorite[] = snapshot
    ? [
        ...snapshot.systems.map((item) => ({ kind: 'system' as const, id: item.id })),
        ...snapshot.accounts.map((item) => ({ kind: 'account' as const, id: item.id })),
        ...snapshot.accessEntries.map((item) => ({ kind: 'access' as const, id: item.id })),
        ...(snapshot.installedTools ?? []).map((item) => ({ kind: 'tool' as const, id: item.id })),
        ...registeredTools.map((item) => ({ kind: 'tool' as const, id: item.id })),
      ]
    : [];
  return (
    <main className="main home-page" aria-busy={!snapshot}>
      <header className="window-toolbar">
        <div className="breadcrumb">
          <StackIcon size={17} />
          <span>个人工作台</span>
        </div>
        <div className="spacer" />
        <GuidanceButton placement="home" accessibleLabel="工作台使用指引" />
        <Button
          htmlType="submit"
          type="primary"
          className="toolbar-new"
          onClick={() => void createDocument()}
        >
          <NotePencilIcon size={16} />
          写一份方案
        </Button>
      </header>
      <div className="home-content">
        <PageHeading
          title="我的工作台"
          description="账号、任务与方案，打开就能继续。"
          eyebrow={new Intl.DateTimeFormat('zh-CN', {
            month: 'long',
            day: 'numeric',
            weekday: 'long',
          }).format(new Date())}
        />
        <Row gutter={[18, 18]} className="home-overview">
          <Col xs={24} md={8}>
            <Card>
              <Statistic title="待办任务" value={pending.length} suffix="项" />
              <Typography.Text type="secondary">
                {
                  pending.filter((item) => ['overdue', 'near'].includes(taskUrgency(item, now)))
                    .length
                }{' '}
                项需要优先关注
              </Typography.Text>
            </Card>
          </Col>
          <Col xs={24} md={8}>
            <Card>
              <Statistic title="管理系统" value={snapshot?.systems.length ?? 0} suffix="个" />
              <Typography.Text type="secondary">
                {(snapshot?.resources.length ?? 0) +
                  (snapshot?.accessEntries.length ?? 0) +
                  (snapshot?.accounts.length ?? 0)}{' '}
                条技术资料
              </Typography.Text>
            </Card>
          </Col>
          <Col xs={24} md={8}>
            <Card>
              <Statistic
                title="知识文档"
                value={
                  snapshot?.documents.filter((document) => document.deletedAt === null).length ?? 0
                }
                suffix="篇"
              />
              <Typography.Text type="secondary">记录经验，让解决方案可复用</Typography.Text>
            </Card>
          </Col>
        </Row>
        <div className="home-grid">
          <section className="home-work">
            <Card className="home-todo-panel">
              <div className="section-heading">
                <h2>
                  待办工作 <small>{pending.length}</small>
                </h2>
                <Button
                  htmlType="submit"
                  type="text"
                  className="text-button"
                  onClick={() => void navigate({ module: 'tasks' })}
                >
                  全部任务
                </Button>
              </div>
              {snapshot && (
                <HomeCapture
                  key={composer}
                  draft={snapshot.draft}
                  registerFlush={saves.register}
                  onError={setError}
                  onCreated={(next) => {
                    setSnapshot(next);
                    setComposer((value) => value + 1);
                  }}
                />
              )}
              <div className="home-task-list">
                {pending.slice(0, 8).map((item) => (
                  <div className="home-task" key={item.id} data-urgency={taskUrgency(item, now)}>
                    <Button
                      htmlType="submit"
                      type="text"
                      className="home-complete"
                      aria-label={`完成 ${item.title}`}
                      onClick={() => void complete(item.id, true)}
                    >
                      <CheckIcon size={13} />
                    </Button>
                    <Button
                      htmlType="submit"
                      type="text"
                      className="home-task-open"
                      onClick={() => void navigate({ module: 'tasks', objectId: item.id })}
                    >
                      <strong>{item.title}</strong>
                      <span>
                        {snapshot?.systems.find((system) => system.id === item.systemId)?.name ??
                          '未关联系统'}
                      </span>
                      <TaskTiming task={item} now={now} />
                      <TaskTagChips ids={item.tagIds} tags={snapshot?.taskTags} />
                    </Button>
                  </div>
                ))}
                {!pending.length && (
                  <p className="home-empty">暂时没有待办。随手记下一件事，回车即可保存。</p>
                )}
              </div>
              {undo && (
                <div className="home-undo" role="status">
                  已完成
                  <Button htmlType="submit" type="text" onClick={() => void complete(undo, false)}>
                    撤销
                  </Button>
                </div>
              )}
            </Card>
            <Card className="home-documents">
              <div className="section-heading">
                <h2>最近文档</h2>
                <Button
                  htmlType="submit"
                  type="text"
                  className="text-button"
                  onClick={() => void navigate({ module: 'documents' })}
                >
                  全部文档
                </Button>
              </div>
              {recent.map((item) => (
                <Button
                  htmlType="submit"
                  type="text"
                  className="home-document"
                  key={item.id}
                  aria-label={`打开文档 ${item.title || '未命名文档'}`}
                  onClick={() => void navigate({ module: 'documents', objectId: item.id })}
                >
                  <NotePencilIcon size={21} />
                  <span>
                    <strong>{item.title || '未命名文档'}</strong>
                    <small>{contextLabel(snapshot!, item) || '未分类'}</small>
                  </span>
                  <time>{dateLabel(item.updatedAt)}</time>
                </Button>
              ))}
              {!recent.length && (
                <p className="home-empty">
                  遇到的问题和解决过程，都可以先写下来。
                  <Button htmlType="submit" type="text" onClick={() => void createDocument()}>
                    新建文档
                  </Button>
                </p>
              )}
            </Card>
          </section>
          <div className="home-shortcuts">
            <Card className="home-favorites">
              <div className="section-heading">
                <h2>常用入口</h2>
                <Button
                  htmlType="submit"
                  type="text"
                  className="text-button"
                  onClick={() => {
                    setChoosing(true);
                    setQuery('');
                  }}
                >
                  选择
                </Button>
              </div>
              {snapshot?.favorites.map((item, index) => {
                const info = favoriteInfo(item);
                if (!info) return null;
                const ToolIcon = item.kind === 'tool' ? findTool(item.id)?.Icon : undefined;
                return (
                  <div className="favorite-row" key={`${item.kind}:${item.id}`}>
                    <Button
                      htmlType="submit"
                      type="text"
                      className="favorite-open"
                      aria-label={`打开常用${item.kind === 'tool' ? '工具' : item.kind === 'system' ? '系统' : item.kind === 'access' ? '访问入口' : '账号'} ${info.title}`}
                      onClick={() =>
                        void navigate(
                          item.kind === 'tool'
                            ? { module: 'tools', objectId: item.id }
                            : routeForHit({ kind: item.kind, id: item.id }),
                        )
                      }
                    >
                      {ToolIcon ? (
                        <ToolIcon size={22} weight="duotone" />
                      ) : item.kind === 'tool' ? (
                        <ExternalIcon
                          size={22}
                          tool={snapshot.installedTools?.find((tool) => tool.id === item.id) ?? {}}
                        />
                      ) : item.kind === 'system' ? (
                        <StackIcon size={22} weight="duotone" />
                      ) : item.kind === 'access' ? (
                        <GlobeIcon size={22} />
                      ) : (
                        <UserCircleIcon size={22} weight="duotone" />
                      )}
                      <span>
                        <strong>{info.title}</strong>
                        <small>{info.context}</small>
                      </span>
                    </Button>
                    {info.access && (
                      <AccessActions entry={info.access} snapshot={snapshot} onError={setError} />
                    )}
                    {info.account && (
                      <div className="favorite-account-actions">
                        <span>{info.account.username || '无用户名'}</span>
                        <CopyValue
                          value={info.account.username}
                          label={`用户名 ${info.title}`}
                          onError={setError}
                        />
                        {info.account.secretKinds.map((kind) => (
                          <SecretCopyButton
                            key={kind}
                            accountId={item.id}
                            kind={kind}
                            name={info.title}
                            onError={setError}
                          />
                        ))}
                      </div>
                    )}
                    {item.kind === 'tool' && item.id === 'zip-text' && (
                      <GuidanceButton
                        placement="zip-text-archive"
                        accessibleLabel="ZIP 文本归档使用指引"
                      />
                    )}
                    <div className="favorite-order">
                      <Button
                        htmlType="submit"
                        type="text"
                        aria-label={`上移常用 ${info.title}`}
                        disabled={index === 0}
                        onClick={() =>
                          void window.desktop
                            .mutate({ type: 'favorite.move', ...item, direction: -1 })
                            .then((result) => setSnapshot(result.snapshot))
                            .catch((cause) => setError(String(cause)))
                        }
                      >
                        <ArrowUpIcon size={13} />
                      </Button>
                      <Button
                        htmlType="submit"
                        type="text"
                        aria-label={`下移常用 ${info.title}`}
                        disabled={index === snapshot.favorites.length - 1}
                        onClick={() =>
                          void window.desktop
                            .mutate({ type: 'favorite.move', ...item, direction: 1 })
                            .then((result) => setSnapshot(result.snapshot))
                            .catch((cause) => setError(String(cause)))
                        }
                      >
                        <ArrowDownIcon size={13} />
                      </Button>
                      <Button
                        htmlType="submit"
                        type="text"
                        aria-label={`移出常用 ${info.title}`}
                        onClick={() => void favorite(item, false)}
                      >
                        <XIcon size={13} />
                      </Button>
                    </div>
                  </div>
                );
              })}
              {!snapshot?.favorites.length && (
                <div className="home-favorites-empty">
                  <StackIcon size={33} weight="duotone" />
                  <p>把常用系统、访问入口、账号和工具放在这里。</p>
                  <Button
                    htmlType="submit"
                    type="default"
                    className="secondary-button"
                    onClick={() => {
                      setChoosing(true);
                      setQuery('');
                    }}
                  >
                    选择常用对象
                  </Button>
                </div>
              )}
            </Card>
            <Card className="home-systems" title="我的系统">
              {snapshot?.systems.map((system) => (
                <Button
                  key={system.id}
                  type="text"
                  htmlType="button"
                  className="home-system-open"
                  onClick={() => void navigate({ module: 'ledger', system: system.id })}
                >
                  <Avatar
                    shape="square"
                    style={{ background: 'var(--selected)', color: 'var(--accent)' }}
                  >
                    {system.name.slice(0, 1)}
                  </Avatar>
                  <span>
                    <strong>{system.name}</strong>
                    <Typography.Text type="secondary">
                      {snapshot.projects.find((project) => project.id === system.currentProjectId)
                        ?.name ?? '未关联项目'}
                    </Typography.Text>
                  </span>
                </Button>
              ))}
            </Card>
          </div>
        </div>
      </div>
      {choosing && snapshot && (
        <Dialog
          title="选择常用对象"
          onClose={() => setChoosing(false)}
          error={error}
          className="modal favorite-dialog"
        >
          <label className="field-label">
            查找
            <Input
              autoFocus
              aria-label="筛选常用对象"
              placeholder="系统、环境、账号或工具"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="favorite-picker">
            {candidates
              .filter((item) => {
                const info = favoriteInfo(item);
                return (
                  info &&
                  `${info.title} ${info.context}`.toLowerCase().includes(query.toLowerCase())
                );
              })
              .map((item) => {
                const info = favoriteInfo(item)!;
                return (
                  <Checkbox
                    key={`${item.kind}:${item.id}`}
                    aria-label={`常用 ${info.context} ${info.title}`}
                    checked={
                      favoritePending[`${item.kind}:${item.id}`] ??
                      snapshot.favorites.some(
                        (value) => value.kind === item.kind && value.id === item.id,
                      )
                    }
                    disabled={Object.hasOwn(favoritePending, `${item.kind}:${item.id}`)}
                    onChange={(event) => void favorite(item, event.target.checked)}
                  >
                    <span>
                      <strong>{info.title}</strong>
                      <small>{info.context}</small>
                    </span>
                  </Checkbox>
                );
              })}
            {!candidates.length && (
              <p className="home-empty">先从台账建立系统和账号，再添加常用入口。</p>
            )}
          </div>
          <div className="modal-actions">
            <Button
              htmlType="submit"
              type="primary"
              className="primary-button"
              onClick={() => setChoosing(false)}
            >
              完成选择
            </Button>
          </div>
        </Dialog>
      )}
      {error && !choosing && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <Button htmlType="submit" type="text" aria-label="关闭提示" onClick={() => setError('')}>
            <XIcon />
          </Button>
        </div>
      )}
    </main>
  );
}
function HomeCapture({
  draft,
  registerFlush,
  onCreated,
  onError,
}: {
  draft: Draft | null;
  registerFlush: ModuleProps['registerFlush'];
  onCreated: (snapshot: Snapshot) => void;
  onError: (message: string) => void;
}) {
  const form = useAutosave<Draft>(
    draft ?? { title: '', markdown: '', content: emptyContent(), projectId: null },
    (value) => window.desktop.saveDraft(value),
    onError,
  );
  useEffect(() => registerFlush(form.flush), [registerFlush, form.flush]);
  const [busy, setBusy] = useState(false),
    creating = useRef(false);
  return (
    <>
      <form
        className="quick-add home-capture"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!form.value.title.trim() || creating.current) return;
          creating.current = true;
          setBusy(true);
          try {
            await form.flush();
            const result = await window.desktop.mutate({ type: 'task.create', draft: form.value });
            onCreated(result.snapshot);
          } catch (cause) {
            onError(String(cause));
          } finally {
            creating.current = false;
            setBusy(false);
          }
        }}
      >
        <PlusIcon size={18} />
        <Input
          aria-label="快速新增任务"
          placeholder="记下一件事，回车保存…"
          disabled={busy}
          value={form.value.title}
          onChange={(event) => form.change({ ...form.value, title: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault();
          }}
        />
        <kbd>↵</kbd>
      </form>
      {form.value.title && (
        <p className="home-capture-hint" role="status">
          <Button
            type="text"
            htmlType="button"
            onClick={() => void form.flush().catch((cause) => onError(String(cause)))}
          >
            {form.status}
          </Button>{' '}
          · 回车创建任务{form.value.markdown ? ' · 保留上次草稿正文' : ''}
        </p>
      )}
    </>
  );
}
