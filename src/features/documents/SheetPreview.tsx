import { useEffect, useRef, useState } from 'react';
import { App, Button, Input, Select } from 'antd';
import { MagnifyingGlassIcon } from '@phosphor-icons/react';
import type { SheetPage } from '../../knowledge-types';
function column(index: number): string {
  return (
    (index >= 26 ? column(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + (index % 26))
  );
}
const rowHeight = 32,
  block = 40;
export function SheetPreview({
  id,
  initial,
  onError,
}: {
  id: string;
  initial?: string;
  onError: (value: string) => void;
}) {
  const [data, setData] = useState<SheetPage>(),
    [sheet, setSheet] = useState(initial ?? '');
  const [from, setFrom] = useState(0),
    [query, setQuery] = useState(''),
    [top, setTop] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const { message } = App.useApp();
  useEffect(() => {
    let active = true;
    const timer = setTimeout(
      () => {
        const offset = Math.max(0, top - block);
        window.desktop.knowledge
          .sheet(id, sheet, offset, block * 3, query.trim())
          .then((result) => {
            if (active) {
              setData(result);
              setFrom(offset);
            }
          })
          .catch((err) => {
            if (active) onError(String(err));
          });
      },
      query ? 120 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [id, sheet, top, query]);
  function reset() {
    scroller.current?.scrollTo(0, 0);
    setTop(0);
  }
  const columns = Array.from({ length: data?.columns ?? 0 }, (_, i) => column(i));
  return (
    <>
      <div className="kb-preview-bar">
        <Select
          aria-label="工作表"
          value={data?.sheet}
          onChange={(name) => {
            setSheet(name);
            reset();
            setQuery('');
          }}
          options={data?.names.map((value) => ({ label: value, value }))}
        />
        <Input
          prefix={<MagnifyingGlassIcon />}
          value={query}
          allowClear
          aria-label="表内搜索"
          placeholder="表内搜索"
          maxLength={300}
          onChange={(e) => {
            setQuery(e.target.value);
            reset();
          }}
        />
        <small>{data?.total ?? 0} 行</small>
        {data?.merges && <small>存在合并单元格，按行展示</small>}
      </div>
      <div
        className="kb-sheet"
        ref={scroller}
        onScroll={(e) => setTop(Math.floor(e.currentTarget.scrollTop / rowHeight / block) * block)}
      >
        {data && !data.rows.length ? (
          <p className="field-hint">{query ? '本表无匹配结果。' : '此工作表为空。'}</p>
        ) : (
          <table aria-label="只读工作表">
            <thead>
              <tr>
                <th>行</th>
                {columns.map((col) => (
                  <th key={col}>{col}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {from > 0 && (
                <tr aria-hidden>
                  <td colSpan={columns.length + 1} style={{ height: from * rowHeight }} />
                </tr>
              )}
              {data?.rows.map((row) => (
                <tr key={row.number}>
                  <th>{row.number}</th>
                  {columns.map((col, i) => {
                    const value = row.cells[i] ?? '';
                    return (
                      <td key={col}>
                        {value && (
                          <Button
                            type="text"
                            title={value}
                            aria-label={'复制 ' + col + row.number}
                            onClick={() =>
                              void window.desktop
                                .copyText(value)
                                .then(() => {
                                  void message.success('已复制 ' + col + row.number);
                                })
                                .catch((e) => onError(String(e)))
                            }
                          >
                            {value}
                          </Button>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {data && data.total > from + data.rows.length && (
                <tr aria-hidden>
                  <td
                    colSpan={columns.length + 1}
                    style={{ height: (data.total - from - data.rows.length) * rowHeight }}
                  />
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
