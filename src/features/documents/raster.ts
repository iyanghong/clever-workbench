import { getDocument } from 'pdfjs-dist';
import { pdfResources } from './PdfPreview';
import type { RasterRequest } from '../../knowledge-types';
const edge = 1800;
type PdfJob = {
  url: string;
  task: ReturnType<typeof getDocument>;
  timeout: ReturnType<typeof setTimeout>;
};
// Reuse only between consecutive pages of the same immutable preview. Release at
// the last page or after a failed/cancelled job stops requesting more pages.
let pending: PdfJob | undefined;
function release() {
  if (!pending) return;
  clearTimeout(pending.timeout);
  void pending.task.destroy().catch(() => {});
  pending = undefined;
}
async function openPdf(url: string, page: number) {
  if (pending?.url === url && page > 1) {
    const { task, timeout } = pending;
    clearTimeout(timeout);
    pending = undefined;
    return task;
  }
  release();
  const response = await fetch(url);
  if (!response.ok) throw Error('无法读取扫描件。');
  return getDocument({ ...pdfResources, data: await response.arrayBuffer() });
}
export async function raster({ url, page }: RasterRequest) {
  if (
    !url.startsWith('workbench-asset://preview/') ||
    !Number.isInteger(page) ||
    page < 0 ||
    page > 100
  )
    throw Error();
  const canvas = document.createElement('canvas');
  if (page > 0) {
    const task = await openPdf(url, page);
    let reuse = false;
    try {
      const pdf = await task.promise;
      const sheet = await pdf.getPage(page);
      const base = sheet.getViewport({ scale: 1 });
      const viewport = sheet.getViewport({ scale: edge / Math.max(base.height, base.width) });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await sheet.render({ canvas, viewport }).promise;
      sheet.cleanup();
      reuse = page < pdf.numPages;
    } finally {
      if (reuse) {
        release();
        pending = { task, url, timeout: setTimeout(release, 30000) };
      } else await task.destroy();
    }
  } else {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.src = url;
    await image.decode();
    const ratio = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.ceil(image.naturalWidth * ratio);
    canvas.height = Math.ceil(image.naturalHeight * ratio);
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
  }
  const png = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((data) => (data ? resolve(data) : reject(Error())), 'image/png'),
  );
  return new Uint8Array(await png.arrayBuffer());
}
