import { ImportQueue, inTab } from './ImportQueue';
import { ImportCandidateFields } from './ImportCandidateFields';
import { ImportAssistant, useImportPanel } from './ImportAssistant';
import { openDialogSelector } from '../../shared/modal-state';
import { Alert, Button, Checkbox, Collapse, Empty, Select, Spin } from 'antd';
import { useEffect, useRef, useState, useMemo } from 'react';
import { Dialog } from '../../shared/Dialog';
import { completeCandidateUrls } from '../../ledger-import-url';
import { ImportPreparation } from './ImportPreparation';
import { NewEnvironment, MatchPanel, MappingDialog, ImportSummary } from './ImportReviewPanels';
import {
  importChanges,
  importMatchScope,
  importTargets,
  isSkippedCandidate,
  matchScore,
  reviewMatches,
  type ReviewMatch,
} from '../../ledger-import-matches';
import { environmentsOverlap } from '../../ledger-workspace-types';

import { useVault } from '../vault/VaultProvider';
import type { FlushHandler, Snapshot } from '../../types';
import {
  ledgerImportKinds,
  importAccounts,
  type NewImportEnvironment,
  type ImportCandidate,
  type ImportSource,
  type LedgerImportKind,
  type LocalLedgerImportSnapshot,
} from '../../ledger-import-types';
import { lowRiskIds, importCandidateProblems } from '../../ledger-import-review';
import './ledger-file-import.css';

const api = () => window.desktop.localLedgerImport;
const matchKey = (match: ReviewMatch) => `${match.origin}:${match.id}`;
const matchEvidence = (match: ReviewMatch) =>
  JSON.stringify([match.name, match.sharedAddress, match.reasons]);
