import { useEffect, useMemo, useState } from 'react';
import {
  buildDiffSections,
  buildSplitRows,
  type DiffHunkLine,
  type DiffRow,
  type InlineSegment,
} from './text-diff';

export type DiffViewMode = 'unified' | 'split';

export interface DiffViewerProps {
  rows: readonly DiffRow[];
  viewMode: DiffViewMode;
  showAll: boolean;
  contextLines?: number;
  emptyMessage?: string;
  maxHeight?: number | string;
}

function renderLineContent(
  text: string,
  segments: InlineSegment[] | undefined,
  kind: 'added' | 'removed' | 'same' | 'empty',
) {
  if (!segments?.length) return <code>{text || ' '}</code>;
  const markClass =
    kind === 'added' ? 'cwb-diff-inline-add' : kind === 'removed' ? 'cwb-diff-inline-del' : '';
  return (
    <code>
      {segments.map((segment, index) =>
        segment.changed && markClass ? (
          <mark key={index} className={markClass}>
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </code>
  );
}

function renderUnifiedLines(lines: readonly DiffHunkLine[], keyPrefix: string) {
  return lines.map((line, index) => (
    <tr key={`${keyPrefix}-${index}`} className={`cwb-diff-row diff-${line.type}`}>
      <td className="cwb-diff-num">{line.left ?? ''}</td>
      <td className="cwb-diff-num">{line.right ?? ''}</td>
      <td className="cwb-diff-sign" aria-hidden="true">
        {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
      </td>
      <td className="cwb-diff-code">{renderLineContent(line.text, line.segments, line.type)}</td>
    </tr>
  ));
}

function renderSplitLines(lines: readonly DiffHunkLine[], keyPrefix: string) {
  return buildSplitRows(lines).map((pair, index) => (
    <tr key={`${keyPrefix}-${index}`} className="cwb-diff-split-row">
      <td className={`cwb-diff-num diff-${pair.left.type}`}>{pair.left.line ?? ''}</td>
      <td className={`cwb-diff-code cwb-diff-split-cell diff-${pair.left.type}`}>
        {renderLineContent(pair.left.text, pair.left.segments, pair.left.type)}
      </td>
      <td className={`cwb-diff-num cwb-diff-split-divider diff-${pair.right.type}`}>
        {pair.right.line ?? ''}
      </td>
      <td className={`cwb-diff-code cwb-diff-split-cell diff-${pair.right.type}`}>
        {renderLineContent(pair.right.text, pair.right.segments, pair.right.type)}
      </td>
    </tr>
  ));
}

export function DiffViewer({
  rows,
  viewMode,
  showAll,
  contextLines = 3,
  emptyMessage = '内容一致，无差异。',
  maxHeight = 520,
}: DiffViewerProps) {
  const [expandedGaps, setExpandedGaps] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setExpandedGaps(new Set());
  }, [rows, showAll, contextLines]);

  const sections = useMemo(
    () => buildDiffSections(rows, contextLines, showAll),
    [rows, contextLines, showAll],
  );

  if (!sections.length) {
    return <p className="cwb-diff-empty">{emptyMessage}</p>;
  }

  const expandGap = (id: string) => {
    setExpandedGaps((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  return (
    <div
      className={`cwb-diff-wrap cwb-diff-${viewMode}`}
      style={{ maxHeight: typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight }}
    >
      <table className="cwb-diff-table">
        {viewMode === 'unified' ? (
          <thead>
            <tr>
              <th className="cwb-diff-num">原行</th>
              <th className="cwb-diff-num">新行</th>
              <th className="cwb-diff-sign" aria-label="变更标记" />
              <th>内容</th>
            </tr>
          </thead>
        ) : (
          <thead>
            <tr>
              <th className="cwb-diff-num">原行</th>
              <th className="cwb-diff-split-head">左侧内容</th>
              <th className="cwb-diff-num cwb-diff-split-divider">新行</th>
              <th className="cwb-diff-split-head">右侧内容</th>
            </tr>
          </thead>
        )}
        <tbody>
          {sections.flatMap((section) => {
            if (section.kind === 'collapsed') {
              if (expandedGaps.has(section.id)) {
                const slice = rows.slice(section.startIndex, section.endIndex + 1);
                return viewMode === 'unified'
                  ? renderUnifiedLines(slice, section.id)
                  : renderSplitLines(slice, section.id);
              }
              return [
                <tr key={section.id} className="cwb-diff-collapsed">
                  <td colSpan={4}>
                    <button
                      type="button"
                      className="cwb-diff-expand-btn"
                      onClick={() => expandGap(section.id)}
                    >
                      展开隐藏的 {section.count} 行相同内容
                    </button>
                  </td>
                </tr>,
              ];
            }
            const { hunk } = section;
            const headerRow = showAll ? null : (
              <tr key={`hunk-header-${hunk.id}`} className="cwb-diff-hunk-row">
                <td colSpan={4}>
                  <code>{hunk.header}</code>
                </td>
              </tr>
            );
            const bodyRows =
              viewMode === 'unified'
                ? renderUnifiedLines(hunk.lines, `hunk-${hunk.id}`)
                : renderSplitLines(hunk.lines, `hunk-${hunk.id}`);
            return headerRow ? [headerRow, ...bodyRows] : bodyRows;
          })}
        </tbody>
      </table>
    </div>
  );
}
