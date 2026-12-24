// Runs only in workbench-preview://office/view, with an opaque origin and no preload.
import { renderAsync } from 'docx-preview';
import { slidePreview } from './slide-preview';

let locked = false;
window.addEventListener('message', async (event) => {
  if (
    locked ||
    event.source !== parent ||
    !event.ports[0] ||
    !(event.data?.bytes instanceof ArrayBuffer)
  )
    return;
  locked = true;
  const port = event.ports[0],
    host = document.getElementById('document')!;
  const { kind, bytes } = event.data;
  const stop = (e: Event) => {
    if (
      host.contains(e.target as Node) &&
      (e.target as Element)?.closest?.('a,form,button,input')
    ) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  document.addEventListener('click', stop, true);
  document.addEventListener('submit', (e) => e.preventDefault(), true);
  try {
    let slide: Awaited<ReturnType<typeof slidePreview>> | undefined;
    if (kind === 'word') {
      await renderAsync(bytes, host, undefined, {
        useBase64URL: true,
        renderAltChunks: false,
        renderComments: false,
        ignoreFonts: true,
      });
    } else if (kind === 'ppt') {
      slide = await slidePreview(bytes, host, port);
    } else throw Error();
    const headings = Array.from(host.querySelectorAll('h1,h2,h3,h4,h5,h6,p[class*="heading" i]'));
    function select({ page, heading, zoom }: { page?: number; heading?: string; zoom?: number }) {
      if (zoom && Number.isFinite(zoom))
        host.style.zoom = String(Math.max(0.18, Math.min(3, zoom)));
      if (slide && page && Number.isSafeInteger(page)) {
        slide.select(page);
      }
      if (heading) {
        const target = [...headings, ...Array.from(host.querySelectorAll('p'))].find(
          (el) => el.textContent?.trim() === heading,
        );
        target?.scrollIntoView({ block: 'start' });
      }
    }
    port.onmessage = (e) => {
      try {
        select(e.data);
      } catch {
        port.postMessage({ error: true });
      }
    };
    select(event.data);
    port.postMessage({
      ready: true,
      count: slide?.slideCount,
      headings: headings
        .map((h) => h.textContent?.trim().slice(0, 180))
        .filter(Boolean)
        .slice(0, 500),
      width: host.offsetWidth,
    });
  } catch {
    port.postMessage({ error: true });
  }
});
