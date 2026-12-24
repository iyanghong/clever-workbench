import { Button, DatePicker, Input, Collapse } from 'antd';
import dayjs from 'dayjs';
import { openDialogSelector } from '../shared/modal-state';
import type { CreationContext } from '../app/actions';
import { useEffect, useRef, useState } from 'react';
import {
  XIcon,
  ArrowsOutSimpleIcon,
  ArrowsInSimpleIcon,
  CalendarBlankIcon,
  CaretDownIcon,
  CheckIcon,
  ArrowCounterClockwiseIcon,
  TrashIcon,
  ArrowUpRightIcon,
} from '@phosphor-icons/react';
import type { Draft, Snapshot, Task, Command } from '../types';
import { dateLabel, localInput, minute, validateTimes } from '../domain';
import { ContextPicker, contextLabel } from '../shared/ContextPicker';
import { useAutosave } from '../shared/useAutosave';
import { Editor } from './Editor';
import { TaskTimeField } from '../shared/TaskTimeField';
import { TaskTagPicker, TaskTagChips } from '../features/tasks/TaskTags';
import { TaskCaptureAgentButton } from '../features/agent/AgentLauncher';
import { taskTimeBoundary } from '../task-time';
export function Detail({
  task,
  draft,
  snapshot,
  onOpenContext,
  setContext,
  onClose,
  onDiscard,
  onSnapshot,
  onDraft,
  onCreated,
  onError,
  flushRef,
  onCommand,
}: {
  task: Task | null;
  draft: Draft;
  snapshot: Snapshot;
  setContext: (context: CreationContext) => void;
  onOpenContext: (id: string) => Promise<void>;
  onClose: () => void;
  onDiscard: () => void;
  onSnapshot: (s: Snapshot) => void;
  onDraft: (d: Draft | null) => void;
  onCreated: (id: string, s: Snapshot) => void;
  onError: (m: string) => void;
  flushRef: React.MutableRefObject<() => Promise<void>>;
  onCommand: (c: Command) => Promise<boolean | undefined>;
}) {
  const editorFlush = useRef(() => {});
  const pendingImports = useRef<Promise<void>>(Promise.resolve());
  const form = useAutosave<Draft>(
    task
      ? {
          title: task.title,
          content: task.content,
          markdown: task.markdown,
          projectId: null,
          systemId: task.systemId,
          environmentId: null,
          resourceId: null,
          dueAt: task.dueAt,
          urgentAt: task.urgentAt,
          tagIds: task.tagIds,
        }
      : draft,
    async (payload) => {
      if (task) {
        const result = await window.desktop.mutate({ type: 'task.edit', id: task.id, ...payload });
        onSnapshot(result.snapshot);
      } else {
        await window.desktop.saveDraft(payload);
        onDraft(payload);
      }
    },
    onError,
    pendingImports,
    editorFlush,
  );
  const { value, status, flush: save } = form;
  useEffect(() => {
    setContext({
      systemId: value.systemId,
      pageObject:
        task && !task.deletedAt
          ? { kind: 'task', id: task.id, title: value.title || task.title }
          : null,
    });
  }, [task?.id, task?.deletedAt, value.title, value.systemId, value.environmentId, value.resourceId, value.projectId]);
  const latest = useRef(value);
  const [expanded, setExpanded] = useState(false),
    [dates, setDates] = useState(false),
    [start, setStart] = useState(localInput(task?.startedAt ?? draft.startedAt ?? minute())),
    [end, setEnd] = useState(task?.completedAt ? localInput(task.completedAt) : ''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    flushRef.current = save;
    return () => {
      flushRef.current = async () => {};
    };
  }, [save]);
  function change(next: Draft) {
    latest.current = next;
    form.change(next);
    if (!task) onDraft(next);
  }
  useEffect(() => {
    if (!snapshot.taskTags || !latest.current.tagIds?.length) return;
    const ids = latest.current.tagIds.filter((id) =>
      snapshot.taskTags!.some((tag) => tag.id === id),
    );
    if (ids.length !== latest.current.tagIds.length) change({ ...latest.current, tagIds: ids });
  }, [snapshot.taskTags]);
  async function create() {
    if (busy) return;
    setBusy(true);
    try {
      await save();
      const result = await window.desktop.mutate({ type: 'task.create', draft: latest.current });
      onDraft(null);
      onCreated(result.createdId!, result.snapshot);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      if (document.querySelector(openDialogSelector)) return;
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing && !task) {
        e.preventDefault();
        void create();
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  });
  useEffect(() => {
    setStart(localInput(task?.startedAt ?? draft.startedAt ?? minute()));
    setEnd(task?.completedAt ? localInput(task.completedAt) : '');
  }, [task?.startedAt, task?.completedAt]);
  const deleted = task?.deletedAt != null;
  return (
    <aside
      className={`detail ${expanded ? 'expanded' : ''}`}
      aria-label={task ? '任务详情' : '新增任务'}
    >
      <header className="detail-toolbar">
        <span className="eyebrow">{task ? '任务详情' : '新建记录'}</span>
        <div className="spacer" />
        {task && !deleted && (
          <TaskCaptureAgentButton
            taskId={task.id}
            title={value.title || task.title}
            systemId={value.systemId}
            systemName={
              value.systemId
                ? snapshot.systems.find((s) => s.id === value.systemId)?.name
                : undefined
            }
          />
        )}
        <Button
          htmlType="submit"
          type="text"
          className="icon-button"
          aria-label={expanded ? '退出放大' : '放大编辑'}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ArrowsInSimpleIcon size={17} /> : <ArrowsOutSimpleIcon size={17} />}
        </Button>
        <Button
          htmlType="submit"
          type="text"
          className="icon-button"
          aria-label="关闭详情"
          onClick={onClose}
        >
          <XIcon size={18} />
        </Button>
      </header>
      <div className="detail-content">
        <Input.TextArea
          disabled={deleted}
          className="detail-title"
          aria-label="任务标题"
          rows={1}
          placeholder="这次，完成什么？"
          value={value.title}
          onChange={(e) => change({ ...value, title: e.target.value.replace(/\n/g, '') })}
        />

        <div className="detail-metadata">
          <ContextPicker
            mode="system"
            snapshot={snapshot}
            value={value}
            disabled={deleted}
            onChange={(context) => change({ ...value, ...context })}
          />
          {task?.history && (
            <Collapse
              className="compact-details"
              ghost
              defaultActiveKey={false ? ['details'] : []}
              items={[
                {
                  key: 'details',
                  label: <>任务历史说明</>,
                  forceRender: true,
                  children: (
                    <>
                      <p>{task.history}</p>
                    </>
                  ),
                },
              ]}
            />
          )}
          {value.systemId && (
            <Button
              htmlType="submit"
              type="text"
              className="text-button"
              onClick={() => void onOpenContext(value.systemId!)}
            >
              回到关联的系统台账
            </Button>
          )}
          <Button
            htmlType="submit"
            type="text"
            disabled={deleted}
            className="date-summary"
            aria-label="修改开始时间"
            onClick={() => setDates(!dates)}
          >
            <CalendarBlankIcon size={15} />
            <span>
              {dateLabel(task?.startedAt ?? value.startedAt ?? minute())}
              {task?.completedAt ? ` — ${dateLabel(task.completedAt)}` : '开始'}
            </span>
            <CaretDownIcon size={12} className={dates ? 'rotate' : ''} />
          </Button>
          {dates && (
            <div className="date-fields">
              <label>
                开始时间
                <DatePicker
                  showTime={{ format: 'HH:mm' }}
                  format="YYYY-MM-DD HH:mm"
                  needConfirm={false}
                  aria-label="开始时间"
                  value={start ? dayjs(start) : null}
                  onChange={(value) => setStart(value?.format('YYYY-MM-DDTHH:mm') ?? '')}
                />
              </label>
              {task?.completedAt !== null && task && (
                <label>
                  完成时间
                  <DatePicker
                    showTime={{ format: 'HH:mm' }}
                    format="YYYY-MM-DD HH:mm"
                    needConfirm={false}
                    aria-label="完成时间"
                    value={end ? dayjs(end) : null}
                    onChange={(value) => setEnd(value?.format('YYYY-MM-DDTHH:mm') ?? '')}
                  />
                </label>
              )}
              <div className="date-fields-bottom">
                <small>
                  {task ? `录入于 ${dateLabel(task.createdAt, true)}` : '留空使用当前时间'}
                </small>
                <Button
                  htmlType="submit"
                  type="default"
                  className="small-button"
                  onClick={async () => {
                    try {
                      await save();
                      if (task) {
                        const saved = await onCommand({
                          type: 'task.dates',
                          id: task.id,
                          startedAt: minute(new Date(start).getTime()),
                          completedAt:
                            task.completedAt === null ? null : minute(new Date(end).getTime()),
                        });
                        if (!saved) return;
                      } else {
                        const startedAt = minute(new Date(start).getTime());
                        validateTimes(startedAt, null);
                        change({ ...latest.current, startedAt });
                      }
                      setDates(false);
                    } catch (e) {
                      onError(String(e));
                    }
                  }}
                >
                  应用时间
                </Button>
              </div>
            </div>
          )}
          <Collapse
            className="task-properties"
            ghost
            defaultActiveKey={false ? ['details'] : []}
            items={[
              {
                key: 'details',
                label: (
                  <>
                    <span>计划与标签</span>
                    {value.dueAt && (
                      <span className="muted">
                        {value.dueAt.kind === 'date'
                          ? value.dueAt.value
                          : dateLabel(value.dueAt.value)}{' '}
                        完成
                      </span>
                    )}
                    <TaskTagChips tags={snapshot.taskTags} ids={value.tagIds} />
                  </>
                ),
                forceRender: true,
                children: (
                  <>
                    <TaskTimeField
                      label="预计完成"
                      value={value.dueAt}
                      disabled={deleted}
                      onChange={(dueAt) =>
                        change({
                          ...latest.current,
                          dueAt,
                          urgentAt: dueAt ? latest.current.urgentAt : null,
                        })
                      }
                    />
                    {value.dueAt && (
                      <>
                        <TaskTimeField
                          label="临期开始"
                          value={value.urgentAt}
                          disabled={deleted}
                          onChange={(urgentAt) => change({ ...latest.current, urgentAt })}
                        />
                        <p className="muted">
                          未设置临期开始时间时，默认在预计完成前 24 小时突出显示。
                        </p>
                        {value.urgentAt &&
                          taskTimeBoundary(value.urgentAt) >
                            taskTimeBoundary(value.dueAt, true) && (
                            <p className="error-text" role="status">
                              当前时区下，临期开始晚于预计完成时间。已保留原计划，请调整日期。
                            </p>
                          )}
                      </>
                    )}
                    <TaskTagPicker
                      snapshot={snapshot}
                      ids={value.tagIds}
                      disabled={deleted}
                      onChange={(tagIds) => change({ ...latest.current, tagIds })}
                      onSnapshot={onSnapshot}
                    />
                  </>
                ),
              },
            ]}
          />
        </div>
        <Editor
          flushRef={editorFlush}
          pendingRef={pendingImports}
          readOnly={deleted}
          markdown={value.markdown}
          onChange={(content, markdown) => change({ ...latest.current, content, markdown })}
          onError={onError}
        />
      </div>
      <footer className="detail-footer">
        <Button
          htmlType="submit"
          type="text"
          className={`save-indicator ${status.startsWith('保存失败') ? 'error-text' : ''}`}
          onClick={() => void save().catch((e) => onError(e.message))}
        >
          <span className={`status-dot ${status === '已保存' ? 'saved' : ''}`} />
          {!task && status === '已保存' ? '草稿已保存' : status}
        </Button>
        <div className="spacer" />
        {task && deleted ? (
          <>
            <Button
              htmlType="submit"
              type="default"
              className="secondary-button"
              onClick={() => void onCommand({ type: 'task.purge', id: task.id })}
            >
              彻底删除
            </Button>
            <Button
              htmlType="submit"
              type="primary"
              className="primary-button"
              onClick={() => void onCommand({ type: 'task.restore', id: task.id })}
            >
              恢复任务
            </Button>
          </>
        ) : task ? (
          <>
            <Button
              htmlType="submit"
              type="text"
              danger
              className="icon-button danger-hover"
              aria-label="删除任务"
              onClick={async () => {
                await save();
                await onCommand({ type: 'task.delete', id: task.id });
              }}
            >
              <TrashIcon size={17} />
            </Button>
            <Button
              htmlType="submit"
              type="primary"
              className={task.completedAt === null ? 'primary-button' : 'secondary-button'}
              onClick={async () => {
                await save();
                await onCommand({
                  type: 'task.complete',
                  id: task.id,
                  complete: task.completedAt === null,
                });
              }}
            >
              {task.completedAt === null ? (
                <CheckIcon size={16} />
              ) : (
                <ArrowCounterClockwiseIcon size={16} />
              )}
              {task.completedAt === null ? '标记完成' : '重新打开'}
            </Button>
          </>
        ) : (
          <>
            <Button htmlType="submit" type="text" className="text-button" onClick={onDiscard}>
              丢弃
            </Button>
            <Button
              htmlType="submit"
              type="primary"
              className="primary-button"
              disabled={!value.title.trim() || busy}
              onClick={create}
            >
              创建任务
              <span className="keyhint">
                {window.desktop.platform === 'darwin' ? '⌘' : 'Ctrl'} ↵
              </span>
            </Button>
          </>
        )}
      </footer>
    </aside>
  );
}
