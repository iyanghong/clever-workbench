import { markNewRecordChanged } from '../../../src/shared/new-record';
import {
  Button,
  Checkbox,
  DatePicker,
  Input,
  InputNumber,
  Pagination,
  Select,
  ConfigProvider,
  Collapse,
  Progress,
} from 'antd';
import dayjs from 'dayjs';
import { openDialogSelector } from '../../../src/shared/modal-state';
import { PageHeading, SegmentedControl } from '../../../src/shared/WorkspaceUI';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArchiveIcon,
  FolderOpenIcon,
  ClipboardTextIcon,
  ArrowRightIcon,
  CheckCircleIcon,
  ExportIcon,
} from '@phosphor-icons/react';
import {
  DEFAULT_GIT_COMMIT_PAGE_SIZE,
  GIT_COMMIT_PAGE_SIZES,
  defaultZipSettings,
  type GitCommitPageSize,
  type GitFilter,
  type ZipCommand,
  type ZipSettings,
  type ZipState,
} from '../contract';
import {
  parseKeywordTerms,
  splitHighlightSegments,
  splitShortShaHighlightSegments,
  type HighlightSegment,
} from '../git-keyword';
import type { ToolPageProps } from '../../../src/tool-types';
import { GuidanceButton } from '../../../src/features/guidance/Guidance';

type Mode = 'pack' | 'git' | 'restore' | 'paste';
type GitOutputMode = 'archive' | 'export';
type Draft = ZipSettings & {
  mode: Mode;
  gitOutputMode: GitOutputMode;
  branch: string;
  author: string;
  keyword: string;
  start: string;
  end: string;
  recentHours: 0 | 24 | 48;
  selected: string[];
  gitSource: string;
  branchSearch: string;
};
const initial = (): Draft => ({
  ...defaultZipSettings,
  mode: 'pack',
  gitOutputMode: 'archive',
  branch: '',
  author: '',
  keyword: '',
  start: '',
  end: '',
  recentHours: 0,
  selected: [],
  gitSource: '',
  branchSearch: '',
});
// Session inputs survive page navigation; passwords remain only in the mounted form.
let remembered: Draft | null = null;
window.desktop.onDataRestored(() => {
  remembered = null;
});
const modes: { id: Mode; title: string; guideId: string }[] = [
  { id: 'pack', title: '归档文件', guideId: 'zip-archive-files' },
  { id: 'git', title: 'Git 筛选归档', guideId: 'zip-archive-git' },
  { id: 'restore', title: '目录还原', guideId: 'zip-restore-directory' },
  { id: 'paste', title: '剪贴板还原', guideId: 'zip-restore-clipboard' },
];
const settingsOf = (draft: Draft): ZipSettings => ({
  source: draft.source,
  outputDir: draft.outputDir,
  partSizeMB: draft.partSizeMB,
});
const validSize = (n: number) => Number.isInteger(n) && n >= 1 && n <= 200;
const selectionKey = (values: string[]) => [...values].sort().join(',');
function renderHighlighted(segments: HighlightSegment[]) {
  return segments.map((segment, index) =>
    segment.matched ? (
      <mark className="tool-commit-mark" key={index}>
        {segment.text}
      </mark>
    ) : (
      <span key={index}>{segment.text}</span>
    ),
  );
}

