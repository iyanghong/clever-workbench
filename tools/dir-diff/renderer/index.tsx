import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Empty,
  Input,
  Segmented,
  Select,
  Tag,
  Tooltip,
} from 'antd';
import {
  ArrowLeftIcon,
  ArrowsLeftRightIcon,
  CaretDownIcon,
  CaretRightIcon,
  CopyIcon,
  DownloadSimpleIcon,
  FileCodeIcon,
  FolderOpenIcon,
  GitBranchIcon,
  MagnifyingGlassIcon,
  XIcon,
} from '@phosphor-icons/react';
import { PageHeading } from '../../../src/shared/WorkspaceUI';
import { DiffViewer, type DiffViewMode } from '../../../src/shared/DiffViewer';
import { GuidanceButton } from '../../../src/features/guidance/Guidance';
import type { ToolPageProps } from '../../../src/tool-types';
import {
  defaultDirDiffSettings,
  type DirCompareStatus,
  type DirDiffCommand,
  type DirDiffSettings,
  type DirDiffState,
  type DirDiffTab,
  type GitTreeSortBy,
} from '../contract';
import {
  buildCompareTree,
  buildGitFolderTree,
  collectCompareFolderKeys,
  collectGitFolderKeys,
  compareStatusLabel,
  filterCompareEntries,
  filterGitEntries,
  formatBytes,
  formatLocalDateTime,
  formatLocalDateTimeFull,
  workingStatusLabel,
  type CompareTreeNode,
  type GitFolderNode,
} from '../tree-utils';
import './dir-diff.css';

