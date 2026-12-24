// An Office producer may omit optional master/style parts that pptx-preview assumes.
// In that case retain the original presentation order and render only static content.
import { init } from 'pptx-preview';
import JSZip from 'jszip';

function first(element: Document | Element, name: string) {
  return element.getElementsByTagNameNS('*', name)[0];
}
function color(element: Element | undefined) {
  const hex = element && first(element, 'srgbClr')?.getAttribute('val');
  return hex && /^[0-9a-f]{6}$/i.test(hex) ? '#' + hex : undefined;
}
function measure(element: Element | undefined, key: string, fallback = 0) {
  const raw = Number(element?.getAttribute(key) ?? fallback);
  return Number.isFinite(raw) ? raw : fallback;
}
const relationshipNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export async function slidePreview(bytes: ArrayBuffer, host: HTMLElement, port: MessagePort) {
  const archive = await JSZip.loadAsync(bytes);
  const part = async (name: string) => {
    const xml = await archive.file(name)?.async('text');
    if (!xml || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error();
    return new DOMParser().parseFromString(xml, 'application/xml');
  };
  const rels = async (file: string) => {
    const index = file.lastIndexOf('/');
    const records = await part(
      file.slice(0, index + 1) + '_rels/' + file.slice(index + 1) + '.rels',
    );
    const items = new Map<string, string>();
    for (const item of records.getElementsByTagNameNS('*', 'Relationship')) {
      const target = item.getAttribute('Target') ?? '';
      if (
        item.getAttribute('TargetMode') === 'External' ||
        !target ||
        target.includes(':') ||
        target.includes('\\')
      )
        continue;
      const url = new URL(target, 'https://archive.invalid/' + file);
      if (url.hostname === 'archive.invalid')
        items.set(item.getAttribute('Id')!, url.pathname.slice(1));
    }
    return items;
  };
  const pres = await part('ppt/presentation.xml'),
    refs = await rels('ppt/presentation.xml');
  const paths = Array.from(pres.getElementsByTagNameNS('*', 'sldId'), (node) =>
    refs.get(node.getAttributeNS(relationshipNS, 'id')!)!,
  );
  if (!paths.length || paths.length > 3000 || paths.some((p) => !p?.startsWith('ppt/slides/')))
    throw Error();
  const size = first(pres, 'sldSz');
  const width = measure(size, 'cx', 12192000),
    height = measure(size, 'cy', 6858000);
  const scale = Math.min(960 / width, 540 / height);
  if (!(scale > 0 && scale < 1)) throw Error();
  const area = (el: HTMLElement) => {
    Object.assign(el.style, {
      width: '960px',
      height: '540px',
      position: 'relative',
      overflow: 'hidden',
    });
    return el;
  };
  const fallback = async (index: number, stage: HTMLElement) => {
    const path = paths[index];
    const doc = await part(path);
    const links = await rels(path).catch(() => new Map<string, string>());
    const frame = document.createElement('div');
    frame.style.cssText = 'position:absolute;overflow:hidden';
    Object.assign(frame.style, {
      width: width * scale + 'px',
      height: height * scale + 'px',
      left: (960 - width * scale) / 2 + 'px',
      top: (540 - height * scale) / 2 + 'px',
      background: color(first(doc, 'bg')) ?? '#fff',
    });
    let top = 32;
    const shapes = Array.from(
      doc.getElementsByTagNameNS('*', 'spTree')[0].getElementsByTagName('*'),
    ).filter((shape) => ['sp', 'pic', 'graphicFrame'].includes(shape.localName));
    for (const shape of shapes.slice(0, 1500)) {
      const transform = first(shape, 'xfrm');
      const off = transform && first(transform, 'off'),
        ext = transform && first(transform, 'ext');
      const box = document.createElement('div');
      box.style.cssText =
        'position:absolute;display:flex;flex-direction:column;justify-content:center;overflow:hidden;overflow-wrap:anywhere;white-space:pre-wrap;line-height:1.18';
      Object.assign(box.style, {
        left: (off ? measure(off, 'x') * scale : 24) + 'px',
        top: (off ? measure(off, 'y') * scale : top) + 'px',
        width: (ext ? measure(ext, 'cx') * scale : width * scale - 48) + 'px',
        height: (ext ? measure(ext, 'cy') * scale : 75) + 'px',
      });
      if (!off) top += 80;
      const link = first(shape, 'blip')?.getAttributeNS(relationshipNS, 'embed');
      const media = link ? links.get(link) : undefined;
      if (media && /^ppt\/media\/[^/]+\.(png|jpe?g|webp|gif)$/i.test(media)) {
        const image = document.createElement('img');
        image.style.cssText = 'width:100%;height:100%;object-fit:contain';
        const type = media.split('.').pop()!.toLowerCase().replace(/^jpg$/, 'jpeg');
        const data = await archive.file(media)?.async('base64');
        if (data) {
          image.src = 'data:image/' + type + ';base64,' + data;
          box.append(image);
        }
      }
      for (const p of shape.getElementsByTagNameNS('*', 'p')) {
        const line = document.createElement('div');
        const align = first(p, 'pPr')?.getAttribute('algn');
        line.style.textAlign = align === 'ctr' ? 'center' : align === 'r' ? 'right' : 'left';
        for (const t of p.getElementsByTagNameNS('*', 't')) {
          const attrs = first(t.parentElement!, 'rPr');
          const run = document.createElement('span');
          run.style.color = color(attrs) ?? '#18202b';
          run.style.fontSize =
            Math.min(256, Math.max(6, measure(attrs, 'sz', 1800) * 127 * scale)) + 'px';
          run.style.fontWeight = attrs?.getAttribute('b') === '1' ? 'bold' : 'normal';
          run.textContent = t.textContent;
          line.append(run);
        }
        box.append(line);
      }
      frame.append(box);
    }
    stage.replaceChildren(frame);
  };
  const deck = init(document.createElement('div'), { width: 960, height: 540, mode: 'slide' });
  try {
    await deck.load(bytes);
  } catch {
    /* Fallback handles optional parts. */
  }
  const draw = (index: number, stage: HTMLElement) => {
    if (deck.htmlRender && deck.slideCount === paths.length) {
      const n = deck.pptx.slides.findIndex((s) => s.name === paths[index]);
      if (n !== -1)
        try {
          const renderer = Object.create(deck.htmlRender) as typeof deck.htmlRender;
          renderer.wrapper = stage;
          renderer.renderSlide(n);
          return;
        } catch {
          /* Incomplete masters and themes. */
        }
    }
    void fallback(index, stage).catch(() => {
      if (stage.isConnected) port.postMessage({ error: true });
    });
  };
  const gallery = document.createElement('nav');
  gallery.setAttribute('aria-label', '幻灯片缩略图');
  document.body.append(gallery);
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const thumb = entry.target as HTMLElement;
        thumb.replaceChildren();
        if (!entry.isIntersecting) continue;
        const stage = area(document.createElement('div'));
        stage.className = 'mini';
        thumb.append(stage);
        draw(Number(thumb.dataset.index), stage);
      }
    },
    { root: gallery },
  );
  for (let i = 0; i < paths.length; i++) {
    const thumb = document.createElement('button');
    thumb.dataset.index = String(i);
    thumb.setAttribute('aria-label', '第 ' + (i + 1) + ' 张');
    thumb.onclick = () => port.postMessage({ page: i + 1 });
    gallery.append(thumb);
    observer.observe(thumb);
  }
  let current = -1;
  return {
    slideCount: paths.length,
    select(page: number) {
      const index = Math.max(0, Math.min(paths.length - 1, page - 1));
      if (current === index) return;
      gallery.children[current]?.removeAttribute('aria-current');
      current = index;
      const stage = area(document.createElement('div'));
      host.replaceChildren(stage);
      draw(index, stage);
      gallery.children[index].setAttribute('aria-current', 'true');
      const thumb = gallery.children[index] as HTMLElement;
      gallery.scrollTo({ left: thumb.offsetLeft - (gallery.clientWidth - thumb.offsetWidth) / 2 });
    },
  };
}