export default function ZipTextPage({ registerFlush }: ToolPageProps) {
  const [draft, setDraft] = useState<Draft>(() => remembered ?? initial());
  const draftRef = useRef<Draft>(draft);
  draftRef.current = draft;
  const [state, setState] = useState<ZipState | null>(null),
    stateRef = useRef<ZipState | null>(null);
  const [error, setError] = useState(''),
    [sending, setSending] = useState(false);
  const sendingRef = useRef(false),
    pasteTarget = useRef<HTMLDivElement>(null),
    stateSeqRef = useRef(0),
    previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [password, setPassword] = useState(''),
    [confirm, setConfirm] = useState('');
  const [visibleParts, setVisibleParts] = useState(200);
  const [visibleFiles, setVisibleFiles] = useState(200);
  const [restoreOutputPreview, setRestoreOutputPreview] = useState('');
  const [exportOutputPreview, setExportOutputPreview] = useState('');
  const gitExporting = draft.mode === 'git' && draft.gitOutputMode === 'export';
  const packing = draft.mode === 'pack' || (draft.mode === 'git' && !gitExporting);
  const busy = sending || !!state?.busy;
  const restoring =
    state?.busy && (state.operation === 'restore' || state.operation === 'paste.restore');
  const exporting = state?.busy && state.operation === 'git.export';
  const restoreParent =
    draft.mode === 'restore' || draft.mode === 'paste'
      ? draft.outputDir || (draft.mode === 'restore' ? draft.source : '')
      : '';
  const pasteShortcut = window.desktop.platform === 'darwin' ? '⌘V' : 'Ctrl+V';
  const update = (patch: Partial<Draft>) => {
    const next = { ...draftRef.current, ...patch };
    draftRef.current = next;
    remembered = next;
    setDraft(next);
  };
  const receive = (next: ZipState) => {
    stateRef.current = next;
    setState(next);
  };
  useEffect(() => {
    let active = true,
      polling = false;
    const refresh = async () => {
      if (polling) return;
      polling = true;
      const startedSeq = stateSeqRef.current;
      try {
        const next = await window.desktop.tools.state('zip-text');
        if (!active || startedSeq !== stateSeqRef.current) return;
        receive(next);
        if (!remembered) {
          remembered = { ...initial(), ...next.settings };
          draftRef.current = remembered;
          setDraft(remembered);
        }
      } catch (cause) {
        if (active) setError(String(cause));
      } finally {
        polling = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 400);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(
    () =>
      registerFlush(async () => {
        const current = remembered;
        if (current && !stateRef.current?.busy && validSize(current.partSizeMB))
          await window.desktop.tools.command('zip-text', {
            type: 'settings',
            value: settingsOf(current),
          });
      }),
    [registerFlush],
  );
  useEffect(() => {
    if (
      state?.operation === 'git.branches' &&
      !state.busy &&
      state.branch &&
      !draft.branch &&
      draft.gitSource === draft.source
    )
      update({ branch: state.branch });
  }, [state?.busy, state?.branch, draft.branch, draft.gitSource, draft.source]);
  async function send(command: ZipCommand) {
    if (sendingRef.current) return false;
    sendingRef.current = true;
    setSending(true);
    setError('');
    const seq = ++stateSeqRef.current;
    try {
      const next = await window.desktop.tools.command('zip-text', command);
      if (seq === stateSeqRef.current) receive(next);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }
  async function sendCommitView(
    patch: Omit<Extract<ZipCommand, { type: 'git.commits.view' }>, 'type'>,
  ) {
    const seq = ++stateSeqRef.current;
    setError('');
    try {
      const next = await window.desktop.tools.command('zip-text', {
        type: 'git.commits.view',
        ...patch,
      });
      if (seq === stateSeqRef.current) receive(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  useEffect(() => {
    if (draft.mode !== 'paste') return;
    if (!document.querySelector(openDialogSelector))
      pasteTarget.current?.focus({ preventScroll: true });
    const acceptsPaste = (target: EventTarget | null) => {
      if (document.querySelector(openDialogSelector)) return false;
      if (!(target instanceof Element)) return false;
      if (pasteTarget.current?.contains(target)) return true;
      return !target.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]',
      );
    };
    const capture = () => {
      if (!stateRef.current || stateRef.current.busy || sendingRef.current) return;
      void send({ type: 'paste.capture' });
    };
    const keydown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'v' ||
        !acceptsPaste(event.target)
      )
        return;
      // Read large clipboard contents in the worker, before the browser's default paste.
      event.preventDefault();
      if (!event.repeat) capture();
    };
    const paste = (event: ClipboardEvent) => {
      if (!acceptsPaste(event.target)) return;
      event.preventDefault();
      capture();
    };
    window.addEventListener('keydown', keydown, true);
    window.addEventListener('paste', paste, true);
    return () => {
      window.removeEventListener('keydown', keydown, true);
      window.removeEventListener('paste', paste, true);
    };
  }, [draft.mode]);
  const selectedKey = selectionKey(draft.selected);
  useEffect(() => {
    if (draft.mode !== 'git' || !draft.selected.length || stateRef.current?.busy) return;
    const timer = setTimeout(() => {
      previewTimerRef.current = null;
      if (stateRef.current?.busy || sendingRef.current) return;
      void send({
        type: 'git.preview',
        source: draftRef.current.source,
        commits: draftRef.current.selected,
      });
    }, 180);
    previewTimerRef.current = timer;
    return () => {
      clearTimeout(timer);
      if (previewTimerRef.current === timer) previewTimerRef.current = null;
    };
  }, [selectedKey, draft.source, draft.mode]);
  useEffect(() => {
    setRestoreOutputPreview('');
    if (!restoreParent || restoring) return;
    let active = true;
    const timer = setTimeout(async () => {
      const result = await window.desktop.tools
        .command('zip-text', { type: 'restore.previewOutput', parent: restoreParent })
        .catch(() => null);
      if (active) setRestoreOutputPreview(result?.restoreOutputPreview ?? '');
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [restoreParent, restoring, state?.output]);
  useEffect(() => {
    setExportOutputPreview('');
    if (!gitExporting || !draft.source.trim() || exporting) return;
    let active = true;
    const timer = setTimeout(async () => {
      const result = await window.desktop.tools
        .command('zip-text', {
          type: 'git.export.previewOutput',
          source: draft.source,
          outputDir: draft.outputDir,
        })
        .catch(() => null);
      if (active) setExportOutputPreview(result?.exportOutputPreview ?? '');
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [gitExporting, draft.source, draft.outputDir, exporting, state?.output]);
  useEffect(
    () => () => {
      void window.desktop.tools.choosePath('clear-zip').catch(() => {});
    },
    [],
  );
  async function choose(kind: 'file' | 'directory' | 'output') {
    try {
      const selected = await window.desktop.tools.choosePath(
        kind === 'directory' ? 'zip-source' : kind,
      );
      if (selected && kind === 'file') void window.desktop.tools.choosePath('clear-zip');
      if (selected)
        update(
          kind === 'output'
            ? { outputDir: selected }
            : { source: selected, selected: [], branch: '', gitSource: '' },
        );
    } catch (cause) {
      setError(String(cause));
    }
  }
  async function start() {
    const settings = settingsOf(draft);
    if (gitExporting) {
      await send({
        type: 'git.export',
        settings,
        commits: draft.selected,
      });
      return;
    }
    if (!password) {
      setError('请输入归档密码。');
      return;
    }
    if (packing && password !== confirm) {
      setError('两次输入的密码不一致。');
      return;
    }
    const accepted = await send(
      packing
        ? {
            type: 'pack',
            settings,
            password,
            ...(draft.mode === 'git' ? { commits: draft.selected } : {}),
          }
        : { type: draft.mode === 'paste' ? 'paste.restore' : 'restore', settings, password },
    );
    if (accepted) {
      setPassword('');
      setConfirm('');
    }
  }
  const preview = state?.preview;
  const previewCurrent =
    !!preview && preview.source === draft.source && selectionKey(preview.commits) === selectedKey;
  const canRun =
    !!state &&
    !busy &&
    (gitExporting || (!!password && validSize(draft.partSizeMB))) &&
    (draft.mode === 'paste' ? state.partsReady && !!draft.outputDir : !!draft.source.trim()) &&
    (draft.mode !== 'git' || (previewCurrent && !!preview?.available.length));
  const branchMatched = !!draft.branch && draft.branch === state?.branch;
  const displayedCommits = branchMatched ? (state?.commits ?? []) : [];
  const commitTotal = branchMatched ? (state?.commitTotal ?? 0) : 0;
  const commitFilteredTotal = branchMatched ? (state?.commitFilteredTotal ?? 0) : 0;
  const commitPage = branchMatched ? (state?.commitPage ?? 1) : 1;
  const commitPageSize = state?.commitPageSize ?? DEFAULT_GIT_COMMIT_PAGE_SIZE;
  const selectedOnly = branchMatched && !!state?.commitSelectedOnly;
  const commitQueried = branchMatched && !!state?.commitQueried;
  const outside = branchMatched ? (state?.commitOutsideSelected ?? 0) : 0;
  const appliedTerms = useMemo(
    () => (branchMatched ? parseKeywordTerms(state?.commitKeyword ?? '') : []),
    [branchMatched, state?.commitKeyword],
  );
  const selectedSet = useMemo(() => new Set(draft.selected), [draft.selected]);
  const allCurrentPageSelected =
    displayedCommits.length > 0 && displayedCommits.every((commit) => selectedSet.has(commit.sha));

  function applyCommitFilter(override?: Partial<Pick<Draft, 'author' | 'keyword'>>) {
    if (previewTimerRef.current) {
      clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    if (override) update(override);
    const current = draftRef.current;
    if (!current.source || !current.branch) return;
    const dispatch = () => {
      const latest = draftRef.current;
      void send({
        type: 'git.commits',
        filter: {
          source: latest.source,
          branch: latest.branch,
          author: latest.author,
          keyword: latest.keyword,
          start: latest.start,
          end: latest.end,
          recentHours: latest.recentHours,
        } satisfies GitFilter,
        pageSize: stateRef.current?.commitPageSize ?? DEFAULT_GIT_COMMIT_PAGE_SIZE,
        selected: latest.selected,
      });
    };
    if (
      sendingRef.current ||
      (stateRef.current?.busy && stateRef.current.operation === 'git.preview')
    ) {
      const waitUntilReady = async () => {
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 50));
          const latestState = await window.desktop.tools.state('zip-text').catch(() => null);
          if (latestState) receive(latestState);
          if (!sendingRef.current && !latestState?.busy) {
            dispatch();
            return;
          }
        }
      };
      void waitUntilReady();
      return;
    }
    dispatch();
  }
  function updateSelection(nextSelected: string[], options?: { exitSelectedOnly?: boolean }) {
    const unique = [...new Set(nextSelected)];
    update({ selected: unique });
    if (branchMatched) {
      void sendCommitView({
        selected: unique,
        ...(options?.exitSelectedOnly ? { selectedOnly: false, page: 1 } : {}),
      });
    }
  }
  function toggle(sha: string) {
    updateSelection(
      selectedSet.has(sha) ? draft.selected.filter((s) => s !== sha) : [...draft.selected, sha],
    );
  }
  function selectCurrentPage(invert = false) {
    if (!displayedCommits.length) return;
    const next = new Set(draft.selected);
    for (const commit of displayedCommits) {
      if (invert && next.has(commit.sha)) next.delete(commit.sha);
      else next.add(commit.sha);
    }
    updateSelection([...next]);
  }
  async function selectAllFiltered() {
    if (!branchMatched || !commitFilteredTotal) return;
    setError('');
    try {
      const response = await window.desktop.tools.command('zip-text', {
        type: 'git.commits.allShas',
      });
      const allShas = response.commitAllShas ?? [];
      if (!allShas.length) return;
      const merged = [...new Set([...draft.selected, ...allShas])];
      updateSelection(merged);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }
  function datePreset(value: string) {
    const day = new Date(),
      format = (d: Date) =>
        `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (value === '24' || value === '48') {
      update({ recentHours: Number(value) as 24 | 48, start: '', end: '' });
      return;
    }
    if (value === 'all') {
      update({ recentHours: 0, start: '', end: '' });
      return;
    }
    const end = value === 'month' ? new Date(day.getFullYear(), day.getMonth() + 1, 0) : day;
    const start =
      value === 'month' ? new Date(day.getFullYear(), day.getMonth(), 1) : new Date(day);
    if (value === 'week') start.setDate(start.getDate() - 6);
    update({ recentHours: 0, start: format(start), end: format(end) });
  }
  function changeMode(mode: Mode) {
    update({ mode, ...(mode === 'pack' ? { selected: [], branch: '', gitSource: '' } : {}) });
    setError('');
    setPassword('');
    setConfirm('');
  }
  const activeMode = modes.find((mode) => mode.id === draft.mode)!;
  return (
    <>
      <PageHeading
        title="ZIP 文本归档"
        eyebrow="本地工具"
        description="把文件或 Git 变更整理为加密文本、直接导出 Git 变更文件，也可还原已有分片。"
        actions={
          <GuidanceButton
            guideId={activeMode.guideId}
            accessibleLabel={`${activeMode.title}使用指引`}
          />
        }
      />
      <div className="tool-tabs" role="tablist" aria-label="归档操作">
        {modes.map((mode, index) => (
          <Button
            htmlType="submit"
            type="text"
            key={mode.id}
            role="tab"
            aria-selected={draft.mode === mode.id}
            aria-controls="zip-operation-panel"
            tabIndex={draft.mode === mode.id ? 0 : -1}
            disabled={busy}
            onClick={() => changeMode(mode.id)}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? modes.length - 1
                    : (index + (event.key === 'ArrowLeft' ? -1 : 1) + modes.length) % modes.length;
              changeMode(modes[next].id);
              event.currentTarget.parentElement
                ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                [next]?.focus();
            }}
          >
            {mode.title}
          </Button>
        ))}
      </div>
      <div className="tool-workspace">
        <section
          className="tool-form"
          id="zip-operation-panel"
          role="tabpanel"
          aria-label={modes.find((mode) => mode.id === draft.mode)?.title}
        >
          <ConfigProvider componentDisabled={busy || !state}>
            <fieldset disabled={busy || !state}>
              {draft.mode !== 'paste' && (
                <div className="tool-field">
                  <label htmlFor="zip-source">
                    {draft.mode === 'restore'
                      ? '文本分片目录'
                      : draft.mode === 'git'
                        ? 'Git 工作目录'
                        : '待归档文件或目录'}
                  </label>
                  <div className="tool-path">
                    <Input
                      id="zip-source"
                      value={draft.source}
                      placeholder="选择或输入本地路径"
                      onChange={(e) => (
                        void window.desktop.tools.choosePath('clear-zip'),
                        update({ source: e.target.value, selected: [], branch: '', gitSource: '' })
                      )}
                    />
                    {draft.mode === 'pack' && (
                      <Button
                        htmlType="submit"
                        type="default"
                        className="secondary-button"
                        onClick={() => void choose('file')}
                      >
                        选文件
                      </Button>
                    )}
                    <Button
                      htmlType="submit"
                      type="default"
                      className="secondary-button"
                      onClick={() => void choose('directory')}
                    >
                      <FolderOpenIcon size={16} />
                      选目录
                    </Button>
                  </div>
                  <p className="tool-hint">
                    {draft.mode === 'restore'
                      ? '选择包含 part-000001.txt 等分片的目录，无需填写原分片大小。'
                      : draft.mode === 'git'
                        ? '提交只确定文件路径，归档读取当前磁盘内容，包含未提交修改。'
                        : '保留目录结构、空目录与二进制文件；完整目录包含隐藏文件。'}
                  </p>
                </div>
              )}
              {draft.mode === 'git' && (
                <div className="tool-git">
                  <div className="tool-section-title">
                    <h2>选择 Git 提交</h2>
                    <Button
                      htmlType="submit"
                      type="default"
                      className="secondary-button"
                      disabled={!draft.source}
                      onClick={() => {
                        update({ selected: [], branch: '', gitSource: draft.source });
                        void send({ type: 'git.branches', source: draft.source });
                      }}
                    >
                      读取分支
                    </Button>
                  </div>
                  {draft.gitSource === draft.source && !!state?.branches.length && (
                    <>
                      <div className="tool-fields-two">
                        <label className="tool-field">
                          查找分支
                          <Input
                            value={draft.branchSearch}
                            placeholder="输入分支名"
                            onChange={(e) => update({ branchSearch: e.target.value })}
                          />
                        </label>
                        <div className="tool-field">
                          <label htmlFor="zip-git-branch">分支</label>
                          <Select
                            id="zip-git-branch"
                            value={draft.branch}
                            onChange={(e) => {
                              markNewRecordChanged();
                              update({ branch: e, selected: [] });
                              void sendCommitView({ selected: [], selectedOnly: false, page: 1 });
                            }}
                          >
                            {state.branches
                              .filter(
                                (b) =>
                                  b.ref === draft.branch ||
                                  b.label.toLowerCase().includes(draft.branchSearch.toLowerCase()),
                              )
                              .map((b) => (
                                <Select.Option data-value={String(b.ref)} key={b.ref} value={b.ref}>
                                  {b.label}
                                </Select.Option>
                              ))}
                          </Select>
                        </div>
                      </div>
                      <div className="tool-fields-two">
                        <div className="tool-field">
                          <label htmlFor="zip-git-author">作者</label>
                          <Input
                            id="zip-git-author"
                            allowClear
                            value={draft.author}
                            placeholder="姓名或邮箱，支持部分匹配"
                            onChange={(e) => update({ author: e.target.value })}
                            onPressEnter={(e) =>
                              applyCommitFilter({ author: e.currentTarget.value })
                            }
                          />
                        </div>
                        <div className="tool-field">
                          <label htmlFor="zip-git-keyword">提交关键字</label>
                          <Input
                            id="zip-git-keyword"
                            allowClear
                            value={draft.keyword}
                            placeholder="标题、正文或哈希，空格分隔多词"
                            onChange={(e) => update({ keyword: e.target.value })}
                            onPressEnter={(e) =>
                              applyCommitFilter({ keyword: e.currentTarget.value })
                            }
                          />
                        </div>
                      </div>
                      <div className="tool-date-presets">
                        {[
                          ['all', '不限'],
                          ['24', '近 1 天'],
                          ['48', '近 2 天'],
                          ['week', '最近 7 天'],
                          ['month', '本月'],
                        ].map(([value, label]) => (
                          <Button
                            type="text"
                            htmlType="button"
                            key={value}
                            className="text-button"
                            onClick={() => datePreset(value)}
                          >
                            {label}
                          </Button>
                        ))}
                      </div>
                      <div className="tool-fields-two">
                        <label className="tool-field">
                          开始日期
                          <DatePicker
                            aria-label="开始日期"
                            value={draft.start ? dayjs(draft.start) : null}
                            onChange={(value) =>
                              update({ start: value?.format('YYYY-MM-DD') ?? '', recentHours: 0 })
                            }
                          />
                        </label>
                        <label className="tool-field">
                          结束日期
                          <DatePicker
                            aria-label="结束日期"
                            value={draft.end ? dayjs(draft.end) : null}
                            onChange={(value) =>
                              update({ end: value?.format('YYYY-MM-DD') ?? '', recentHours: 0 })
                            }
                          />
                        </label>
                      </div>
                      {draft.recentHours > 0 && (
                        <p className="tool-hint">当前范围：过去 {draft.recentHours} 小时。</p>
                      )}
                      <Button
                        htmlType="button"
                        type="default"
                        className="secondary-button"
                        onClick={() => applyCommitFilter()}
                      >
                        应用筛选
                      </Button>
                      <div className="tool-selection-actions">
                        <span className="tool-selection-summary">
                          已选 {draft.selected.length} 项
                          {outside > 0 ? `（其中 ${outside} 项不在当前筛选结果内）` : ''}
                        </span>
                        <div className="tool-selection-buttons">
                          <Button
                            htmlType="button"
                            type="text"
                            className={`text-button tool-filter-toggle${selectedOnly ? ' is-active' : ''}`}
                            aria-pressed={selectedOnly}
                            disabled={!branchMatched || (!selectedOnly && !draft.selected.length)}
                            onClick={() =>
                              void sendCommitView({
                                selectedOnly: !selectedOnly,
                                page: 1,
                                selected: draft.selected,
                              })
                            }
                          >
                            仅看已选
                          </Button>
                          <Button
                            htmlType="button"
                            type="text"
                            className="text-button"
                            disabled={!displayedCommits.length || allCurrentPageSelected}
                            onClick={() => selectCurrentPage(false)}
                          >
                            全选本页
                          </Button>
                          <Button
                            htmlType="button"
                            type="text"
                            className="text-button"
                            disabled={!branchMatched || !commitFilteredTotal}
                            onClick={() => void selectAllFiltered()}
                          >
                            全选全部筛选结果（共 {commitFilteredTotal} 项）
                          </Button>
                          <Button
                            htmlType="button"
                            type="text"
                            className="text-button"
                            disabled={!displayedCommits.length}
                            onClick={() => selectCurrentPage(true)}
                          >
                            反选本页
                          </Button>
                          <Button
                            htmlType="button"
                            type="text"
                            className="text-button"
                            disabled={!draft.selected.length}
                            onClick={() => updateSelection([], { exitSelectedOnly: true })}
                          >
                            清空
                          </Button>
                        </div>
                      </div>
                      <div className="tool-commits" role="list" aria-label="Git 提交列表">
                        {displayedCommits.map((commit) => {
                          const checked = selectedSet.has(commit.sha);
                          return (
                            <div
                              className={`tool-commit-row${checked ? ' is-selected' : ''}`}
                              role="listitem"
                              key={commit.sha}
                            >
                              <Checkbox
                                className="tool-commit"
                                checked={checked}
                                onChange={() => toggle(commit.sha)}
                              >
                                <span className="tool-commit-body">
                                  <strong className="tool-commit-subject">
                                    {renderHighlighted(
                                      splitHighlightSegments(commit.subject, appliedTerms),
                                    )}
                                  </strong>
                                  {commit.bodySnippet && (
                                    <span
                                      className="tool-commit-excerpt"
                                      title={commit.bodySnippet}
                                    >
                                      {renderHighlighted(
                                        splitHighlightSegments(commit.bodySnippet, appliedTerms),
                                      )}
                                    </span>
                                  )}
                                  <small className="tool-commit-meta">
                                    <code className="tool-commit-sha">
                                      {renderHighlighted(
                                        splitShortShaHighlightSegments(commit.sha, appliedTerms, 8),
                                      )}
                                    </code>
                                    <span>
                                      {' '}
                                      · {commit.author} ·{' '}
                                      {commit.timestamp
                                        ? new Date(commit.timestamp * 1000).toLocaleString()
                                        : ''}
                                    </span>
                                    {selectedOnly && commit.inCurrentFilter === false && (
                                      <span className="tool-commit-outside-tag">当前筛选外</span>
                                    )}
                                  </small>
                                </span>
                              </Checkbox>
                            </div>
                          );
                        })}
                        {!displayedCommits.length && (
                          <p className="tool-commits-empty">
                            {selectedOnly ? (
                              <>
                                暂无已选提交。
                                <Button
                                  htmlType="button"
                                  type="text"
                                  className="text-button"
                                  onClick={() =>
                                    void sendCommitView({
                                      selectedOnly: false,
                                      page: 1,
                                      selected: draft.selected,
                                    })
                                  }
                                >
                                  返回筛选结果
                                </Button>
                              </>
                            ) : commitQueried ? (
                              '当前筛选条件下没有匹配的提交，请调整关键字、作者或时间范围后重试。'
                            ) : (
                              '应用筛选后选择提交；查询只读取本机历史。'
                            )}
                          </p>
                        )}
                      </div>
                      {branchMatched && commitTotal > 0 && (
                        <div className="tool-commits-pagination">
                          <Pagination
                            size="small"
                            current={commitPage}
                            pageSize={commitPageSize}
                            total={commitTotal}
                            pageSizeOptions={[...GIT_COMMIT_PAGE_SIZES]}
                            showSizeChanger
                            showQuickJumper
                            showTotal={(total, range) =>
                              `第 ${range[0]}-${range[1]} 项，共 ${total} 条`
                            }
                            onChange={(page, nextSize) => {
                              const validPageSize = (
                                GIT_COMMIT_PAGE_SIZES as readonly number[]
                              ).includes(nextSize)
                                ? (nextSize as GitCommitPageSize)
                                : commitPageSize;
                              void sendCommitView({
                                page: validPageSize !== commitPageSize ? 1 : page,
                                pageSize: validPageSize,
                                selected: draft.selected,
                              });
                            }}
                          />
                        </div>
                      )}
                      <Button
                        htmlType="submit"
                        type="default"
                        className="secondary-button"
                        disabled={!draft.selected.length}
                        onClick={() =>
                          void send({
                            type: 'git.preview',
                            source: draft.source,
                            commits: draft.selected,
                          })
                        }
                      >
                        刷新文件预览
                      </Button>
                    </>
                  )}
                  {previewCurrent && (
                    <div className="tool-preview">
                      <h3>
                        {gitExporting ? '将导出' : '将打包'} {preview.available.length} 个文件
                        {preview.missing.length > 0
                          ? `，跳过 ${preview.missing.length} 个缺失文件`
                          : ''}
                      </h3>
                      <p>当前未压缩大小：{(preview.bytes / 1_000_000).toFixed(2)} MB</p>
                      <Collapse
                        ghost
                        defaultActiveKey={true ? ['details'] : []}
                        items={[
                          {
                            key: 'details',
                            label: <>文件范围</>,
                            forceRender: true,
                            children: (
                              <>
                                <ul>
                                  {preview.available.slice(0, visibleFiles).map((name) => (
                                    <li key={name}>
                                      {name}{' '}
                                      <small>({(preview.sizes[name] / 1024).toFixed(1)} KB)</small>
                                    </li>
                                  ))}
                                </ul>
                              </>
                            ),
                          },
                        ]}
                      />
                      {!!preview.missing.length && (
                        <Collapse
                          ghost
                          defaultActiveKey={true ? ['details'] : []}
                          items={[
                            {
                              key: 'details',
                              label: <>缺失文件，不输出删除指令</>,
                              forceRender: true,
                              children: (
                                <>
                                  <ul>
                                    {preview.missing.slice(0, visibleFiles).map((name) => (
                                      <li key={name}>{name}</li>
                                    ))}
                                  </ul>
                                </>
                              ),
                            },
                          ]}
                        />
                      )}
                      {Math.max(preview.available.length, preview.missing.length) >
                        visibleFiles && (
                        <Button
                          htmlType="submit"
                          type="text"
                          className="text-button"
                          onClick={() => setVisibleFiles((count) => count + 200)}
                        >
                          显示更多文件
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}
              {draft.mode === 'paste' && (
                <div className="tool-paste">
                  <div className="tool-section-title">
                    <h2>收集文本分片</h2>
                    <Button
                      htmlType="submit"
                      type="default"
                      className="secondary-button"
                      onClick={() => void send({ type: 'paste.capture' })}
                    >
                      <ClipboardTextIcon size={16} />
                      从剪贴板加入
                    </Button>
                  </div>
                  <p className="tool-hint">
                    先复制一个 TXT 的完整内容，再按 {pasteShortcut}{' '}
                    加入分片。顺序不限，重复会自动跳过。
                  </p>
                  <div
                    className="tool-paste-target"
                    ref={pasteTarget}
                    tabIndex={0}
                    role="textbox"
                    aria-label="粘贴分片区域"
                    aria-readonly="true"
                    aria-disabled={busy || !state}
                    aria-keyshortcuts={
                      window.desktop.platform === 'darwin' ? 'Meta+V' : 'Control+V'
                    }
                    onClick={() => pasteTarget.current?.focus({ preventScroll: true })}
                  >
                    <ClipboardTextIcon size={24} />
                    <div>
                      <strong>按 {pasteShortcut} 粘贴分片</strong>
                      <span>点击此处后粘贴；每次加入一片，可连续添加。</span>
                    </div>
                  </div>
                  <p className={state?.partsReady ? 'tool-ready' : 'tool-hint'} role="status">
                    {state?.partsDescription}
                  </p>
                  {state?.notice && (
                    <p className="tool-ready" role="status">
                      {state.notice}
                    </p>
                  )}
                  <div className="tool-parts">
                    {state?.parts.slice(0, visibleParts).map((part) => (
                      <div className="tool-part" key={part.id}>
                        <div>
                          <strong>
                            第 {part.index} / {part.count} 片
                          </strong>
                          <small>{(part.size / 1_000_000).toFixed(2)} MB</small>
                          <code>{part.preview}…</code>
                          {part.error && <p className="tool-error">{part.error}</p>}
                        </div>
                        <Button
                          htmlType="submit"
                          type="text"
                          className="text-button"
                          aria-label={`替换第 ${part.index} 片`}
                          onClick={() => void send({ type: 'paste.capture', replaceId: part.id })}
                        >
                          从剪贴板替换
                        </Button>
                        <Button
                          htmlType="submit"
                          type="text"
                          className="text-button"
                          aria-label={`移除第 ${part.index} 片`}
                          onClick={() => void send({ type: 'paste.remove', id: part.id })}
                        >
                          移除
                        </Button>
                      </div>
                    ))}
                  </div>
                  {(state?.parts.length ?? 0) > visibleParts && (
                    <Button
                      htmlType="submit"
                      type="text"
                      className="text-button"
                      onClick={() => setVisibleParts((n) => n + 200)}
                    >
                      显示更多分片
                    </Button>
                  )}
                  {!!state?.parts.length && (
                    <Button
                      htmlType="submit"
                      type="text"
                      className="text-button"
                      onClick={() => void send({ type: 'paste.clear' })}
                    >
                      清空本次分片
                    </Button>
                  )}
                </div>
              )}
              {draft.mode === 'git' && (
                <div className="tool-field tool-output-mode">
                  <span className="tool-field-label">输出方式</span>
                  <SegmentedControl
                    label="输出方式"
                    value={draft.gitOutputMode}
                    disabled={busy || !state}
                    options={[
                      { value: 'archive', label: '加密 TXT 分片' },
                      { value: 'export', label: '直接导出文件' },
                    ]}
                    onChange={(gitOutputMode) => {
                      update({ gitOutputMode });
                      setError('');
                    }}
                  />
                  <p className="tool-hint">
                    {gitExporting
                      ? '免密码直接按原目录结构导出已选提交对应的当前磁盘文件，不加密、不覆盖已有目录。'
                      : '按当前磁盘内容加密打包为可还原的 TXT 分片，需设置归档密码。'}
                  </p>
                </div>
              )}
              <div className="tool-field">
                <label htmlFor="zip-output">输出位置</label>
                <div className="tool-path">
                  <Input
                    id="zip-output"
                    aria-describedby="zip-output-hint"
                    value={draft.outputDir}
                    placeholder={
                      draft.mode === 'paste'
                        ? '请选择输出目录'
                        : gitExporting
                          ? '留空保存到 Git 工作目录旁'
                          : packing
                            ? '留空保存到源文件或目录旁'
                            : '留空保存到分片目录内'
                    }
                    onChange={(e) => update({ outputDir: e.target.value })}
                  />
                  <Button
                    htmlType="submit"
                    type="default"
                    className="secondary-button"
                    onClick={() => void choose('output')}
                  >
                    <FolderOpenIcon size={16} />
                    选择
                  </Button>
                </div>
              </div>
              <p className="tool-hint" id="zip-output-hint">
                {gitExporting ? (
                  <>
                    {exportOutputPreview ? (
                      <>
                        预计保存到 <code>{exportOutputPreview}</code>。
                      </>
                    ) : (
                      '在输出位置新建“原名称-export”文件夹；留空则保存到 Git 工作目录旁。'
                    )}
                    名称已占用时自动编号，保留已有文件。
                  </>
                ) : packing ? (
                  '在输出位置新建“原名称.txtparts”；留空则保存到源文件或目录旁。已有目标目录不会被覆盖。'
                ) : (
                  <>
                    {restoreOutputPreview ? (
                      <>
                        预计保存到 <code>{restoreOutputPreview}</code>。
                      </>
                    ) : (
                      '还原时新建 restored 文件夹。'
                    )}
                    名称已占用时自动编号，保留已有文件。
                  </>
                )}
              </p>
              {packing && (
                <div className="tool-field tool-part-size">
                  <label htmlFor="zip-part-size">每个 TXT 大小上限</label>
                  <div className="tool-inline">
                    <InputNumber
                      id="zip-part-size"
                      min={1}
                      max={200}
                      step={1}
                      value={draft.partSizeMB || null}
                      onChange={(value) => update({ partSizeMB: value ?? 0 })}
                    />
                    <span>MB</span>
                  </div>
                  <small>1～200 MB，默认 50 MB。</small>
                </div>
              )}
              {!gitExporting && (
                <div className="tool-fields-two">
                  <label className="tool-field">
                    {packing ? '设置归档密码' : '归档密码'}
                    <Input.Password
                      autoComplete="new-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                    />
                  </label>
                  {packing && (
                    <label className="tool-field">
                      再次输入密码
                      <Input.Password
                        autoComplete="new-password"
                        value={confirm}
                        onChange={(e) => setConfirm(e.target.value)}
                      />
                    </label>
                  )}
                </div>
              )}
            </fieldset>
          </ConfigProvider>
          {(error || state?.error) && (
            <p className="tool-error" role="alert">
              {error || state?.error}
            </p>
          )}
          <div className="tool-run">
            <Button
              htmlType="submit"
              type="primary"
              className="primary-button"
              disabled={!canRun}
              onClick={() => void start()}
            >
              {gitExporting ? (
                <ExportIcon size={18} />
              ) : packing ? (
                <ArchiveIcon size={18} />
              ) : (
                <ArrowRightIcon size={18} />
              )}
              {gitExporting ? '导出文件' : packing ? '开始归档' : '开始还原'}
            </Button>
            <span>
              {gitExporting
                ? '直接导出当前磁盘文件，不加密，不修改原仓库。'
                : '密码仅用于本次处理，不会保存。'}
            </span>
          </div>
        </section>
        <aside className="tool-status" aria-label="工具运行状态">
          <h2>{state?.busy ? '正在处理' : state?.output ? '本次结果' : '准备开始'}</h2>
          {state?.busy && state.progress && (
            <div className="tool-progress" role="status">
              <strong>{state.progress.phase}</strong>
              <Progress
                aria-label="当前阶段进度"
                showInfo={false}
                status="active"
                percent={
                  state.progress.total === null
                    ? 0
                    : state.progress.total
                      ? Math.min(100, (state.progress.processed / state.progress.total) * 100)
                      : 100
                }
              />
              <small>
                {state.progress.total !== null
                  ? `${(state.progress.processed / 1_000_000).toFixed(1)} / ${(state.progress.total / 1_000_000).toFixed(1)} MB`
                  : `${(state.progress.processed / 1_000_000).toFixed(1)} MB`}
              </small>
              {state.progress.filename && (
                <p title={state.progress.filename}>{state.progress.filename}</p>
              )}
            </div>
          )}
          {state?.busy && <p>可以切换到工作台其他页面，处理会继续。任务完成前暂时无法退出应用。</p>}
          {state?.output && !state.busy && (
            <div className="tool-result">
              <CheckCircleIcon size={30} weight="duotone" />
              <p>处理完成，文件已保存。</p>
              <code>{state.output}</code>
              <Button
                htmlType="submit"
                type="default"
                className="secondary-button"
                onClick={() =>
                  void window.desktop.tools.openOutput('zip-text').catch((e) => setError(String(e)))
                }
              >
                打开结果目录
              </Button>
              <Button
                htmlType="submit"
                type="text"
                className="text-button"
                onClick={() =>
                  void window.desktop.copyText(state.output).catch((e) => setError(String(e)))
                }
              >
                复制输出路径
              </Button>
            </div>
          )}
          {!state?.busy && !state?.output && (
            <>
              {gitExporting ? (
                <ExportIcon className="tool-status-icon" size={40} weight="duotone" />
              ) : (
                <ArchiveIcon className="tool-status-icon" size={40} weight="duotone" />
              )}
              <p>
                {gitExporting
                  ? '选择提交和输出位置后直接导出文件，无需密码。'
                  : '选择输入、输出位置和密码后开始。'}
              </p>
            </>
          )}
          <div className="tool-status-note">
            <p>与原独立工具的文本分片互通。</p>
            <p>全部在本机处理，不上传文件。</p>
          </div>
        </aside>
      </div>
    </>
  );
}