const cleanError = (cause: unknown) =>
  String(cause).replace(/^Error: (Error invoking remote method '[^']+': Error: )?/, '');

const compareStatusShort = (status: DirCompareStatus) => {
  switch (status) {
    case 'added':
      return '+';
    case 'removed':
      return '-';
    case 'modified':
      return 'M';
    case 'same':
      return '=';
    case 'skipped':
      return '!';
  }
};

export default function DirDiffPage(_props: ToolPageProps) {
  const [tab, setTab] = useState<DirDiffTab>('compare');
  const [state, setState] = useState<DirDiffState | null>(null);
  const [settings, setSettings] = useState<DirDiffSettings>(defaultDirDiffSettings);
  const [localError, setLocalError] = useState('');
  const [copyFeedback, setCopyFeedback] = useState('');

  // Compare view filters
  const [onlyDiff, setOnlyDiff] = useState(true);
  const [statusFilter, setStatusFilter] = useState<'all' | DirCompareStatus>('all');
  const [compareSearch, setCompareSearch] = useState('');
  const [expandedCompareDirs, setExpandedCompareDirs] = useState<Set<string>>(() => new Set());
  const [showAllLines, setShowAllLines] = useState(false);

  // Git tree view filters
  const [selectedBranch, setSelectedBranch] = useState('');
  const [gitSearch, setGitSearch] = useState('');
  const [gitStartDate, setGitStartDate] = useState('');
  const [gitEndDate, setGitEndDate] = useState('');
  const [hideUntracked, setHideUntracked] = useState(false);
  const [expandedGitDirs, setExpandedGitDirs] = useState<Set<string>>(() => new Set());

  const hydratedRef = useRef(false);
  const lastCompareStampRef = useRef(0);
  const lastGitStampRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  const flashCopied = useCallback((message: string) => {
    setCopyFeedback(message);
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopyFeedback(''), 2000);
  }, []);

  useEffect(
    () => () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const applyState = useCallback((next: DirDiffState) => {
    setState(next);
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      setSettings(next.settings);
    }
    if (next.selectedBranch) {
      setSelectedBranch((prev) => prev || next.selectedBranch);
    }
  }, []);

  const send = useCallback(
    async (command: DirDiffCommand) => {
      setLocalError('');
      try {
        const next = await window.desktop.tools.command('dir-diff', command);
        applyState(next);
        return next;
      } catch (cause) {
        setLocalError(cleanError(cause));
        return null;
      }
    },
    [applyState],
  );

  const persistSettings = useCallback(
    (patch: Partial<DirDiffSettings>) => {
      setSettings((prev) => {
        const next = { ...prev, ...patch };
        void window.desktop.tools
          .command('dir-diff', { type: 'settings', settings: next })
          .then(applyState)
          .catch(() => {});
        return next;
      });
    },
    [applyState],
  );

  useEffect(() => {
    let active = true;
    void window.desktop.tools
      .state('dir-diff')
      .then((initial) => {
        if (!active) return;
        applyState(initial);
        if (initial.selectedBranch) setSelectedBranch(initial.selectedBranch);
      })
      .catch((cause) => {
        if (active) setLocalError(cleanError(cause));
      });
    return () => {
      active = false;
    };
  }, [applyState]);

  useEffect(() => {
    if (!state?.busy) return;
    const timer = window.setInterval(() => {
      void window.desktop.tools
        .state('dir-diff')
        .then((next) => {
          applyState(next);
          if (next.selectedBranch && next.branchesLoadedFor === settings.gitDir.trim()) {
            setSelectedBranch(next.selectedBranch);
          }
        })
        .catch(() => {});
    }, 250);
    return () => window.clearInterval(timer);
  }, [state?.busy, applyState, settings.gitDir]);

  // Filtered compare entries & tree
  const filteredCompareEntries = useMemo(
    () =>
      state?.compare
        ? filterCompareEntries(state.compare.entries, {
            onlyDiff,
            status: statusFilter,
            search: compareSearch,
          })
        : [],
    [state?.compare, onlyDiff, statusFilter, compareSearch],
  );

  const compareTree = useMemo(
    () => buildCompareTree(filteredCompareEntries),
    [filteredCompareEntries],
  );

  useEffect(() => {
    if (!state?.compare) return;
    if (state.compare.scannedAt !== lastCompareStampRef.current) {
      lastCompareStampRef.current = state.compare.scannedAt;
      setExpandedCompareDirs(new Set(collectCompareFolderKeys(buildCompareTree(state.compare.entries))));
    }
  }, [state?.compare]);

  useEffect(() => {
    if (compareSearch.trim()) {
      setExpandedCompareDirs(new Set(collectCompareFolderKeys(compareTree)));
    }
  }, [compareSearch, compareTree]);

  // Filtered git tree entries & tree
  const filteredGitEntries = useMemo(
    () =>
      state?.gitTree
        ? filterGitEntries(state.gitTree.entries, {
            search: gitSearch,
            hideUntracked,
            startDate: gitStartDate,
            endDate: gitEndDate,
            sortBy: settings.gitSortBy,
          })
        : [],
    [state?.gitTree, gitSearch, hideUntracked, gitStartDate, gitEndDate, settings.gitSortBy],
  );

  const gitFolderTree = useMemo(
    () => buildGitFolderTree(filteredGitEntries, settings.gitSortBy),
    [filteredGitEntries, settings.gitSortBy],
  );

  useEffect(() => {
    if (!state?.gitTree) return;
    if (state.gitTree.scannedAt !== lastGitStampRef.current) {
      lastGitStampRef.current = state.gitTree.scannedAt;
      const topFolders = buildGitFolderTree(state.gitTree.entries, settings.gitSortBy)
        .filter((node) => node.kind === 'folder')
        .map((node) => node.key);
      setExpandedGitDirs(new Set(topFolders));
      setSelectedBranch(state.gitTree.branch);
    }
  }, [state?.gitTree, settings.gitSortBy]);

  useEffect(() => {
    if (gitSearch.trim() || gitStartDate || gitEndDate) {
      setExpandedGitDirs(new Set(collectGitFolderKeys(gitFolderTree)));
    }
  }, [gitSearch, gitStartDate, gitEndDate, gitFolderTree]);

  const pickDirectory = async (field: 'leftDir' | 'rightDir' | 'gitDir') => {
    setLocalError('');
    try {
      const picked = await window.desktop.tools.choosePath('directory');
      if (!picked) return;
      persistSettings({ [field]: picked });
      if (field === 'gitDir') {
        setSelectedBranch('');
      }
    } catch (cause) {
      setLocalError(cleanError(cause));
    }
  };

  const copyText = async (value: string, label: string) => {
    try {
      await window.desktop.copyText(value);
      flashCopied(`已复制${label}`);
    } catch (cause) {
      setLocalError(cleanError(cause));
    }
  };

  const runCompare = () => {
    void send({
      type: 'compare',
      leftDir: settings.leftDir,
      rightDir: settings.rightDir,
      ignoreCommonNoise: settings.ignoreCommonNoise,
      useGitignore: settings.useGitignore,
      customIgnore: settings.customIgnore,
      ignoreEol: settings.ignoreEol,
      ignoreWhitespace: settings.ignoreWhitespace,
    });
  };

  const openFileDiff = (relativePath: string, forceLarge = false) => {
    setShowAllLines(false);
    void send({ type: 'load-file-diff', relativePath, forceLarge });
  };

  const exportCompare = async (format: 'diff' | 'markdown' | 'csv') => {
    const extMap = {
      diff: { name: 'directory-diff.diff', exts: ['diff', 'patch'], title: '导出差异补丁 (.diff)' },
      markdown: { name: 'directory-diff.md', exts: ['md'], title: '导出差异清单 (Markdown)' },
      csv: { name: 'directory-diff.csv', exts: ['csv'], title: '导出差异清单 (CSV)' },
    };
    const meta = extMap[format];
    try {
      const targetPath = await window.desktop.tools.chooseSavePath({
        title: meta.title,
        defaultName: meta.name,
        extensions: meta.exts,
      });
      if (!targetPath) return;
      await send({
        type: 'export-compare',
        format,
        targetPath,
        relativePaths: filteredCompareEntries.map((entry) => entry.relativePath),
      });
    } catch (cause) {
      setLocalError(cleanError(cause));
    }
  };

  const loadBranches = async () => {
    const next = await send({ type: 'git-branches', sourceDir: settings.gitDir });
    if (next?.selectedBranch) setSelectedBranch(next.selectedBranch);
  };

  const runGitScan = (overrideBranch?: string) => {
    const branch = overrideBranch ?? (state?.branchesLoadedFor === settings.gitDir.trim() ? selectedBranch : '');
    void send({
      type: 'git-scan',
      sourceDir: settings.gitDir,
      ...(branch ? { branch } : {}),
    });
  };

  const exportGitTree = async (format: 'csv' | 'markdown') => {
    const meta =
      format === 'csv'
        ? { name: 'git-file-dates.csv', exts: ['csv'], title: '导出 Git 提交日期清单 (CSV)' }
        : { name: 'git-file-dates.md', exts: ['md'], title: '导出 Git 提交日期清单 (Markdown)' };
    try {
      const targetPath = await window.desktop.tools.chooseSavePath({
        title: meta.title,
        defaultName: meta.name,
        extensions: meta.exts,
      });
      if (!targetPath) return;
      await send({
        type: 'export-git-tree',
        format,
        targetPath,
        relativePaths: filteredGitEntries.map((entry) => entry.relativePath),
      });
    } catch (cause) {
      setLocalError(cleanError(cause));
    }
  };

  const toggleCompareDir = (key: string) => {
    setExpandedCompareDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleGitDir = (key: string) => {
    setExpandedGitDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderCompareTreeNodes = (nodes: readonly CompareTreeNode[], depth = 0) => (
    <ul className="dir-diff-tree-list" role={depth === 0 ? 'tree' : 'group'}>
      {nodes.map((node) => {
        if (node.kind === 'folder') {
          const open = expandedCompareDirs.has(node.key);
          return (
            <li key={node.key} role="treeitem" aria-expanded={open}>
              <button
                type="button"
                className="dir-diff-tree-item"
                style={{ paddingLeft: `${8 + depth * 16}px` }}
                onClick={() => toggleCompareDir(node.key)}
              >
                {open ? <CaretDownIcon size={13} /> : <CaretRightIcon size={13} />}
                <FolderOpenIcon size={15} />
                <span className="dir-diff-tree-name" title={node.relativePath}>
                  {node.name}
                </span>
                {node.diffCount > 0 && <Tag>{node.diffCount}</Tag>}
              </button>
              {open && renderCompareTreeNodes(node.children, depth + 1)}
            </li>
          );
        }
        const entry = node.entry!;
        const selected = state?.selectedDiffPath === entry.relativePath;
        return (
          <li key={node.key} role="treeitem" aria-selected={selected}>
            <button
              type="button"
              className={`dir-diff-tree-item${selected ? ' is-selected' : ''}`}
              style={{ paddingLeft: `${24 + depth * 16}px` }}
              onClick={() => openFileDiff(entry.relativePath)}
              title={entry.relativePath}
            >
              <span className={`dir-diff-status-dot dir-diff-status-${entry.status}`}>
                {compareStatusShort(entry.status)}
              </span>
              <FileCodeIcon size={14} />
              <span className="dir-diff-tree-name">{node.name}</span>
              {entry.binary && <Tag>二进制</Tag>}
            </button>
          </li>
        );
      })}
    </ul>
  );

  const renderGitRows = (nodes: readonly GitFolderNode[], depth = 0): ReactNode[] => {
    const out: ReactNode[] = [];
    for (const node of nodes) {
      if (node.kind === 'folder') {
        const open = expandedGitDirs.has(node.key);
        const latestTip =
          node.latestCommitTimestamp !== null
            ? `目录下最新提交：${formatLocalDateTime(node.latestCommitTimestamp)} · ${node.latestCommitSha} · ${node.latestAuthor}：${node.latestSubject}`
            : '目录下暂无已提交文件';
        out.push(
          <div key={node.key} className="dir-diff-git-row" role="treeitem" aria-expanded={open}>
            <div className="dir-diff-git-name-cell" style={{ paddingLeft: `${depth * 18}px` }}>
              <button
                type="button"
                className="dir-diff-git-folder-btn"
                onClick={() => toggleGitDir(node.key)}
                title={node.relativePath}
              >
                {open ? <CaretDownIcon size={13} /> : <CaretRightIcon size={13} />}
                <FolderOpenIcon size={15} />
                <span className="dir-diff-tree-name">{node.name}</span>
              </button>
              <Tag>{node.trackedCount} 个已跟踪</Tag>
              {node.dirtyCount > 0 && <Tag color="orange">{node.dirtyCount} 处未提交</Tag>}
            </div>
            <Tooltip title={latestTip}>
              <span
                className={`dir-diff-git-date${node.latestCommitTimestamp === null ? ' is-muted' : ''}`}
              >
                {formatLocalDateTime(node.latestCommitTimestamp)}
              </span>
            </Tooltip>
            <div className="dir-diff-git-commit" title={latestTip}>
              {node.latestCommitSha ? (
                <>
                  <span className="dir-diff-git-sha">{node.latestCommitSha}</span>
                  <span className="dir-diff-git-subject">
                    {node.latestAuthor} · {node.latestSubject}
                  </span>
                </>
              ) : (
                <span>—</span>
              )}
            </div>
            <div className="dir-diff-git-actions">
              <Button
                type="text"
                size="small"
                aria-label={`复制目录路径 ${node.relativePath}`}
                icon={<CopyIcon size={14} />}
                onClick={() => void copyText(node.relativePath, '目录路径')}
              />
            </div>
          </div>,
        );
        if (open) {
          out.push(...renderGitRows(node.children, depth + 1));
        }
        continue;
      }

      const entry = node.entry!;
      const statusText = workingStatusLabel(entry.workingStatus);
      const dateTip = entry.tracked
        ? `提交时间：${formatLocalDateTimeFull(entry.commitTimestamp ? entry.commitTimestamp * 1000 : null)}${
            entry.mtimeMs ? `；本机修改：${formatLocalDateTimeFull(entry.mtimeMs)}` : ''
          }`
        : `未跟踪文件；本机修改：${formatLocalDateTimeFull(entry.mtimeMs)}`;
      const commitTip = entry.tracked
        ? `${entry.commitFullSha || entry.commitSha}\n${entry.author}\n${entry.subject}`
        : '尚未提交至 Git';

      out.push(
        <div key={node.key} className="dir-diff-git-row" role="treeitem">
          <div className="dir-diff-git-name-cell" style={{ paddingLeft: `${18 + depth * 18}px` }}>
            <FileCodeIcon size={14} />
            <span className="dir-diff-tree-name" title={entry.relativePath}>
              {node.name}
            </span>
            {entry.isSubmodule && <Tag>子模块</Tag>}
            {statusText && (
              <Tag
                color={
                  entry.workingStatus === 'deleted'
                    ? 'red'
                    : entry.workingStatus === 'modified'
                      ? 'orange'
                      : 'default'
                }
              >
                {statusText}
              </Tag>
            )}
          </div>
          <Tooltip title={dateTip}>
            <span className={`dir-diff-git-date${!entry.tracked ? ' is-muted' : ''}`}>
              {entry.tracked ? formatLocalDateTime(entry.commitTimestamp) : '—'}
            </span>
          </Tooltip>
          <div className="dir-diff-git-commit" title={commitTip}>
            {entry.tracked && entry.commitSha ? (
              <>
                <span className="dir-diff-git-sha">{entry.commitSha}</span>
                <span className="dir-diff-git-subject">
                  {entry.author} · {entry.subject}
                </span>
              </>
            ) : (
              <span>{entry.mtimeMs ? `本机 ${formatLocalDateTime(Math.floor(entry.mtimeMs / 1000))}` : '—'}</span>
            )}
          </div>
          <div className="dir-diff-git-actions">
            <Button
              type="text"
              size="small"
              aria-label={`复制文件路径 ${entry.relativePath}`}
              icon={<CopyIcon size={14} />}
              onClick={() => void copyText(entry.relativePath, '相对路径')}
            />
            {entry.commitSha && (
              <Button
                type="text"
                size="small"
                aria-label={`复制提交哈希 ${entry.commitSha}`}
                onClick={() => void copyText(entry.commitSha, '提交哈希')}
              >
                SHA
              </Button>
            )}
          </div>
        </div>,
      );
    }
    return out;
  };

  const activeError = localError || state?.error || '';
  const selectedCompareEntry = state?.compare?.entries.find(
    (entry) => entry.relativePath === state.selectedDiffPath,
  );
  const diffOnlyExportCount = filteredCompareEntries.filter(
    (entry) => entry.status === 'added' || entry.status === 'removed' || entry.status === 'modified',
  ).length;

  return (
    <div className="dir-diff-page">
      <PageHeading
        eyebrow="本地工具"
        title="目录对比与 Git"
        description="只读对比两个本地目录的内容差异，或按文件树查看 Git 目录各文件的最后提交日期。"
        actions={<GuidanceButton placement="dir-diff" />}
      />

      <div className="tool-tabs" role="tablist" aria-label="目录对比与 Git 模式">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'compare'}
          onClick={() => setTab('compare')}
        >
          目录对比
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'git-tree'}
          onClick={() => setTab('git-tree')}
        >
          Git 文件提交树
        </button>
      </div>

      {state?.busy && (
        <div className="dir-diff-banner" role="status" aria-live="polite">
          <div className="dir-diff-progress-meta">
            <strong>
              {state.progress?.phase || '正在处理'}
              {state.progress
                ? state.progress.total !== null
                  ? `（${state.progress.processed} / ${state.progress.total}）`
                  : `（已处理 ${state.progress.processed} 项）`
                : ''}
            </strong>
            {state.progress?.filename && (
              <span className="dir-diff-progress-file">{state.progress.filename}</span>
            )}
          </div>
          <Button
            danger
            size="small"
            icon={<XIcon size={14} />}
            onClick={() => void send({ type: 'cancel' })}
          >
            取消
          </Button>
        </div>
      )}

      {activeError && (
        <Alert
          type="error"
          showIcon
          role="alert"
          title={activeError}
          closable
          onClose={() => {
            setLocalError('');
            void send({ type: 'clear-notice' });
          }}
        />
      )}

      {(state?.notice || copyFeedback) && !activeError && (
        <Alert
          type="success"
          showIcon
          role="status"
          title={copyFeedback || state?.notice}
          closable
          onClose={() => {
            setCopyFeedback('');
            void send({ type: 'clear-notice' });
          }}
          action={
            state?.output && !copyFeedback ? (
              <div className="dir-diff-export-group">
                <Button
                  size="small"
                  onClick={() => void window.desktop.tools.openOutput('dir-diff')}
                >
                  打开导出文件
                </Button>
                <Button
                  size="small"
                  onClick={() => void copyText(state.output, '导出路径')}
                >
                  复制路径
                </Button>
              </div>
            ) : undefined
          }
        />
      )}

      {tab === 'compare' ? (
        <>
          <Card className="dir-diff-card" size="small">
            <div className="dir-diff-path-grid">
              <div className="dir-diff-path-field">
                <label className="dir-diff-path-label" htmlFor="dir-diff-left">
                  基准目录（左）
                </label>
                <div className="dir-diff-path-row">
                  <Input
                    id="dir-diff-left"
                    aria-label="基准目录（左）"
                    value={settings.leftDir}
                    placeholder="选择或输入旧版本／基准目录路径"
                    onChange={(event) => persistSettings({ leftDir: event.target.value })}
                    disabled={state?.busy}
                  />
                  <Button onClick={() => void pickDirectory('leftDir')} disabled={state?.busy}>
                    选择目录
                  </Button>
                </div>
              </div>

              <Button
                aria-label="交换两侧目录"
                icon={<ArrowsLeftRightIcon size={15} />}
                onClick={() =>
                  persistSettings({ leftDir: settings.rightDir, rightDir: settings.leftDir })
                }
                disabled={state?.busy}
              >
                交换
              </Button>

              <div className="dir-diff-path-field">
                <label className="dir-diff-path-label" htmlFor="dir-diff-right">
                  对比目录（右）
                </label>
                <div className="dir-diff-path-row">
                  <Input
                    id="dir-diff-right"
                    aria-label="对比目录（右）"
                    value={settings.rightDir}
                    placeholder="选择或输入新版本／对比目录路径"
                    onChange={(event) => persistSettings({ rightDir: event.target.value })}
                    disabled={state?.busy}
                  />
                  <Button onClick={() => void pickDirectory('rightDir')} disabled={state?.busy}>
                    选择目录
                  </Button>
                </div>
              </div>
            </div>

            <div className="dir-diff-options-row">
              <Checkbox
                checked={settings.ignoreCommonNoise}
                onChange={(event) => persistSettings({ ignoreCommonNoise: event.target.checked })}
                disabled={state?.busy}
              >
                忽略常见噪声（.git、node_modules 等）
              </Checkbox>
              <Checkbox
                checked={settings.useGitignore}
                onChange={(event) => persistSettings({ useGitignore: event.target.checked })}
                disabled={state?.busy}
              >
                遵守目录内 .gitignore
              </Checkbox>
              <Checkbox
                checked={settings.ignoreEol}
                onChange={(event) => persistSettings({ ignoreEol: event.target.checked })}
                disabled={state?.busy}
              >
                忽略换行符差异（CRLF/LF）
              </Checkbox>
              <Checkbox
                checked={settings.ignoreWhitespace}
                onChange={(event) => persistSettings({ ignoreWhitespace: event.target.checked })}
                disabled={state?.busy}
              >
                忽略首尾及连续空白
              </Checkbox>
            </div>

            <div className="dir-diff-custom-row">
              <Input
                aria-label="自定义忽略规则"
                className="dir-diff-custom-input"
                value={settings.customIgnore}
                placeholder="自定义忽略规则（逗号或换行分隔，例如 dist/, *.log, coverage）"
                onChange={(event) => persistSettings({ customIgnore: event.target.value })}
                disabled={state?.busy}
              />
              <Button
                type="primary"
                onClick={runCompare}
                disabled={state?.busy || !settings.leftDir.trim() || !settings.rightDir.trim()}
              >
                开始对比
              </Button>
            </div>
          </Card>

          {state?.compare && (
            <>
              {state.compare.limitReached && (
                <Alert type="warning" showIcon title={state.compare.limitMessage} />
              )}

              <div className="dir-diff-summary-bar">
                <div className="dir-diff-stats" aria-label="目录对比统计">
                  <Tag color="green">新增 {state.compare.counts.added}</Tag>
                  <Tag color="blue">修改 {state.compare.counts.modified}</Tag>
                  <Tag color="red">删除 {state.compare.counts.removed}</Tag>
                  <Tag>一致 {state.compare.counts.same}</Tag>
                  {state.compare.counts.skipped > 0 && (
                    <Tag color="orange">跳过 {state.compare.counts.skipped}</Tag>
                  )}
                </div>

                <div className="dir-diff-export-group">
                  <Button
                    size="small"
                    icon={<DownloadSimpleIcon size={14} />}
                    disabled={state.busy || diffOnlyExportCount === 0}
                    onClick={() => void exportCompare('diff')}
                  >
                    导出 .diff 补丁 ({diffOnlyExportCount})
                  </Button>
                  <Button
                    size="small"
                    icon={<DownloadSimpleIcon size={14} />}
                    disabled={state.busy || filteredCompareEntries.length === 0}
                    onClick={() => void exportCompare('markdown')}
                  >
                    导出清单 Markdown ({filteredCompareEntries.length})
                  </Button>
                  <Button
                    size="small"
                    icon={<DownloadSimpleIcon size={14} />}
                    disabled={state.busy || filteredCompareEntries.length === 0}
                    onClick={() => void exportCompare('csv')}
                  >
                    导出清单 CSV ({filteredCompareEntries.length})
                  </Button>
                </div>
              </div>

              <div className={`dir-diff-split${state.selectedDiffPath ? ' has-selection' : ''}`}>
                <section className="dir-diff-tree-pane" aria-label="差异文件树">
                  <div className="dir-diff-pane-toolbar">
                    <Input
                      aria-label="筛选差异路径"
                      prefix={<MagnifyingGlassIcon size={14} />}
                      value={compareSearch}
                      allowClear
                      placeholder="按相对路径筛选…"
                      onChange={(event) => setCompareSearch(event.target.value)}
                    />
                    <div className="dir-diff-pane-toolbar-row">
                      <Select
                        size="small"
                        aria-label="状态筛选"
                        value={statusFilter}
                        style={{ minWidth: 98 }}
                        onChange={(value) => setStatusFilter(value as 'all' | DirCompareStatus)}
                      >
                        {[
                          { value: 'all', label: '全部状态' },
                          { value: 'modified', label: '修改' },
                          { value: 'added', label: '新增' },
                          { value: 'removed', label: '删除' },
                          { value: 'same', label: '一致' },
                          { value: 'skipped', label: '跳过' },
                        ].map((opt) => (
                          <Select.Option key={opt.value} data-value={opt.value} value={opt.value}>
                            {opt.label}
                          </Select.Option>
                        ))}
                      </Select>
                      <Checkbox
                        checked={onlyDiff}
                        onChange={(event) => setOnlyDiff(event.target.checked)}
                      >
                        仅看差异
                      </Checkbox>
                      <Button
                        type="text"
                        size="small"
                        onClick={() =>
                          setExpandedCompareDirs(new Set(collectCompareFolderKeys(compareTree)))
                        }
                      >
                        展开全部
                      </Button>
                      <Button
                        type="text"
                        size="small"
                        onClick={() => setExpandedCompareDirs(new Set())}
                      >
                        折叠全部
                      </Button>
                    </div>
                  </div>
                  <div className="dir-diff-tree-scroll">
                    {compareTree.length ? (
                      renderCompareTreeNodes(compareTree)
                    ) : (
                      <Empty
                        image={Empty.PRESENTED_IMAGE_SIMPLE}
                        description={
                          onlyDiff && state.compare.counts.same > 0
                            ? '当前筛选下无差异文件，可取消“仅看差异”查看全部文件。'
                            : '没有匹配的文件。'
                        }
                      />
                    )}
                  </div>
                </section>

                <section className="dir-diff-detail-pane" aria-label="文件内容差异">
                  {!state.selectedDiffPath ? (
                    <div className="dir-diff-empty-detail">
                      从左侧文件树选择一个文件，查看逐行与词级内容差异。
                    </div>
                  ) : (
                    <>
                      <div className="dir-diff-detail-header">
                        <div className="dir-diff-detail-title">
                          <Button
                            size="small"
                            className="dir-diff-mobile-back"
                            icon={<ArrowLeftIcon size={14} />}
                            onClick={() =>
                              setState((prev) =>
                                prev ? { ...prev, selectedDiffPath: '', fileDiff: null } : prev,
                              )
                            }
                          >
                            返回文件树
                          </Button>
                          {selectedCompareEntry && (
                            <span
                              className={`dir-diff-status-dot dir-diff-status-${selectedCompareEntry.status}`}
                            >
                              {compareStatusLabel(selectedCompareEntry.status)}
                            </span>
                          )}
                          <span className="dir-diff-detail-path">{state.selectedDiffPath}</span>
                          {state.fileDiff && !state.fileDiff.binary && !state.fileDiff.tooLarge && (
                            <>
                              <Tag color="green">+{state.fileDiff.added}</Tag>
                              <Tag color="red">-{state.fileDiff.removed}</Tag>
                              {(state.fileDiff.leftEncoding || state.fileDiff.rightEncoding) && (
                                <Tag>
                                  {state.fileDiff.leftEncoding === state.fileDiff.rightEncoding
                                    ? state.fileDiff.leftEncoding
                                    : [state.fileDiff.leftEncoding, state.fileDiff.rightEncoding]
                                        .filter(Boolean)
                                        .join(' → ')}
                                </Tag>
                              )}
                            </>
                          )}
                        </div>
                        <div className="dir-diff-export-group">
                          <Button
                            size="small"
                            icon={<CopyIcon size={14} />}
                            onClick={() => void copyText(state.selectedDiffPath, '相对路径')}
                          >
                            复制路径
                          </Button>
                          {state.fileDiff?.unifiedPatch && (
                            <Button
                              size="small"
                              icon={<CopyIcon size={14} />}
                              onClick={() =>
                                void copyText(state.fileDiff!.unifiedPatch, '文件 Diff')
                              }
                            >
                              复制 Diff
                            </Button>
                          )}
                          {state.fileDiff && !state.fileDiff.binary && !state.fileDiff.tooLarge && (
                            <>
                              <Segmented
                                size="small"
                                aria-label="差异视图"
                                value={settings.viewMode}
                                onChange={(value) =>
                                  persistSettings({ viewMode: value as DiffViewMode })
                                }
                                options={[
                                  { label: '统一视图', value: 'unified' },
                                  { label: '左右分栏', value: 'split' },
                                ]}
                              />
                              <Checkbox
                                checked={showAllLines}
                                onChange={(event) => setShowAllLines(event.target.checked)}
                              >
                                显示全部行
                              </Checkbox>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="dir-diff-detail-body">
                        {selectedCompareEntry?.status === 'skipped' ? (
                          <Alert
                            type="warning"
                            showIcon
                            title={`此条目已跳过：${selectedCompareEntry.skipReason || '不可读取或为符号链接'}`}
                          />
                        ) : state.fileDiffLoading ? (
                          <div className="dir-diff-empty-detail" role="status">
                            正在计算文件内容差异…
                          </div>
                        ) : state.fileDiffError ? (
                          <Alert type="error" showIcon title={state.fileDiffError} />
                        ) : state.fileDiff?.binary ? (
                          <>
                            <Alert
                              type="info"
                              showIcon
                              title="二进制文件不支持文本逐行对比，已展示两侧文件大小与 SHA-256 摘要。"
                            />
                            <dl className="dir-diff-meta-dl">
                              <dt>左侧大小</dt>
                              <dd>{formatBytes(state.fileDiff.leftSize)}</dd>
                              <dt>左侧 SHA-256</dt>
                              <dd>{state.fileDiff.leftHash || '—'}</dd>
                              <dt>右侧大小</dt>
                              <dd>{formatBytes(state.fileDiff.rightSize)}</dd>
                              <dt>右侧 SHA-256</dt>
                              <dd>{state.fileDiff.rightHash || '—'}</dd>
                            </dl>
                          </>
                        ) : state.fileDiff?.tooLarge ? (
                          <>
                            <Alert
                              type="warning"
                              showIcon
                              title={state.fileDiff.tooLargeReason || '文件体积或行数较大，已暂停自动展开。'}
                              action={
                                <Button
                                  size="small"
                                  onClick={() => openFileDiff(state.selectedDiffPath, true)}
                                >
                                  仍尝试加载对比
                                </Button>
                              }
                            />
                            <dl className="dir-diff-meta-dl">
                              <dt>左侧大小</dt>
                              <dd>{formatBytes(state.fileDiff.leftSize)}</dd>
                              <dt>左侧 SHA-256</dt>
                              <dd>{state.fileDiff.leftHash || '—'}</dd>
                              <dt>右侧大小</dt>
                              <dd>{formatBytes(state.fileDiff.rightSize)}</dd>
                              <dt>右侧 SHA-256</dt>
                              <dd>{state.fileDiff.rightHash || '—'}</dd>
                            </dl>
                          </>
                        ) : state.fileDiff ? (
                          <>
                            {state.fileDiff.truncated && (
                              <Alert
                                type="info"
                                showIcon
                                title="两文件差异极大，已自动切换为块级差异展示以保证响应流畅。"
                              />
                            )}
                            <DiffViewer
                              rows={state.fileDiff.rows}
                              viewMode={settings.viewMode}
                              showAll={showAllLines}
                              emptyMessage={
                                selectedCompareEntry?.normalizedEqual
                                  ? '按当前忽略换行符／空白规则判定为一致（无有效差异）。'
                                  : '两侧文件内容一致，无差异。'
                              }
                              maxHeight={540}
                            />
                          </>
                        ) : null}
                      </div>
                    </>
                  )}
                </section>
              </div>
            </>
          )}
        </>
      ) : (
        <>
          <Card className="dir-diff-card" size="small">
            <div className="dir-diff-git-controls">
              <div className="dir-diff-path-field">
                <label className="dir-diff-path-label" htmlFor="dir-diff-git-dir">
                  Git 目录（支持仓库根目录或子目录）
                </label>
                <div className="dir-diff-path-row">
                  <Input
                    id="dir-diff-git-dir"
                    aria-label="Git 目录"
                    value={settings.gitDir}
                    placeholder="选择或输入 Git 仓库或其子目录路径"
                    onChange={(event) => persistSettings({ gitDir: event.target.value })}
                    disabled={state?.busy}
                  />
                  <Button onClick={() => void pickDirectory('gitDir')} disabled={state?.busy}>
                    选择目录
                  </Button>
                  <Button
                    icon={<GitBranchIcon size={14} />}
                    onClick={() => void loadBranches()}
                    disabled={state?.busy || !settings.gitDir.trim()}
                  >
                    读取分支
                  </Button>
                </div>
              </div>

              <div className="dir-diff-path-field">
                <label className="dir-diff-path-label" htmlFor="dir-diff-branch-select">
                  分支或引用
                </label>
                <Select
                  id="dir-diff-branch-select"
                  aria-label="分支或引用"
                  value={
                    state?.branchesLoadedFor === settings.gitDir.trim()
                      ? selectedBranch || undefined
                      : undefined
                  }
                  placeholder="默认当前检出 HEAD"
                  disabled={
                    state?.busy ||
                    !state?.branches.length ||
                    state.branchesLoadedFor !== settings.gitDir.trim()
                  }
                  onChange={(value) => {
                    setSelectedBranch(value);
                    runGitScan(value);
                  }}
                >
                  {(state?.branches ?? []).map((item) => (
                    <Select.Option key={item.ref} data-value={item.ref} value={item.ref}>
                      {item.label}
                    </Select.Option>
                  ))}
                </Select>
              </div>

              <Button
                type="primary"
                onClick={() => runGitScan()}
                disabled={state?.busy || !settings.gitDir.trim()}
              >
                扫描提交日期
              </Button>
            </div>
          </Card>

          {state?.gitTree && (
            <>
              {state.gitTree.isShallow && (
                <Alert
                  type="warning"
                  showIcon
                  title="当前仓库为浅克隆，早期文件的最后提交日期可能受限于浅克隆深度。"
                />
              )}
              {!state.gitTree.isWorkingTreeBranch && (
                <Alert
                  type="info"
                  showIcon
                  title="当前查看的是分支快照，不包含工作区未提交修改或未跟踪文件。"
                />
              )}

              <div className="dir-diff-summary-bar">
                <div className="dir-diff-stats" aria-label="Git 文件提交树统计">
                  <Tag>
                    范围：{state.gitTree.scope === '.' ? '仓库根目录' : state.gitTree.scope}
                  </Tag>
                  <Tag color="blue">已跟踪 {state.gitTree.counts.tracked}</Tag>
                  {state.gitTree.counts.modified > 0 && (
                    <Tag color="orange">未提交修改 {state.gitTree.counts.modified}</Tag>
                  )}
                  {state.gitTree.counts.deleted > 0 && (
                    <Tag color="red">工作区已删除 {state.gitTree.counts.deleted}</Tag>
                  )}
                  {state.gitTree.counts.untracked > 0 && (
                    <Tag>未跟踪 {state.gitTree.counts.untracked}</Tag>
                  )}
                </div>

                <div className="dir-diff-export-group">
                  <Button
                    size="small"
                    icon={<DownloadSimpleIcon size={14} />}
                    disabled={state.busy || filteredGitEntries.length === 0}
                    onClick={() => void exportGitTree('csv')}
                  >
                    导出 CSV ({filteredGitEntries.length})
                  </Button>
                  <Button
                    size="small"
                    icon={<DownloadSimpleIcon size={14} />}
                    disabled={state.busy || filteredGitEntries.length === 0}
                    onClick={() => void exportGitTree('markdown')}
                  >
                    导出 Markdown ({filteredGitEntries.length})
                  </Button>
                </div>
              </div>

              <section className="dir-diff-tree-pane" aria-label="Git 文件最后提交日期树">
                <div className="dir-diff-git-filters">
                  <Input
                    aria-label="搜索 Git 文件"
                    prefix={<MagnifyingGlassIcon size={14} />}
                    style={{ maxWidth: 280, flex: '1 1 200px' }}
                    value={gitSearch}
                    allowClear
                    placeholder="按路径、作者、哈希或说明搜索…"
                    onChange={(event) => setGitSearch(event.target.value)}
                  />
                  <Input
                    aria-label="开始日期"
                    type="date"
                    style={{ width: 150 }}
                    value={gitStartDate}
                    onChange={(event) => setGitStartDate(event.target.value)}
                  />
                  <span className="utility-note">至</span>
                  <Input
                    aria-label="结束日期"
                    type="date"
                    style={{ width: 150 }}
                    value={gitEndDate}
                    onChange={(event) => setGitEndDate(event.target.value)}
                  />
                  <Select
                    aria-label="排序方式"
                    value={settings.gitSortBy}
                    style={{ width: 185 }}
                    onChange={(value) => persistSettings({ gitSortBy: value as GitTreeSortBy })}
                  >
                    {[
                      { value: 'name-asc', label: '名称（A → Z）' },
                      { value: 'name-desc', label: '名称（Z → A）' },
                      { value: 'date-desc', label: '最后提交日期（新 → 旧）' },
                      { value: 'date-asc', label: '最后提交日期（旧 → 新）' },
                    ].map((opt) => (
                      <Select.Option key={opt.value} data-value={opt.value} value={opt.value}>
                        {opt.label}
                      </Select.Option>
                    ))}
                  </Select>
                  {state.gitTree.isWorkingTreeBranch && (
                    <Checkbox
                      checked={hideUntracked}
                      onChange={(event) => setHideUntracked(event.target.checked)}
                    >
                      隐藏未跟踪文件
                    </Checkbox>
                  )}
                  <Button
                    type="text"
                    size="small"
                    onClick={() =>
                      setExpandedGitDirs(new Set(collectGitFolderKeys(gitFolderTree)))
                    }
                  >
                    展开全部
                  </Button>
                  <Button
                    type="text"
                    size="small"
                    onClick={() => setExpandedGitDirs(new Set())}
                  >
                    折叠全部
                  </Button>
                </div>

                <div className="dir-diff-git-table-wrap" role="tree" aria-label="Git 提交日期文件树">
                  <div className="dir-diff-git-row is-header">
                    <span>文件 / 目录</span>
                    <span>最后提交日期</span>
                    <span>最近提交</span>
                    <span style={{ textAlign: 'right' }}>操作</span>
                  </div>
                  {gitFolderTree.length ? (
                    renderGitRows(gitFolderTree)
                  ) : (
                    <Empty
                      image={Empty.PRESENTED_IMAGE_SIMPLE}
                      description="当前筛选条件下没有匹配的文件。"
                    />
                  )}
                </div>
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}
