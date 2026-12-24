import { randomUUID } from 'node:crypto';
import type { BrowserWindow } from 'electron';
import type { RasterResult } from '../../src/knowledge-types';
import type { Store } from '../store';

// Chromium's packaged PDF.js worker draws the page locally. Only the primary frame
// can respond to a pending, one-use request for the current generation.
export function rasterBridge(
  register: (channel: string, handler: (...args: any[]) => unknown) => void,
  store: Store,
  window: () => BrowserWindow,
) {
  const outstanding = new Map<string, (bytes?: Uint8Array) => void>();
  const waiting = new Map<string, () => void>();
  let ready = false;
  register('knowledge-raster-ready', () => {
    ready = true;
    for (const send of waiting.values()) send();
    waiting.clear();
  });
  register('knowledge-raster-result', ({ token, bytes }: RasterResult) => {
    const complete = outstanding.get(token);
    if (!complete) return;
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength > 12 * 1024 * 1024 ||
      !Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    )
      complete();
    else complete(bytes);
  });
  return (url: string, page: number, signal: AbortSignal) =>
    new Promise<Uint8Array>((resolve, reject) => {
      const token = randomUUID(),
        generation = store.generation;
      const end = (bytes?: Uint8Array) => {
        clearTimeout(timer);
        waiting.delete(token);
        outstanding.delete(token);
        signal.removeEventListener('abort', abort);
        if (bytes && generation === store.generation) resolve(bytes);
        else reject(Error('本机页面渲染已中止。'));
      };
      const abort = () => end();
      const timer = setTimeout(abort, 45000);
      outstanding.set(token, end);
      signal.addEventListener('abort', abort, { once: true });
      const send = () => {
        const target = window();
        if (!target || target.isDestroyed() || generation !== store.generation || signal.aborted) {
          abort();
          return;
        }
        target.webContents.send('knowledge-raster', generation, { token, url, page });
      };
      if (ready && window() && !window().isDestroyed()) send();
      else waiting.set(token, send);
    });
}
