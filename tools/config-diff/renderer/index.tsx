import { markNewRecordChanged } from '../../../src/shared/new-record';
import { Button, Checkbox, Input, Select, Card, Segmented } from 'antd';
import { useState } from 'react';
import { PageHeading } from '../../../src/shared/WorkspaceUI';
import { DiffViewer, type DiffViewMode } from '../../../src/shared/DiffViewer';
import { compareConfigurations, type DiffMode, type DiffResult } from '../logic';
import type { ToolPageProps } from '../../../src/tool-types';
import type { Launch } from '../actions';

import { useToolLink } from '../../../src/live-tool';
export default function ConfigDiffPage({ launch }: ToolPageProps) {
  const initial: Partial<Launch> = launch ?? {};
  const [left, setLeft] = useState(initial.left ?? ''),
    [right, setRight] = useState(initial.right ?? ''),
    [mode, setMode] = useState<DiffMode>(initial.mode ?? 'text'),
    [ignoreWhitespace, setIgnoreWhitespace] = useState(initial.ignoreWhitespace ?? false),
    [showSame, setShowSame] = useState(false),
    [viewMode, setViewMode] = useState<DiffViewMode>('unified'),
    [result, setResult] = useState<DiffResult | null>(null),
    [error, setError] = useState('');
  const change = (action: () => void) => {
    action();
    setResult(null);
    setError('');
  };
  const compare = () => {
    try {
      setResult(compareConfigurations(left, right, mode, ignoreWhitespace));
      setError('');
    } catch (cause) {
      setResult(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  useToolLink<Launch>(
    'config-diff',
    '配置对比',
    { left, right, mode, ignoreWhitespace },
    (next) => {
      if (next.left !== undefined) setLeft(next.left);
      if (next.right !== undefined) setRight(next.right);
      if (next.mode !== undefined) setMode(next.mode);
      if (next.ignoreWhitespace !== undefined) setIgnoreWhitespace(next.ignoreWhitespace);
      setResult(null);
      setError('');
    },
  );
  return (
    <div className="utility-tool">
      <PageHeading
        eyebrow="本地工具"
        title="配置对比"
        description="对比文本、JSON 或 .env；结构化模式会忽略键顺序、注释和空行，支持统一与双栏差异视图。"
      />
      <div className="utility-toolbar">
        <label>
          对比格式
          <Select
            aria-label="对比格式"
            value={mode}
            onChange={(event) => {
              markNewRecordChanged();
              return change(() => setMode(event as DiffMode));
            }}
          >
            <Select.Option data-value={String('text')} value="text">
              纯文本
            </Select.Option>
            <Select.Option data-value={String('json')} value="json">
              JSON（键排序）
            </Select.Option>
            <Select.Option data-value={String('env')} value="env">
              .env（按键排序）
            </Select.Option>
          </Select>
        </label>
        {mode === 'text' && (
          <Checkbox
            className="utility-check"
            checked={ignoreWhitespace}
            onChange={(event) => change(() => setIgnoreWhitespace(event.target.checked))}
          >
            忽略首尾及连续空白
          </Checkbox>
        )}
        <Button type="text" htmlType="button" onClick={compare}>
          开始对比
        </Button>
        <Button
          type="default"
          htmlType="button"
          className="secondary-button"
          onClick={() =>
            change(() => {
              setLeft(right);
              setRight(left);
            })
          }
        >
          交换两侧
        </Button>
      </div>
      <div className="utility-grid">
        <Card className="utility-panel">
          <span>原始配置</span>
          <Input.TextArea
            aria-label="原始配置"
            value={left}
            onChange={(event) => change(() => setLeft(event.target.value))}
            spellCheck={false}
            placeholder="粘贴变更前的配置"
          />
        </Card>
        <Card className="utility-panel">
          <span>对比配置</span>
          <Input.TextArea
            aria-label="对比配置"
            value={right}
            onChange={(event) => change(() => setRight(event.target.value))}
            spellCheck={false}
            placeholder="粘贴变更后的配置"
          />
        </Card>
      </div>
      {error && (
        <p className="tool-error" role="alert">
          {error}
        </p>
      )}
      {result && (
        <section className="utility-result" aria-label="配置对比结果">
          <div className="utility-result-heading">
            <strong>
              {result.added || result.removed
                ? `新增 ${result.added} 行，删除 ${result.removed} 行，相同 ${result.same} 行`
                : '两侧配置一致'}
            </strong>
            <div className="utility-actions">
              <Segmented
                size="small"
                aria-label="差异视图"
                value={viewMode}
                onChange={(value) => setViewMode(value as DiffViewMode)}
                options={[
                  { label: '统一视图', value: 'unified' },
                  { label: '左右分栏', value: 'split' },
                ]}
              />
              <Checkbox
                className="utility-check"
                checked={showSame}
                onChange={(event) => setShowSame(event.target.checked)}
              >
                显示全部相同行
              </Checkbox>
            </div>
          </div>
          <DiffViewer
            rows={result.rows}
            viewMode={viewMode}
            showAll={showSame}
            emptyMessage="两侧配置一致，无差异。"
            maxHeight={470}
          />
        </section>
      )}
    </div>
  );
}