export function LedgerFileImport({
  snapshot: base,
  systemId,
  registerFlush,
  onClose,
  onSaved,
}: {
  snapshot: Snapshot;
  systemId: string;
  registerFlush: (save: FlushHandler) => () => void;
  onClose: () => void;
  onSaved: (snapshot: Snapshot) => void;
}) {
  const vault = useVault();
  const panel = useImportPanel();
  const draftRevision = useRef(0);
  const [newEnvironments, setNewEnvironments] = useState<NewImportEnvironment[]>([]);
  const [links, setLinks] = useState<string[]>([]);
  const [operationDoc, setOperationDoc] = useState<string | null>(null);
  const snapshot = useMemo(
    () => ({
      ...base,
      environments: [
        ...base.environments,
        ...newEnvironments.map((e) => ({
          id: e.tempId,
          systemId,
          name: e.name,
          notes: '',
          createdAt: 0,
        })),
      ],
    }),
    [base, newEnvironments, systemId],
  );
  function createEnvironment(name: string) {
    const tempId = 'new:' + crypto.randomUUID();
    setNewEnvironments((rows) => [...rows, { name, tempId }]);
    return tempId;
  }
  const [state, setState] = useState<LocalLedgerImportSnapshot | null>(null);
  const [kind, setKind] = useState<LedgerImportKind | 'all'>('all');
  const [summary, setSummary] = useState(false),
    [showMap, setShowMap] = useState(false),
    [mobileDetail, setMobileDetail] = useState(false);
  const manual = useRef(new Set<string>()),
    decided = useRef(new Map<string, Map<string, string>>()),
    queue = useRef<HTMLDivElement>(null),
    detail = useRef<HTMLDivElement>(null),
    pageTitle = useRef<HTMLHeadingElement>(null);
  const newScopes = useRef(new Map<string, string[] | null>());
  const [preview, setPreview] = useState(false);
  const [finishedSkips, setFinishedSkips] = useState(0);
  const allPosition = useRef({ id: '', top: 0 });
  const [filterDone, setFilterDone] = useState(false);
  const [candidates, setCandidates] = useState<ImportCandidate[]>([]);
  const [passwordEdits, setPasswordEdits] = useState<Record<string, string>>({});
  const [selectedId, setSelectedId] = useState('');
  const [tab, setTab] = useState('all');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [sources, setSources] = useState<ImportSource[]>([]);
  const [unmatchedSources, setUnmatchedSources] = useState<ImportSource[]>([]);
  const [sourcePage, setSourcePage] = useState(0);

  const draftId = useRef('');
  const inFlight = useRef<Promise<void> | null>(null);
  const lockRevision = useRef(0);
  const continueButton = useRef<HTMLButtonElement>(null);
  const job = state?.job;

  const review = job?.phase === 'review' && job.systemId === systemId;
  const setupDone = review || job?.phase === 'complete';
  const target = snapshot.systems.find((item) => item.id === systemId);
  const active = candidates.find((item) => item.id === selectedId);
  const activeSkipped = !!active && isSkippedCandidate(active);
  const environments = snapshot.environments.filter((item) => item.systemId === systemId);
  const targets = useMemo(() => importTargets(snapshot, systemId), [snapshot, systemId]);
  const choices = active
    ? targets
        .filter((t) => t.kind === active.kind)
        .sort(
          (a, b) =>
            matchScore(active, b, candidates, targets) - matchScore(active, a, candidates, targets),
        )
    : [];
  const currentTarget = choices.find((t) => t.id === active?.update?.targetId);
  const differences = active && currentTarget ? importChanges(active, currentTarget) : [];
  const envLabel = (ids: string[] | null) =>
    ids === null
      ? '环境待确认'
      : ids.length
        ? ids.map((id) => environments.find((e) => e.id === id)?.name ?? '失效环境').join('、')
        : '系统通用';
  const matches = useMemo(
    () => new Map(candidates.map((r) => [r.id, reviewMatches(r, candidates, targets, snapshot)])),
    [candidates, targets, snapshot],
  );
  const activeMatches = (active && matches.get(active.id)) ?? [];
  const suggestedTarget = choices.find(
    (t) =>
      t.id === active?.advice?.targetId &&
      activeMatches.some((m) => m.origin === 'ledger' && m.id === t.id),
  );

  const disposition = (r: ImportCandidate, found = matches.get(r.id) ?? []) =>
    found.every(
      (m) => !m.strong || decided.current.get(r.id)?.get(matchKey(m)) === matchEvidence(m),
    );
  function acknowledgeMatches(id: string) {
    decided.current.set(
      id,
      new Map(activeMatches.filter((m) => m.strong).map((m) => [matchKey(m), matchEvidence(m)])),
    );
  }

  const validateRows = (rows: ImportCandidate[]) =>
    importCandidateProblems(snapshot, systemId, job?.kind ?? kind, rows);
  const problems = validateRows(candidates);
  const selected = candidates.filter((r) => r.selected);
  const accounts = selected.flatMap(importAccounts);
  const passwordCount = accounts.filter((a) =>
    Object.hasOwn(passwordEdits, a.id) ? !!passwordEdits[a.id] : !!a.passwordRef,
  ).length;
  const linkedDocs = base.documents.filter(
    (d) =>
      !d.deletedAt &&
      !d.missingAt &&
      (!d.systemId || d.systemId === systemId) &&
      job?.origins?.some((o) => o.documentId === d.id),
  );
  const checkedRow = (r: ImportCandidate) =>
    r.reviewed && !problems[r.id]?.length && disposition(r);
  const safe = useMemo(
    () => lowRiskIds(snapshot, systemId, job?.kind ?? kind, candidates, passwordEdits),
    [snapshot, systemId, job?.kind, kind, candidates, passwordEdits],
  );
  const cleanRows = candidates.filter((r) => safe.has(r.id) && !checkedRow(r));
  const conflict = active && problems[active.id]?.find((message) => message.startsWith('同名'));
  const valid = review && candidates.length > 0 && candidates.every(checkedRow);
  const file = job?.phase === 'cancelled' ? null : job;
  const openRow = (id: string) => {
    setSelectedId(id);
    setFilterDone(false);
    setMobileDetail(true);
    setError('');
    detail.current?.scrollTo(0, 0);
  };
  const focusReviewHeading = () =>
    requestAnimationFrame(() => detail.current?.querySelector<HTMLElement>('h2, h3')?.focus());
  function filterRows(next: string) {
    if (next === tab) return;
    if (tab === 'all') allPosition.current = { id: selectedId, top: queue.current?.scrollTop ?? 0 };
    setTab(next);
    setFilterDone(false);
    const list = candidates.filter((r) => inTab(r, next, safe, matches));
    setSelectedId(
      next === 'all' && allPosition.current.id
        ? allPosition.current.id
        : (list.find((r) => r.id === selectedId)?.id ?? list[0]?.id ?? ''),
    );
    detail.current?.scrollTo(0, 0);
    requestAnimationFrame(() =>
      queue.current?.scrollTo(0, next === 'all' ? allPosition.current.top : 0),
    );
  }
  function confirmRow() {
    if (!active || activeSkipped) return;
    if (conflict) {
      setError(conflict);
      return;
    }
    if (!active.selected || !disposition(active)) {
      setError('请先在比对对象下选择保留为新增、更新已有或跳过本条。');
      detail.current?.querySelector<HTMLElement>('.import-decisions button')?.focus();
      return;
    }
    const checked = { ...completeCandidateUrls(active), reviewed: true };
    const next = candidates.map((r) => (r.id === active.id ? checked : r));
    const nextProblems = validateRows(next);
    const issues = nextProblems[active.id];
    if (issues?.length) {
      setError(issues[0]);
      const fields = detail.current?.querySelector<HTMLDetailsElement>('.import-fields');
      if (fields) fields.open = true;
      const addressNumber = /^地址 (\d+)：/.exec(issues[0])?.[1];
      const label = addressNumber
        ? `地址 ${addressNumber} URL`
        : issues[0].includes('名称')
          ? '候选名称'
          : issues[0].includes('环境')
            ? '候选适用环境'
            : issues[0].includes('目标')
              ? '更新目标'
              : '';
      const field = label
        ? detail.current?.querySelector<HTMLElement>('[aria-label="' + label + '"]')
        : detail.current?.querySelector<HTMLElement>('.local-import-problems');
      field?.focus();
      field?.scrollIntoView({ block: 'nearest' });
      return;
    }
    advanceReview(next, active.id, nextProblems);
  }
  function advanceReview(
    next: ImportCandidate[],
    id: string,
    nextProblems: Record<string, string[]>,
    nextMatches = matches,
  ) {
    setCandidates(next);
    setError('');
    const pending = next.filter(
      (r) => !r.reviewed || nextProblems[r.id]?.length || !disposition(r, nextMatches.get(r.id)),
    );
    if (!pending.length) {
      openSummary();
      return;
    }
    const left = pending.filter(
      (r) => tab !== 'duplicates' || nextMatches.get(r.id)?.some((m) => m.strong),
    );
    if (!left.length) {
      setFilterDone(true);
    } else {
      const i = next.findIndex((r) => r.id === id);
      openRow((left.find((r) => next.indexOf(r) > i) ?? left[0]).id);
    }
    focusReviewHeading();
  }
  function openSummary() {
    setSummary(true);
    requestAnimationFrame(() => pageTitle.current?.focus());
  }
  async function refresh() {
    const next = await api().state();
    setState(next);
    if (
      next.job?.phase === 'review' &&
      draftId.current === next.job.id &&
      draftRevision.current !== (next.job.revision ?? 0)
    ) {
      const fresh = next.job;
      draftRevision.current = fresh.revision ?? 0;
      setCandidates(fresh.candidates);
      setNewEnvironments(fresh.environments ?? []);
      setSelectedId((id) =>
        fresh.candidates.some((c) => c.id === id) ? id : (fresh.candidates[0]?.id ?? ''),
      );
      setTab('all');
      setFilterDone(false);
      setSummary(false);
      setError('');
      setSourcePage(0);
      setUnmatchedSources([]);
      manual.current.clear();
      newScopes.current.clear();
      decided.current.clear();
    } else if (next.job?.phase === 'review' && draftId.current !== next.job.id) {
      draftRevision.current = next.job.revision ?? 0;
      draftId.current = next.job.id;
      setCandidates(next.job.candidates);
      setLinks([]);
      setOperationDoc(null);
      setNewEnvironments(next.job.environments ?? []);
      setSelectedId(next.job.candidates[0]?.id ?? '');
      setPasswordEdits({});
      manual.current.clear();
      newScopes.current.clear();
      setFinishedSkips(0);
      decided.current.clear();
      setSummary(false);
      setFilterDone(false);
      setMobileDetail(false);
      setTab('all');
      setUnmatchedSources([]);
      setSourcePage(0);
    } else if (!next.job || ['complete', 'cancelled'].includes(next.job.phase)) {
      draftId.current = '';
      setSummary(false);
      setFilterDone(false);
      setCandidates([]);
      setPasswordEdits({});
      setSelectedId('');
      setUnmatchedSources([]);
      setSourcePage(0);
    }
  }
  useEffect(() => {
    let live = true;
    const update = () => {
      if (live) void refresh().catch((cause) => live && setError(String(cause)));
    };
    update();
    const unsubscribe = api().onChanged(update);
    const unlocked = window.desktop.onVaultStatus((status) => {
      if (!status.unlocked) {
        lockRevision.current++;
        setPasswordEdits({});
      }
    });
    return () => {
      live = false;
      unsubscribe();
      unlocked();
    };
  }, []);
  useEffect(
    () =>
      registerFlush(async (reason) => {
        if (inFlight.current) await inFlight.current;
        // A scheduled backup only includes committed data. It never leaves this
        // screen, so keep the in-memory review open without a discard prompt.
        if (reason === 'automatic-backup') return;
        // The IPC commit may already be complete while React still shows the review.
        const active = (await api().state()).job;
        if (active && !['parsing', 'analyzing', 'complete', 'cancelled'].includes(active.phase)) {
          if (reason !== 'guidance') setLeaving(true);
          throw new Error('文件导入尚未提交，请返回校对，或明确放弃本次内容。');
        }
      }),
    [registerFlush],
  );
  useEffect(() => {
    let live = true;
    setSources([]);
    if (job?.id && active)
      void api()
        .sources(job.id, active.sourceIds.slice(0, 50))
        .then((value) => live && setSources(value))
        .catch(() => {});
    return () => {
      live = false;
    };
  }, [job?.id, job?.revision, active?.id]);

  async function perform(operation: () => Promise<unknown>) {
    if (working) return;
    setWorking(true);
    setError('');
    try {
      await operation();
      await refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  }
  function reconcileAdvice(rows: ImportCandidate[]) {
    return rows.map((r) => {
      if (isSkippedCandidate(r) || decided.current.has(r.id) || !r.advice) return r;
      if (r.update && r.update.targetId === r.advice.targetId) {
        const t = targets.find((t) => t.id === r.update!.targetId);
        if (!environmentsOverlap(r.environmentIds, t?.environmentIds ?? null))
          return { ...r, update: undefined, reviewed: false };
      }
      if (r.selected || r.advice.action !== 'skip') return r;
      const stillMatches = reviewMatches(r, rows, targets, snapshot).some(
        (m) =>
          m.strong &&
          (m.origin === 'file' ? m.id === r.advice?.modelPeerId : m.id === r.advice?.targetId),
      );
      return stillMatches ? r : { ...r, selected: true, reviewed: false };
    });
  }
  function editRows(edit: (rows: ImportCandidate[]) => ImportCandidate[]) {
    setCandidates((rows) => reconcileAdvice(edit(rows)));
  }
  function change(patch: Partial<ImportCandidate>, id = active?.id) {
    if (patch.addresses && error.startsWith('地址 ')) setError('');
    editRows((items) =>
      items.map((item) =>
        item.id === id && !isSkippedCandidate(item) ? { ...item, ...patch, reviewed: false } : item,
      ),
    );
  }
  function selectUpdate(targetId: string) {
    if (!active || activeSkipped) return;
    const t = choices.find((x) => x.id === targetId);
    acknowledgeMatches(active.id);
    if (active.update?.targetId === targetId) {
      change({ selected: true });
      return;
    }
    if (!active.update) newScopes.current.set(active.id, active.environmentIds);
    const scope = t?.environmentIds ?? [];
    change({
      selected: true,
      update: {
        targetId,
        fields:
          suggestedTarget?.id === targetId
            ? (active.advice?.fields ?? []).filter(
                (k) => t && importChanges(active, t).some((d) => d.key === k),
              )
            : [],
      },
      environmentIds: t ? [...scope] : active.environmentIds,
      confirmDuplicate: false,
    });
  }
  function requestClose() {
    if (working) return;
    setError('');
    if (job && !['complete', 'cancelled'].includes(job.phase)) setLeaving(true);
    else if (job)
      void perform(async () => {
        await api().discard(job.id);
        onClose();
      });
    else onClose();
  }
  function chooseAction(v: string) {
    if (!active || activeSkipped) return;
    setError('');
    if (v === 'skip') {
      decided.current.delete(active.id);
      for (const decisions of decided.current.values()) decisions.delete(`file:${active.id}`);
      const next = reconcileAdvice(
        candidates.map((r) => (r.id === active.id ? { ...r, selected: false, reviewed: true } : r)),
      );
      const nextMatches = new Map(
        next.map((r) => [r.id, reviewMatches(r, next, targets, snapshot)]),
      );
      advanceReview(next, active.id, validateRows(next), nextMatches);
      return;
    }
    if (v === 'update') {
      const match = activeMatches.find(
        (m) => m.origin === 'ledger' && m.strong && m.kind === active.kind,
      );
      selectUpdate(active.update?.targetId ?? suggestedTarget?.id ?? match?.id ?? '');
      return;
    }
    acknowledgeMatches(active.id);
    change({
      selected: true,
      update: undefined,
      confirmDuplicate: true,
      environmentIds: active.update
        ? (newScopes.current.get(active.id) ?? active.advice?.environmentIds ?? [])
        : active.environmentIds,
    });
  }
  function restoreRow(id: string) {
    editRows((rows) =>
      rows.map((r) =>
        r.id === id && isSkippedCandidate(r)
          ? { ...r, selected: true, reviewed: false, confirmDuplicate: false }
          : r,
      ),
    );
    openRow(id);
    focusReviewHeading();
  }
  function submit() {
    if (!valid || inFlight.current || !job) return;
    setWorking(true);
    setError('');
    setLeaving(false);
    const revision = lockRevision.current;
    inFlight.current = (async () => {
      try {
        if (!selected.length) {
          await api().discard(job.id);
          setFinishedSkips(candidates.length);
          setSummary(false);
          return;
        }
        if (passwordCount && !(await vault.ensureUnlocked())) return;
        if (revision !== lockRevision.current)
          throw new Error('凭据保护状态已变化，请重新确认密码后再提交。');
        const result = await api().commit({
          id: job.id,
          newEnvironments,
          linkDocumentIds: links,
          operationDocumentId: operationDoc,
          candidates: selected.map(({ advice: _, ...row }) => row),
          passwordEdits: Object.fromEntries(
            accounts
              .filter((a) => Object.hasOwn(passwordEdits, a.id))
              .map((a) => [a.id, passwordEdits[a.id]]),
          ),
        });
        setPasswordEdits({});
        setCandidates([]);
        onSaved(result.snapshot);
        await refresh();
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setWorking(false);
        inFlight.current = null;
      }
    })();
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        !e.isComposing &&
        !panel.open &&
        !document.querySelector(openDialogSelector) &&
        !preview &&
        !showMap &&
        !leaving &&
        !document.querySelector('.ant-select-open,.ant-modal-root .ant-modal')
      )
        requestClose();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [job, working, preview, showMap, leaving, panel.open]);
  if (finishedSkips)
    return (
      <main className="main import-page">
        <h1>导入结果</h1>
        <Alert type="success" title={`已跳过全部 ${finishedSkips} 条候选，本次未写入台账。`} />
        <Button onClick={onClose}>返回技术台账</Button>
      </main>
    );
  const addressIssue = review && /^地址 (\d+)：(.+)$/.exec(error);
  const sourceWarnings = job?.warnings.length ? (
    <Collapse
      size="small"
      items={[
        {
          key: 'warnings',
          label: `需要留意的来源内容（${job.warnings.length}）`,
          children: (
            <ul>
              {job.warnings.map((warning, index) => (
                <li key={index}>{warning}</li>
              ))}
            </ul>
          ),
        },
      ]}
    />
  ) : null;
  return (
    <main
      className={'main import-page' + (!setupDone ? ' import-preparation' : '')}
      inert={job?.refining || undefined}
      aria-label="智能导入 · 校对后保存"
    >
      {review && (
        <ImportAssistant
          key={job.id}
          job={job}
          candidates={candidates}
          newEnvironments={newEnvironments}
          activeId={active?.id}
          disabled={working || leaving || preview || showMap}
        />
      )}
      <header className="import-page-title">
        <div>
          <small>技术台账 / {target?.name}</small>
          <h1 ref={pageTitle} tabIndex={-1}>
            {job?.phase === 'complete'
              ? '导入结果'
              : summary
                ? '确认保存'
                : review
                  ? '校对候选'
                  : '智能导入'}
          </h1>
          {setupDone && (
            <p>
              {job?.filename} {review && ' · ' + candidates.length + ' 条候选'}{' '}
              {job?.analysisLabel && ' · ' + job.analysisLabel}
            </p>
          )}
        </div>
        {review && (!panel.open || !panel.dedicated) && (
          <Button onClick={panel.show}>导入纠偏</Button>
        )}
        <Button disabled={working} onClick={requestClose}>
          返回技术台账
        </Button>
      </header>
      <nav className="import-steps" aria-label="导入步骤">
        {['选择资料与模型', '校对候选', '确认保存'].map((title, i) => (
          <span
            key={title}
            aria-current={
              i === (summary || job?.phase === 'complete' ? 2 : review ? 1 : 0) ? 'step' : undefined
            }
          >
            <b aria-hidden="true">{i + 1}</b>
            {title}
          </span>
        ))}
      </nav>
      {error && !leaving && !addressIssue && (
        <Alert role="alert" type="error" title={error} closable onClose={() => setError('')} />
      )}
      {preview && (
        <Dialog
          title="预览无冲突新增"
          description="请核对以下对象和适用环境。含密码、更新、缺失字段或疑似重复的候选需逐条核对。"
          onClose={() => setPreview(false)}
        >
          <ul>
            {cleanRows.map((r) => (
              <li key={r.id}>
                {ledgerImportKinds[r.kind]} · {r.name} · {envLabel(r.environmentIds)} ·{' '}
                {r.advice?.location}
              </li>
            ))}
          </ul>
          <div className="modal-actions">
            <Button onClick={() => setPreview(false)}>返回校对</Button>
            <Button
              type="primary"
              disabled={!cleanRows.length}
              onClick={() => {
                const next = candidates.map((r) => (safe.has(r.id) ? { ...r, reviewed: true } : r));
                setPreview(false);
                setTab('all');
                advanceReview(next, selectedId, validateRows(next));
              }}
            >
              确认全部无冲突项
            </Button>
          </div>
        </Dialog>
      )}
      {showMap && (
        <MappingDialog
          create={createEnvironment}
          rows={candidates}
          environments={environments}
          manual={manual.current}
          close={() => setShowMap(false)}
          apply={(changes) => {
            editRows((rows) =>
              rows.map((r) =>
                changes.has(r.id) ? { ...r, environmentIds: changes.get(r.id)! } : r,
              ),
            );
            setShowMap(false);
          }}
        />
      )}
      {leaving && (
        <Dialog
          title="放弃本次导入？"
          description="放弃会清除本次文件预览、校对内容和密码修改。"
          onClose={() => setLeaving(false)}
          onShown={() => continueButton.current?.focus()}
          closeDisabled={working}
          error={error || undefined}
        >
          <div className="modal-actions">
            <Button
              danger
              disabled={working}
              onClick={() =>
                void perform(async () => {
                  if (job) await api().discard(job.id);
                  setPasswordEdits({});
                  onClose();
                })
              }
            >
              放弃并关闭
            </Button>
            <Button
              type="primary"
              ref={continueButton}
              disabled={working}
              onClick={() => setLeaving(false)}
            >
              继续校对
            </Button>
          </div>
        </Dialog>
      )}
      {job && job.systemId !== systemId ? (
        <Alert
          type="warning"
          title="另一系统的文件导入尚未结束"
          description="请返回对应系统继续，或明确放弃后重新选择文件。"
          action={
            <Button danger onClick={() => setLeaving(true)}>
              放弃上次导入
            </Button>
          }
        />
      ) : (
        <>
          {!setupDone && state && (
            <ImportPreparation
              snapshot={snapshot}
              job={file}
              systemId={systemId}
              kind={kind}
              setKind={setKind}
              working={working}
              perform={perform}
            />
          )}
          {!setupDone && sourceWarnings}
          {setupDone && job?.error && <Alert type="error" showIcon title={job.error} />}
          {setupDone && sourceWarnings}
          {!!job?.lockedRefs?.length && (
            <Alert
              type="warning"
              title={'锁定时已清除 ' + job.lockedRefs.length + ' 个来源密码'}
              description="校对进度已保留。可手工补录、移除密码引用，或解锁后恢复未变化文件中的密码。"
              action={
                <Button
                  disabled={working}
                  onClick={() =>
                    void perform(async () => {
                      if (await vault.ensureUnlocked()) await api().recover(job.id);
                    })
                  }
                >
                  重新读取原文件恢复密码引用
                </Button>
              }
            />
          )}
          {job?.phase === 'complete' && (
            <>
              <Alert
                type="success"
                showIcon
                title={
                  job.updated
                    ? `已新增 ${job.created} 条、更新 ${job.updated} 条，所选内容全部保存。`
                    : `已新增 ${job.created} 条台账，所选内容全部保存。`
                }
                description="本次原文与分析草稿已清除。"
              />
              <Button type="primary" onClick={requestClose}>
                完成
              </Button>
            </>
          )}
          {review && !candidates.length && (
            <Empty description="没有识别到候选。可在右侧告诉 Agent 从原文补录哪些对象，或更换资料重试。" />
          )}
          {summary && review && (
            <ImportSummary
              passwordCount={passwordCount}
              environments={newEnvironments}
              docs={linkedDocs}
              links={links}
              setLinks={setLinks}
              operationDoc={operationDoc}
              setOperationDoc={setOperationDoc}
              rows={candidates}
              targets={targets}
              envLabel={envLabel}
              working={working}
              submit={submit}
              edit={(row) => {
                setSummary(false);
                setTab('all');
                if (isSkippedCandidate(row)) restoreRow(row.id);
                else openRow(row.id);
              }}
            />
          )}
          {review && !summary && candidates.length > 0 && (
            <>
              {job.unmatchedSourceIds.length > 0 && (
                <Collapse
                  size="small"
                  items={[
                    {
                      key: 'unmatched',
                      label: `未被候选引用的来源（${job.unmatchedSourceIds.length} 处）`,
                      children: (
                        <>
                          <p>
                            其中可能包含表头、背景说明或模型遗漏的资料。请结合原文件核对，不能将识别数量当作完整性证明。
                          </p>
                          <Button
                            onClick={() =>
                              void perform(async () => {
                                const ids = job.unmatchedSourceIds.slice(
                                  sourcePage * 50,
                                  (sourcePage + 1) * 50,
                                );
                                setUnmatchedSources(await api().sources(job.id, ids));
                                setSourcePage((value) =>
                                  (value + 1) * 50 >= job.unmatchedSourceIds.length ? 0 : value + 1,
                                );
                              })
                            }
                          >
                            查看下一组未引用来源
                          </Button>
                          <ul className="local-import-sources">
                            {unmatchedSources.map((source) => (
                              <li key={source.id}>
                                <strong>{source.location}</strong>
                                <pre>{source.text}</pre>
                              </li>
                            ))}
                          </ul>
                        </>
                      ),
                    },
                  ]}
                />
              )}
              <div
                className={'local-import-review ' + (mobileDetail ? 'detail-mode' : 'list-mode')}
              >
                <ImportQueue
                  {...{
                    candidates,
                    targets,
                    matches,
                    envLabel,
                    tab,
                    filterRows,
                    checkedRow,
                    openRow,
                    queue,
                    safe,
                    cleanRows,
                    filterDone,
                    selectedId,
                    setShowMap,
                    setPreview,
                  }}
                />
                <section className="local-import-detail" aria-label="候选详情">
                  <Button className="import-back-list" onClick={() => setMobileDetail(false)}>
                    返回候选清单
                  </Button>
                  <div className="import-scroll" ref={detail}>
                    {filterDone ? (
                      <div>
                        <h3 tabIndex={-1}>当前筛选已核对完</h3>
                        <Button
                          onClick={() => {
                            setTab('all');
                            openRow(candidates.find((r) => !checkedRow(r))?.id ?? candidates[0].id);
                          }}
                        >
                          返回全部待核对
                        </Button>
                      </div>
                    ) : active ? (
                      <fieldset disabled={working || activeSkipped}>
                        <small>
                          {ledgerImportKinds[active.kind]} · {active.advice?.location} ·{' '}
                          {active.advice?.section}
                        </small>
                        <h2 tabIndex={-1}>{active.name || '未命名候选'}</h2>
                        {activeSkipped ? (
                          <p role="status">本条已跳过。恢复校对后可继续编辑。</p>
                        ) : (
                          <MatchPanel
                            row={active}
                            matches={activeMatches}
                            scope={importMatchScope(active, candidates, targets)}
                            envLabel={envLabel}
                            onTarget={(id) => {
                              selectUpdate(id);
                              setError('');
                            }}
                          />
                        )}
                        <div className="local-import-section" hidden={activeSkipped}>
                          <h3>如何处理本条</h3>
                          {conflict && (
                            <Alert
                              type="warning"
                              title={conflict}
                              action={
                                <Button
                                  size="small"
                                  onClick={() => {
                                    const fields =
                                      detail.current?.querySelector<HTMLDetailsElement>(
                                        '.import-fields',
                                      );
                                    if (fields) {
                                      fields.open = true;
                                      fields
                                        .querySelector<HTMLElement>('[aria-label="候选名称"]')
                                        ?.focus();
                                    }
                                  }}
                                >
                                  修改名称
                                </Button>
                              }
                            />
                          )}
                          <div className="import-decisions">
                            {[
                              ['new', '保留为新增'],
                              ['update', '更新已有'],
                              ['skip', '跳过本条'],
                            ]
                              .filter(([v]) => !conflict || v !== 'new' || active.update)
                              .map(([v, label]) => (
                                <Button
                                  key={v}
                                  disabled={v === 'update' && !choices.length}
                                  type={
                                    active.selected &&
                                    disposition(active) &&
                                    v === (active.update ? 'update' : 'new')
                                      ? 'primary'
                                      : 'default'
                                  }
                                  onClick={() => chooseAction(v)}
                                >
                                  {label}
                                </Button>
                              ))}
                          </div>
                          {!active.selected && !activeSkipped && <p>模型建议跳过，等待你处置。</p>}
                          {activeMatches.some((m) =>
                            m.origin === 'ledger'
                              ? active.advice?.existingIds.includes(m.id)
                              : active.advice?.peerIds.includes(m.id),
                          ) && <p>{active.advice?.evidence}</p>}
                          <div className="local-import-form-grid">
                            {active.update && (
                              <label>
                                更新目标
                                <Select
                                  aria-label="更新目标"
                                  showSearch
                                  optionFilterProp="label"
                                  placeholder="选择同类型已有台账"
                                  value={active.update.targetId || undefined}
                                  options={choices.map((t) => ({
                                    value: t.id,
                                    label: `${t.name}（${envLabel(t.environmentIds)}）`,
                                  }))}
                                  onChange={(id) => selectUpdate(id)}
                                />
                              </label>
                            )}
                          </div>
                          {!active.update && active.advice?.targetId && suggestedTarget && (
                            <p>
                              可能对应“{suggestedTarget.name}”。
                              {importChanges(active, suggestedTarget)
                                .filter((d) => active.advice?.fields.includes(d.key))
                                .map((d) => d.label)
                                .join('、') || '暂无模型建议替换字段'}
                              <Button type="link" onClick={() => selectUpdate(suggestedTarget.id)}>
                                比较并选择字段
                              </Button>
                            </p>
                          )}
                          {currentTarget && active.update && (
                            <>
                              <p>
                                原环境：{envLabel(currentTarget.environmentIds)}
                                。仅更新勾选字段和确认的环境，原有账号及凭据保留。
                              </p>
                              {currentTarget.environmentIds.length > 0 &&
                                !!active.advice?.environmentIds.length &&
                                !['job', 'backup', 'node', 'account'].includes(active.kind) && (
                                  <Button
                                    onClick={() =>
                                      change({
                                        update: { ...active.update!, environmentOverride: true },
                                        environmentIds: [
                                          ...new Set([
                                            ...currentTarget.environmentIds,
                                            ...(active.advice?.environmentIds ?? []),
                                          ]),
                                        ],
                                      })
                                    }
                                  >
                                    追加来源环境
                                  </Button>
                                )}
                              {differences.length === 0 ? (
                                <p>普通字段一致，可调整环境或跳过。</p>
                              ) : (
                                differences.map((d) => (
                                  <div key={d.key}>
                                    <Checkbox
                                      aria-label={`${d.key.startsWith('add') ? '追加' : '替换'} ${d.label} ${d.key.startsWith('add') ? d.after : ''}`.trim()}
                                      checked={active.update!.fields.includes(d.key)}
                                      onChange={(e) =>
                                        change({
                                          update: {
                                            ...active.update!,
                                            targetId: currentTarget.id,
                                            fields: e.target.checked
                                              ? [...active.update!.fields, d.key]
                                              : active.update!.fields.filter((k) => k !== d.key),
                                          },
                                        })
                                      }
                                    >
                                      {d.key.startsWith('add')
                                        ? '追加' + d.label + ' · ' + d.after
                                        : d.label +
                                          ' · ' +
                                          (d.before || '空') +
                                          ' → ' +
                                          d.after}{' '}
                                      {suggestedTarget?.id === currentTarget.id &&
                                      active.advice?.fields.includes(d.key)
                                        ? '（模型建议）'
                                        : ''}
                                    </Checkbox>
                                  </div>
                                ))
                              )}
                            </>
                          )}
                        </div>
                        <label className="local-import-wide">
                          适用环境
                          <Select
                            aria-label="候选适用环境"
                            disabled={activeSkipped}
                            mode="multiple"
                            placeholder="选择已有环境或系统通用"
                            value={
                              active.environmentIds === null
                                ? []
                                : active.environmentIds.length
                                  ? active.environmentIds
                                  : ['common']
                            }
                            options={[
                              { value: 'common', label: '系统通用' },
                              ...environments.map((item) => ({ value: item.id, label: item.name })),
                            ]}
                            onChange={(values) => {
                              if (!active.update) manual.current.add(active.id);
                              change({
                                ...(active.update
                                  ? { update: { ...active.update, environmentOverride: true } }
                                  : {}),
                                environmentIds:
                                  values.includes('common') &&
                                  values[values.length - 1] === 'common'
                                    ? []
                                    : values.filter((id) => id !== 'common'),
                              });
                            }}
                          />
                        </label>
                        {!activeSkipped && (
                          <NewEnvironment
                            key={active.id}
                            suggestion={active.environmentNames.find(
                              (n) =>
                                n.length <= 100 &&
                                !active.advice?.environmentIds.length &&
                                !environments.some((e) => e.name.toLowerCase() === n.toLowerCase()),
                            )}
                            environments={environments}
                            create={(name) => {
                              const id = createEnvironment(name);
                              manual.current.add(active.id);
                              change({
                                environmentIds: [id],
                                ...(active.update
                                  ? { update: { ...active.update, environmentOverride: true } }
                                  : {}),
                              });
                            }}
                          />
                        )}
                        <ImportCandidateFields
                          key={active.id}
                          {...{
                            active,
                            job,
                            activeSkipped,
                            candidates,
                            snapshot,
                            systemId,
                            passwordEdits,
                            setPasswordEdits,
                            sources,
                            addressIssue,
                            change,
                          }}
                        />
                        {active.warnings.length > 0 && (
                          <Alert
                            type="warning"
                            title="识别时发现待核对内容"
                            description={
                              <ul>
                                {active.warnings.map((warning, index) => (
                                  <li key={index}>{warning}</li>
                                ))}
                              </ul>
                            }
                          />
                        )}
                        {problems[active.id]?.length > 0 && (
                          <ul
                            className="local-import-problems"
                            tabIndex={-1}
                            aria-label="候选待处理问题"
                          >
                            {problems[active.id].map((problem, index) => (
                              <li key={index}>{problem}</li>
                            ))}
                          </ul>
                        )}
                      </fieldset>
                    ) : (
                      <Empty description="选择候选查看详情" />
                    )}
                  </div>
                  {active && !filterDone && (
                    <footer className="local-import-footer">
                      {activeSkipped ? (
                        <>
                          <Button disabled={working} onClick={() => restoreRow(active.id)}>
                            恢复校对
                          </Button>
                          {valid && (
                            <Button type="primary" onClick={openSummary}>
                              查看汇总
                            </Button>
                          )}
                        </>
                      ) : (
                        <>
                          <small>{safe.has(active.id) ? '无冲突新增' : '需人工核对'}</small>
                          <Button type="primary" disabled={working} onClick={confirmRow}>
                            {candidates.some((r) => r.id !== active.id && !checkedRow(r))
                              ? '确认本条并看下一条'
                              : '确认并查看汇总'}
                          </Button>
                        </>
                      )}
                    </footer>
                  )}
                </section>
              </div>
            </>
          )}
          {!state && <Spin tip="正在读取本地任务" />}
        </>
      )}
    </main>
  );
}
