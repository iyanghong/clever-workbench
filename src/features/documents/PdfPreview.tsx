import { useEffect, useRef, useState } from 'react';
import {
  getDocument,
  GlobalWorkerOptions,
  TextLayer,
  type PDFDocumentProxy,
  type RenderTask,
} from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
GlobalWorkerOptions.workerSrc = workerUrl;

export const pdfResources = {
  cMapUrl: 'workbench-asset://pdfdata/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: 'workbench-asset://pdfdata/standard_fonts/',
  iccUrl: 'workbench-asset://pdfdata/iccs/',
  wasmUrl: 'workbench-asset://pdfdata/wasm/',
  useWorkerFetch: false,
  useWasm: false,
  maxImageSize: 32 * 1024 * 1024,
  canvasMaxAreaInBytes: 64 * 1024 * 1024,
};
// PDF.js may split one word into several runs. Highlight DOM ranges without
// replacing its text nodes, so copying, selection and zoom stay intact.
function pageMatches(layer: HTMLElement, query: string) {
  const marks = new Highlight();
  const terms = new Set(query.trim().normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean));
  if (!terms.size) return marks;
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  const offsets: { node: Text; start: number; end: number }[] = [];
  let text = '';
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    let start = 0;
    for (const point of node.data) {
      const normalized = point.normalize('NFKC').toLowerCase();
      const end = start + point.length;
      text += normalized;
      for (let i = 0; i < normalized.length; i++) offsets.push({ node, start, end });
      start = end;
      if (offsets.length >= 250000) break;
    }
    if (offsets.length >= 250000) break;
  }
  for (const term of terms) {
    let at = text.indexOf(term);
    while (at !== -1) {
      const first = offsets[at],
        last = offsets[at + term.length - 1];
      const range = new Range();
      range.setStart(first.node, first.start);
      range.setEnd(last.node, last.end);
      marks.add(range);
      if (marks.size >= 1000) return marks;
      at = text.indexOf(term, at + term.length);
    }
  }
  return marks;
}

export function PdfPreview({
  url,
  page,
  zoom,
  fail,
  find,
  onFound,
}: {
  url: string;
  page: number;
  zoom?: number;
  fail: () => void;
  find: string;
  onFound: (count: number) => void;
}) {
  const [rendered, setRendered] = useState<HTMLElement>();
  useEffect(() => {
    if (!rendered || !rendered.isConnected) {
      onFound(0);
      return;
    }
    const highlights = pageMatches(rendered, find);
    CSS.highlights.set('pdf-search', highlights);
    onFound(highlights.size);
    return () => {
      CSS.highlights.delete('pdf-search');
    };
  }, [rendered, find, onFound]);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const scroller = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const box = scroller.current!;
    const observer = new ResizeObserver(() => setWidth(box.clientWidth));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    let task: ReturnType<typeof getDocument> | undefined;
    void (async () => {
      const response = await fetch(url, { signal: abort.signal });
      if (!response.ok) throw Error();
      const data = await response.arrayBuffer();
      if (abort.signal.aborted) return;
      task = getDocument({ ...pdfResources, data });
      const doc = await task.promise;
      if (!abort.signal.aborted) setPdf(doc);
    })().catch(() => {
      if (!abort.signal.aborted) fail();
    });
    return () => {
      abort.abort();
      if (task) void task.destroy().catch(() => {});
    };
  }, [url, fail]);
  useEffect(() => {
    if (!pdf || !width) return;
    let render: RenderTask | undefined,
      text: TextLayer | undefined,
      active = true;
    const parent = host.current!;
    setRendered(undefined);
    void (async () => {
      const sheet = await pdf.getPage(Math.min(pdf.numPages, Math.max(1, page)));
      if (!active) return;
      const base = sheet.getViewport({ scale: 1 });
      const scale = Math.min(
        zoom ?? Math.min(1.6, Math.max(1, width - 34) / base.width),
        6000 / Math.max(base.width, base.height),
      );
      const viewport = sheet.getViewport({ scale });
      const ratio = Math.min(
        devicePixelRatio,
        Math.sqrt(16e6 / (viewport.width * viewport.height)),
      );
      const canvas = document.createElement('canvas'),
        layer = document.createElement('div');
      canvas.width = Math.ceil(viewport.width * ratio);
      canvas.height = Math.ceil(viewport.height * ratio);
      canvas.style.width = viewport.width + 'px';
      canvas.style.height = viewport.height + 'px';
      layer.className = 'textLayer';
      parent.style.setProperty('--total-scale-factor', String(scale * sheet.userUnit));
      parent.replaceChildren(canvas, layer);
      scroller.current?.scrollTo(0, 0);
      render = sheet.render({ canvas, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      text = new TextLayer({
        textContentSource: sheet.streamTextContent(),
        container: layer,
        viewport,
      });
      await Promise.all([render.promise, text.render()]);
      if (active) setRendered(layer);
    })().catch(() => {
      if (active) fail();
    });
    return () => {
      active = false;
      render?.cancel();
      text?.cancel();
      parent.replaceChildren();
    };
  }, [pdf, page, zoom, width, fail]);
  return (
    <div className="kb-view" ref={scroller}>
      <div className="kb-pdf" aria-label={'PDF 第 ' + page + ' 页'} ref={host} />
    </div>
  );
}
