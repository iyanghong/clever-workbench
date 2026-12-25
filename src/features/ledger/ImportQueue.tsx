import { Button, Tag } from 'antd';
import type { Ref } from 'react';
import type { ImportCandidate } from '../../ledger-import-types';
import {
  importMatchScope,
  importTargets,
  isSkippedCandidate,
  type ReviewMatch,
} from '../../ledger-import-matches';
import { actionLabel } from './ImportReviewPanels';

export function inTab(
  r: ImportCandidate,
  key: string,
  safe: Set<string>,
  matches: Map<string, ReviewMatch[]>,
) {
  return (
    key === 'all' ||
    (key === 'duplicates'
      ? matches.get(r.id)?.some((m) => m.strong)
      : key === 'skipped'
        ? isSkippedCandidate(r)
        : key === 'clean'
          ? safe.has(r.id)
          : key === 'manual' && !isSkippedCandidate(r) && !safe.has(r.id))
  );
}
export function ImportQueue({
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
}: {
  candidates: ImportCandidate[];
  targets: ReturnType<typeof importTargets>;
  matches: Map<string, ReviewMatch[]>;
  envLabel: (ids: string[] | null) => string;
  tab: string;
  filterRows: (tab: string) => void;
  checkedRow: (r: ImportCandidate) => boolean;
  openRow: (id: string) => void;
  queue: Ref<HTMLDivElement>;
  safe: Set<string>;
  cleanRows: ImportCandidate[];
  filterDone: boolean;
  selectedId: string;
  setShowMap: (value: boolean) => void;
  setPreview: (v: boolean) => void;
}) {
  const visible = candidates.filter((r) => inTab(r, tab, safe, matches));
  return (
    <section className="local-import-list" aria-label="台账导入候选清单">
      <header>
        <h3>候选清单 · {candidates.length}</h3>
        <div className="import-filters">
          {[
            ['all', '全部', candidates.length],
            [
              'duplicates',
              '疑似重复',
              candidates.filter((r) => inTab(r, 'duplicates', safe, matches)).length,
            ],
            [
              'manual',
              '需人工核对',
              candidates.filter((r) => inTab(r, 'manual', safe, matches)).length,
            ],
            ['clean', '无冲突新增', safe.size],
            ['skipped', '已跳过', candidates.filter(isSkippedCandidate).length],
          ].map(([key, label, count]) => (
            <Button
              key={key}
              size="small"
              type={tab === key ? 'primary' : 'text'}
              onClick={() => filterRows(String(key))}
            >
              {label} {count}
            </Button>
          ))}
        </div>
        {cleanRows.length > 0 && (
          <Button size="small" onClick={() => setPreview(true)}>
            预览无冲突项（{cleanRows.length}）
          </Button>
        )}
      </header>
      <div className="import-queue" ref={queue}>
        {visible.map((r) => {
          const sm = (matches.get(r.id) ?? []).filter((m) => m.strong),
            m = sm[0];
          const skipped = isSkippedCandidate(r),
            checked = checkedRow(r);
          return (
            <button
              key={r.id}
              className="import-row"
              aria-label={'编辑候选 ' + (r.name || '未命名')}
              aria-current={selectedId === r.id && !filterDone ? 'true' : undefined}
              onClick={() => openRow(r.id)}
            >
              <small>{String(candidates.indexOf(r) + 1).padStart(2, '0')}</small>
              <span>
                <b>{r.name || '未命名'}</b>
                <small>
                  {r.advice?.location} · {envLabel(importMatchScope(r, candidates, targets))}
                  {!skipped && ` · ${r.selected ? actionLabel(r) : '建议跳过'}`}
                </small>
                {m && (
                  <em>
                    {m.name}（
                    {m.origin === 'file'
                      ? '本文件 · ' + m.location
                      : '已有台账 · ' + envLabel(m.environmentIds)}
                    ）{sm.length > 1 ? ' · 另有 ' + (sm.length - 1) + ' 条' : ''}
                  </em>
                )}
              </span>
              <Tag color={checked && !skipped ? 'green' : m && !checked ? 'orange' : undefined}>
                {skipped ? '已跳过' : checked ? '已校对' : m ? '待处置' : '待核对'}
              </Tag>
            </button>
          );
        })}
      </div>
      <footer>
        已校对 {candidates.filter(checkedRow).length} / {candidates.length}
        <Button type="link" onClick={() => setShowMap(true)}>
          批量映射环境
        </Button>
      </footer>
    </section>
  );
}
