import type { SourceSettings } from '../../src/marketplace-types';
import { limitedResponse } from './registry';
import { safePath } from './validation';

export class SourceError extends Error {}
export function sourceMessage(cause: unknown) {
  return cause instanceof SourceError
    ? cause.message
    : '无法读取工具源，请检查网络、地址、分支和访问权限。';
}
// Automatic mode keeps ordinary HTTPS and known forges Git-free. An explicit raw
// index and an explicit transport always take precedence over intranet detection.
export function usesGit(source: SourceSettings) {
  if (source.transport !== 'auto') return source.transport === 'git-cli';
  if (/^(?:ssh:|git@)/.test(source.repoUrl)) return true;
  const { hostname, protocol, pathname } = new URL(source.repoUrl);
  if (
    protocol !== 'https:' ||
    pathname.endsWith('/registry.json') ||
    hostname === 'github.com' ||
    /gitlab|gitea|forgejo|codeberg/.test(hostname)
  )
    return false;
  return (
    !hostname.includes('.') ||
    /\.(?:lan|local|internal|corp|intranet)$/.test(hostname) ||
    /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(hostname)
  );
}
const encode = (name: string) => name.split('/').map(encodeURIComponent).join('/');
export function rawLocations(source: SourceSettings, file: string) {
  const base = new URL(source.repoUrl),
    folder = base.pathname.replace(/\.git$/, '').replace(/\/$/, '');
  const ref = encodeURIComponent(source.branch),
    name = safePath([source.subdir, file].filter(Boolean).join('/'));
  const sub = encode(name);
  if (base.origin === 'https://github.com' && /^\/[\w.-]+\/[\w.-]+$/.test(folder))
    return [new URL('https://api.github.com/repos' + folder + '/contents/' + sub + '?ref=' + ref)];
  const gitlab = new URL(
    '/api/v4/projects/' +
      encodeURIComponent(decodeURIComponent(folder.slice(1))) +
      '/repository/files/' +
      encodeURIComponent(name) +
      '/raw?ref=' +
      ref,
    base,
  );
  const gitea = new URL('/api/v1/repos' + folder + '/raw/' + sub + '?ref=' + ref, base);
  const raw = new URL(base);
  raw.pathname = folder.replace(/\/registry\.json$/, '') + '/' + sub;
  if (base.hostname.includes('gitlab')) return [gitlab, raw];
  if (/gitea|forgejo|codeberg/.test(base.hostname)) return [gitea, raw];
  if (
    !folder ||
    folder.endsWith('/registry.json') ||
    base.protocol === 'http:' ||
    base.hostname === 'raw.githubusercontent.com'
  )
    return [raw];
  return [raw, gitlab, gitea];
}
function validateHop(next: URL, from: URL) {
  const loopback =
    from.protocol === 'http:' &&
    ['127.0.0.1', '[::1]'].includes(from.hostname) &&
    next.protocol === 'http:' &&
    ['127.0.0.1', '[::1]'].includes(next.hostname);
  if ((next.protocol !== 'https:' && !loopback) || next.username || next.password || next.hash)
    throw new SourceError('工具源重定向地址不安全。');
}
export async function directRead(
  request: typeof fetch,
  source: SourceSettings,
  file: string,
  limit: number,
  token: string | undefined,
  signal: AbortSignal,
) {
  const absolute = file.startsWith('https://');
  const locations = absolute ? [new URL(file)] : rawLocations(source, file);
  for (const location of locations) {
    let next = location,
      authorized = !absolute && !!token;
    for (let hop = 0; hop < 6; hop++) {
      const headers = new Headers();
      if (next.origin === 'https://api.github.com')
        headers.set('Accept', 'application/vnd.github.raw+json');
      if (authorized) headers.set('Authorization', 'Bearer ' + token);
      const response = await request(next.href, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'manual',
        headers,
        signal,
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const dest = response.headers.get('location');
        if (!dest) throw new SourceError('工具源的重定向缺少目标。');
        const url = new URL(dest, next);
        validateHop(url, next);
        if (url.origin !== next.origin) authorized = false;
        next = url;
        continue;
      }
      if (response.status === 404 && location !== locations.at(-1)) {
        await response.body?.cancel();
        break;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new SourceError(
          '工具源返回 HTTP ' + response.status + '，请核对仓库、分支、子目录和权限。',
        );
      }
      return limitedResponse(response, limit);
    }
  }
  throw new SourceError('工具源重定向过多，请检查地址。');
}
