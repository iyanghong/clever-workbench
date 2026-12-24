import { useCallback, useEffect, useRef, useState, lazy, Suspense } from 'react';
import { Button, Input, InputNumber, Select } from 'antd';
import { CaretLeftIcon, CaretRightIcon, MinusIcon, PlusIcon } from '@phosphor-icons/react';
import type { DocumentRecord } from '../../document-types';
import type { KnowledgeLocator, PreviewInfo, ParseProgress } from '../../knowledge-types';
import { SheetPreview } from './SheetPreview';

const Pdf = lazy(() => import('./PdfPreview').then((module) => ({ default: module.PdfPreview })));
const loading = (
  <div className="kb-unavailable" role="status">
    正在准备本机预览…
  </div>
);

function OfficeFrame({
  url,
  kind,
  page,
  heading,
  zoom,
  fail,
  select,
}: {
  url: string;
  kind: 'word' | 'ppt';
  page: number;
  heading?: string;
  zoom?: number;
  fail: () => void;
  select: (page: number) => void;
}) {
  const iframe = useRef<HTMLIFrameElement>(null);
  const port = useRef<MessagePort | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0 }),
    [natural, setNatural] = useState(kind === 'ppt' ? 960 : 840);
  const props = useRef({ page, heading, zoom });
  const fitWidth = Math.max(100, size.width - 20) / Math.max(natural, 1);
  const fitHeight = kind === 'ppt' ? Math.max(100, size.height - 90) / 540 : 1;
  props.current = { page, heading, zoom: zoom ?? Math.min(1, fitWidth, fitHeight) };
  useEffect(() => {
    const frame = iframe.current!;
    const observer = new ResizeObserver(() =>
      setSize({ width: frame.clientWidth, height: frame.clientHeight }),
    );
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!loaded) return;
    const controller = new AbortController();
    const channel = new MessageChannel();
    port.current = channel.port1;
    const timeout = setTimeout(fail, 30000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timeout);
      if (event.data?.error) fail();
      else if (event.data?.ready && Number.isFinite(event.data.width) && event.data.width > 0)
        setNatural(event.data.width);
      else if (Number.isSafeInteger(event.data?.page) && event.data.page > 0)
        select(event.data.page);
    };
    void (async () => {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw Error();
      const bytes = await response.arrayBuffer();
      if (!controller.signal.aborted)
        iframe.current?.contentWindow?.postMessage({ ...props.current, bytes, kind }, '*', [
          bytes,
          channel.port2,
        ]);
    })().catch(() => {
      if (!controller.signal.aborted) fail();
    });
    return () => {
      controller.abort();
      channel.port1.close();
      clearTimeout(timeout);
      port.current = null;
    };
  }, [url, kind, loaded, fail, select]);
  useEffect(() => port.current?.postMessage(props.current), [page, heading, zoom, size, natural]);
  return (
    <iframe
      className="kb-frame"
      title="Office 只读预览"
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      ref={iframe}
      src="workbench-preview://office/view"
      onLoad={() => setLoaded(true)}
    />
  );
}
export function FilePreview({
  record,
  locator,
  onError,
  saveNote,
  writable,
  flush,
}: {
  record: DocumentRecord;
  locator?: KnowledgeLocator;
  onError: (msg: string) => void;
  saveNote: () => Promise<void>;
  writable: boolean;
  flush: () => Promise<void>;
}) {
  const [info, setInfo] = useState<PreviewInfo>();
  const [progress, setProgress] = useState<ParseProgress>(),
    [saving, setSaving] = useState(false);
  useEffect(() => {
    let active = true;
    void window.desktop.knowledge
      .progress(record.id)
      .then((value) => {
        if (active) setProgress(value);
      })
      .catch(() => {});
    const off = window.desktop.knowledge.onProgress((next) => {
      if (next.id === record.id) setProgress(next);
    });
    return () => {
      active = false;
      off();
    };
  }, [record.id]);
  const working =
    progress && ['preparing', 'queued', 'uploading', 'saving'].includes(progress.phase);
  async function enhance() {
    try {
      await flush();
      await window.desktop.knowledge.enhance(record.id);
    } catch (e) {
      setProgress({ id: record.id, phase: 'failed', message: String(e).replace(/^.*Error: /, '') });
    }
  }
  const [error, setError] = useState(''),
    [zoom, setZoom] = useState<number>();
  const [page, setPage] = useState(() =>
    locator && ['page', 'slide'].includes(locator.type) ? Number(locator.anchor) || 1 : 1,
  );
  const [find, setFind] = useState(locator?.highlight ?? '');
  const [found, setFound] = useState(0);
  const [heading, setHeading] = useState(locator?.type === 'heading' ? locator.anchor : undefined);
  const [image, setImage] = useState<{ width: number; height: number }>();
  const fail = useCallback(() => setError('渲染失败，请用本机应用打开，或另存后重试。'), []);
  useEffect(() => {
    let active = true;
    const refresh = () =>
      window.desktop.knowledge
        .details(record.id)
        .then((result) => {
          if (active) setInfo(result);
        })
        .catch((err) => {
          if (active) setError(String(err));
        });
    void refresh();
    const off = window.desktop.knowledge.onChanged(() => void refresh());
    return () => {
      active = false;
      off();
    };
  }, [record.id]);
  const kind = record.mediaKind;
  const actions = (
    <div className="kb-enhance">
      {working ? (
        <Button size="small" onClick={() => void window.desktop.knowledge.cancel(record.id)}>
          取消增强解析
        </Button>
      ) : (
        <Button
          size="small"
          disabled={!info || info.status === 'parsing' || info.status === 'failed'}
          onClick={() => void enhance()}
        >
          增强解析
        </Button>
      )}
      {info?.hasText && (
        <Button
          size="small"
          type="text"
          disabled={!writable}
          loading={saving}
          title={writable ? '保留原件，在同目录创建新的 Markdown 文件' : '此空间只读'}
          onClick={() => {
            setSaving(true);
            void saveNote()
              .catch((e) => onError(String(e)))
              .finally(() => setSaving(false));
          }}
        >
          另存为同目录 Markdown 笔记
        </Button>
      )}
      {progress ? (
        <small role="status" data-failed={progress.phase === 'failed'}>
          {progress.message}
        </small>
      ) : (
        info?.parserKind && (
          <small>
            {info.parserKind === 'pure-js'
              ? '本机解析'
              : info.parserKind.toUpperCase() + ' 增强解析'}
          </small>
        )
      )}
    </div>
  );
  if (kind === 'legacy-office')
    return (
      <>
        {actions}{' '}
        <div className="kb-unavailable">
          <h3>旧版 Office 文件</h3>
          <p>请用本机应用打开，另存为 .docx、.xlsx 或 .pptx 后即可预览，也可以选择增强解析。</p>
        </div>
      </>
    );
  if (error || info?.status === 'failed' || info?.status === 'skipped')
    return (
      <div className="kb-unavailable" role="status">
        <h3>无法预览</h3>
        <p>{error || info?.error}</p>
      </div>
    );
  if (!info || info.status === 'parsing') return loading;
  if (kind === 'excel')
    return (
      <>
        {actions}
        <SheetPreview
          id={record.id}
          initial={locator?.type === 'sheet' ? locator.anchor : undefined}
          onError={onError}
        />
      </>
    );
  const paginated = kind === 'ppt' || kind === 'pdf',
    count = Math.max(1, info.locations.length);
  const current = Math.max(1, Math.min(page, count));
  const headings = info.locations.filter((s) =>
    kind === 'word'
      ? s.locator.type === 'heading'
      : kind === 'pdf' && s.locator.label.includes(' · '),
  );
  const target = kind === 'pdf' ? String(current) : heading;
  const change = (step: number) => setZoom(Math.min(3, Math.max(0.25, (zoom ?? 1) + step)));
  return (
    <>
      {actions}
      <div className="kb-preview-bar">
        {headings.length > 0 && (
          <Select
            placeholder="目录"
            aria-label="章节目录"
            showSearch
            optionFilterProp="label"
            value={headings.some((h) => h.locator.anchor === target) ? target : undefined}
            options={headings.map(({ locator }) => ({
              value: locator.anchor,
              label: locator.label,
            }))}
            onChange={(anchor) => (kind === 'pdf' ? setPage(Number(anchor)) : setHeading(anchor))}
          />
        )}
        {paginated && (
          <>
            <Button
              size="small"
              type="text"
              aria-label="上一页"
              disabled={current <= 1}
              onClick={() => setPage(current - 1)}
            >
              <CaretLeftIcon />
            </Button>
            <InputNumber
              aria-label="当前页码"
              min={1}
              max={count}
              controls={false}
              precision={0}
              value={current}
              onChange={(n) => {
                if (n) setPage(n);
              }}
            />
            <span>/ {count}</span>
            <Button
              size="small"
              type="text"
              aria-label="下一页"
              disabled={current >= count}
              onClick={() => setPage(current + 1)}
            >
              <CaretRightIcon />
            </Button>
          </>
        )}
        {kind === 'pdf' && (
          <Input
            aria-label="在本页查找"
            size="small"
            placeholder="在本页查找"
            allowClear
            maxLength={256}
            value={find}
            onChange={(event) => setFind(event.target.value)}
            suffix={
              find.trim() ? <small role="status">{found >= 1000 ? '1000+' : found} 处</small> : null
            }
          />
        )}
        {image && (
          <span>
            {image.width} × {image.height}
          </span>
        )}
        <div className="spacer" />
        <Button
          type="text"
          aria-label="缩小"
          disabled={zoom === 0.25}
          onClick={() => change(-0.25)}
        >
          <MinusIcon />
        </Button>
        <Button type="text" title="适应窗口" onClick={() => setZoom(undefined)}>
          {zoom ? Math.round(zoom * 100) + '%' : '适应窗口'}
        </Button>
        <Button type="text" aria-label="放大" disabled={zoom === 3} onClick={() => change(0.25)}>
          <PlusIcon />
        </Button>
      </div>
      {kind === 'pdf' ? (
        <Suspense fallback={loading}>
          <Pdf
            url={info.url}
            page={current}
            find={find}
            onFound={setFound}
            zoom={zoom}
            fail={fail}
          />
        </Suspense>
      ) : kind === 'word' || kind === 'ppt' ? (
        <OfficeFrame
          kind={kind}
          page={current}
          heading={heading}
          url={info.url}
          zoom={zoom}
          fail={fail}
          select={setPage}
        />
      ) : kind === 'image' ? (
        <div className="kb-view kb-image">
          <img
            alt={record.title}
            src={info.url}
            draggable={false}
            style={
              zoom
                ? { width: (image?.width ?? 1) * zoom, maxWidth: 'none', maxHeight: 'none' }
                : undefined
            }
            onLoad={(e) =>
              setImage({
                width: e.currentTarget.naturalWidth,
                height: e.currentTarget.naturalHeight,
              })
            }
            onError={fail}
          />
        </div>
      ) : (
        <div className="kb-unavailable">请用本机应用查看此类文件。</div>
      )}
      {kind === 'ppt' && (
        <details className="kb-slide-notes" open>
          <summary>演讲者备注</summary>
          <p aria-label="幻灯片讲稿">{info.locations[current - 1]?.notes || '本页无讲稿'}</p>
        </details>
      )}
    </>
  );
}
