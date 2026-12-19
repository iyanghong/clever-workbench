import path from 'node:path';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import type { WebContents, Session } from 'electron';
import type { Caller } from './actions';
import type { InstalledTool } from '../../src/marketplace-types';
import { safePath } from './validation';
import { ToolRepository, readLimited, verifyInstalled } from './repository';
import { inspectToolPackage, sha256, utf8 } from './package';

export const toolScheme = 'workbench-tool';
const scheme = toolScheme + '://';
const actionsHost = '__cwb_actions_host__.html';
const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wav': 'audio/wav',
};
function headers(origin: string, type: string) {
  return {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Referrer-Policy': 'no-referrer',
    'X-DNS-Prefetch-Control': 'off',
    'Permissions-Policy':
      'camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), usb=(), serial=(), hid=(), display-capture=(), payment=()',
    'Content-Security-Policy': [
      "default-src 'none'",
      "connect-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "frame-src 'none'",
      'script-src ' + origin + " 'unsafe-inline'",
      'style-src ' + origin + " 'unsafe-inline'",
      'img-src ' + origin + ' data: blob:',
      'font-src ' + origin + ' data:',
      'media-src ' + origin + ' data: blob:',
      'worker-src ' + origin + ' blob:',
    ].join('; '),
  };
}
export function guardToolFrames(contents: WebContents) {
  contents.on('will-frame-navigate', (event) => {
    if (event.initiator?.url.startsWith(scheme) || event.frame?.url.startsWith(scheme))
      event.preventDefault();
  });
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
}
export function restrictToolRequests(session: Session) {
  session.webRequest.onBeforeRequest((details, respond) => {
    const source = details.frame?.url ?? '';
    const tool = source.startsWith(scheme);
    const allowed =
      details.url.startsWith('blob:') ||
      details.url.startsWith('data:') ||
      details.url.startsWith(scheme + new URL(tool ? source : 'about:blank').host + '/');
    respond({ cancel: tool && !allowed });
  });
  // Renderer pages use explicit native dialogs and controlled clipboard APIs.
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_web, _permission, callback) => callback(false));
}
export type ToolSession = {
  token: string;
  tool: InstalledTool;
  generation: string;
  url: string;
  origin: string;
  hashes: Map<string, string>;
  launch: unknown;
  caller?: Caller;
  lifetime: AbortController;
};
export class Sandbox {
  readonly sessions = new Map<string, ToolSession>();
  constructor(
    readonly repo: ToolRepository,
    private readonly resources: string,
    private headless = false,
  ) {}
  async open(id: string, launch: unknown = {}, caller?: Caller) {
    const tool = this.repo.get(id),
      generation = this.repo.store.generation;
    const pkg = await inspectToolPackage(await this.repo.packageBytes(id));
    verifyInstalled(tool, pkg);
    const hashes = new Map([...pkg.files].map(([file, bytes]) => [file, sha256(bytes)]));
    const token = randomUUID();
    const origin = scheme + id;
    const url =
      origin +
      '/' +
      (this.headless ? actionsHost : tool.entry).split('/').map(encodeURIComponent).join('/') +
      '?session=' +
      token;
    const session = {
      token,
      tool,
      generation,
      url,
      origin,
      hashes,
      launch,
      caller,
      lifetime: new AbortController(),
    };
    this.sessions.set(token, session);
    try {
      this.current(token);
    } catch (cause) {
      this.close(token);
      throw cause;
    }
    return { token, url };
  }
  current(token: string) {
    const session = this.sessions.get(token);
    if (
      !session ||
      session.generation !== this.repo.store.generation ||
      this.repo.get(session.tool.id).packageHash !== session.tool.packageHash
    )
      throw Error('工具会话已结束，请重新打开。');
    return session;
  }
  close(token: string) {
    this.sessions.get(token)?.lifetime.abort(Error('工具会话已结束。'));
    this.sessions.delete(token);
  }
  reset(id?: string) {
    for (const s of this.sessions.values()) if (!id || s.tool.id === id) this.close(s.token);
  }
  async respond(request: Request) {
    try {
      const url = new URL(request.url),
        id = url.hostname,
        file = decodeURIComponent(url.pathname.slice(1));
      if (
        url.protocol !== toolScheme + ':' ||
        url.port ||
        url.username ||
        url.password ||
        request.method !== 'GET'
      )
        throw Error();
      const token = url.searchParams.get('session');
      const session = this.current(
        token ?? [...this.sessions.values()].find((s) => s.tool.id === id)?.token ?? '',
      );
      const { tool, origin } = session;
      if (id !== tool.id) throw Error();
      if (file === '__cwb_sdk__.js')
        return new Response(await fs.readFile(path.join(this.resources, 'tool-sdk.js'), 'utf8'), {
          headers: headers(origin, mime['.js']),
        });
      const bootstrap = () => {
        if (token !== session.token) throw Error();
        const { name, version, sdkVersion, permissions } = tool;
        const init = Buffer.from(
          JSON.stringify({
            token,
            tool: { id, name, version, sdkVersion, permissions },
            launch: session.launch,
            actionsEntry: this.headless ? tool.actionsEntry : undefined,
          }),
        ).toString('base64');
        return (
          '<!doctype html><script data-init="' +
          init +
          '" src="' +
          origin +
          '/__cwb_sdk__.js"></script>'
        );
      };
      if (this.headless && file === actionsHost)
        return new Response(bootstrap(), { headers: headers(origin, mime['.html']) });
      if (file !== tool.entry && path.extname(file).toLowerCase() === '.html') throw Error();
      const hash = session.hashes.get(safePath(file));
      if (!hash) throw Error();
      const directory = this.repo.store.directory;
      let filename = directory;
      for (const part of ['tool-runtime', id, ...file.split('/')]) {
        filename = path.join(filename, part);
        if ((await fs.lstat(filename)).isSymbolicLink()) throw Error();
      }
      const root = await fs.realpath(path.join(directory, 'tool-runtime', id));
      if (!(await fs.realpath(filename)).startsWith(root + path.sep)) throw Error();
      const data = await readLimited(filename, 50 * 1024 ** 2);
      this.current(session.token);
      if (sha256(data) !== hash) throw Error();
      const type = mime[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
      if (file === tool.entry) {
        if (this.headless) throw Error();
        const html = bootstrap() + utf8(data).replace(/^\s*<!doctype html\s*>/i, '');
        return new Response(html, { headers: headers(origin, type) });
      }
      return new Response(new Uint8Array(data), { headers: headers(origin, type) });
    } catch {
      return new Response('工具资源不可用。', {
        status: 404,
        headers: headers(scheme + 'invalid', 'text/plain'),
      });
    }
  }
}
