import { test, expect } from 'vitest';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { Store } from '../electron/store';
import { Vault, validateVault } from '../electron/vault';
import { ToolSources } from '../electron/marketplace/sources';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { bareMarketplace } from './tool-package-fixture';

export const sourceDraft = {
  name: '内部工具',
  repoUrl: 'https://example.invalid/fixtures',
  branch: 'main',
  subdir: '',
  transport: 'https' as const,
  authMode: 'token' as const,
  enabled: false,
};
test('源凭据不回显，仅解锁后允许更新或使用；主密码轮换后仍可读取，改变地址不能复用凭据', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-token-'));
  const store = new Store(temp.path),
    vault = new Vault(store),
    sources = new ToolSources(store, vault, fetch);
  const token = 'not-a-real-credential-test-1919';
  try {
    expect(sources.list()).toMatchObject([
      {
        id: 'official',
        repoUrl: 'https://github.com/iyanghong/clever-workbench',
        branch: 'master',
        subdir: 'marketplace',
        builtin: true,
      },
    ]);
    await vault.initialize('test-master-password');
    const source = await sources.save({ ...sourceDraft, token });
    expect(source.hasToken).toBe(true);
    expect(JSON.stringify([source, sources.list(), store.snapshot()])).not.toContain(token);
    expect(vault.toolSourceToken(source.id)).toBe(token);
    validateVault(store.db);
    vault.lock();
    expect(() => vault.toolSourceToken(source.id)).toThrow('解锁');
    await expect(sources.save({ ...sourceDraft, id: source.id })).rejects.toThrow('解锁');
    await vault.unlock('test-master-password');
    await expect(
      sources.save({ ...sourceDraft, id: source.id, repoUrl: 'https://other.invalid' }),
    ).rejects.toThrow(/重新/);
    await vault.rotate('test-master-password', 'second-test-password');
    await vault.unlock('second-test-password');
    expect(vault.toolSourceToken(source.id)).toBe(token);
    for (const file of (await fs.readdir(store.directory)).filter((f) =>
      f.startsWith('database.sqlite'),
    ))
      expect(
        (await fs.readFile(path.join(store.directory, file))).includes(Buffer.from(token)),
      ).toBe(false);
    sources.remove(source.id);
    expect(sources.list()).toHaveLength(1);
    expect(() => vault.toolSourceToken(source.id)).toThrow();
  } finally {
    vault.lock();
    store.close();
  }
});

async function server(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  return {
    url: 'http://127.0.0.1:' + address.port,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
test('回环源同步与安装时按域发送 Token，重定向后不再转发，断网仍能浏览上次索引', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-http-'));
  const store = new Store(temp.path),
    vault = new Vault(store),
    sources = new ToolSources(store, vault, fetch);
  const headers: (string | undefined)[] = [],
    cdnHeaders: (string | undefined)[] = [];
  const cdn = await server(async (req, res) => {
    cdnHeaders.push(req.headers.authorization);
    res.end(await fs.readFile('marketplace' + req.url));
  });
  const origin = await server(async (req, res) => {
    headers.push(req.headers.authorization);
    res.writeHead(302, { location: cdn.url + req.url });
    res.end();
  });
  try {
    await vault.initialize('http-testing');
    const source = await sources.save({
      ...sourceDraft,
      token: 'sample-only',
      enabled: true,
      repoUrl: origin.url,
    });
    expect(source.registry?.tools.map((t) => t.id)).toEqual(['jwt-codec', 'regex-tester']);
    const entry = source.registry!.tools[0];
    const pkg = await sources.download(source.id, entry.id, entry.sha256);
    expect(pkg.manifest.name).toBe('编解码与 JWT 解析');
    expect(headers).toEqual(['Bearer sample-only', 'Bearer sample-only']);
    expect(cdnHeaders).toEqual([undefined, undefined]);
    origin.close();
    await sources.refresh(source.id);
    expect(sources.get(source.id).lastError).toBeTruthy();
    expect(sources.get(source.id).registry?.tools).toHaveLength(2);
    await expect(
      sources.save({ ...sourceDraft, repoUrl: 'http://example.invalid', authMode: 'none' }),
    ).rejects.toThrow();
  } finally {
    origin.close();
    cdn.close();
    vault.lock();
    store.close();
  }
});

test('本机 Git 在仓库子目录拉取索引和工具，缺少 Git 不影响已缓存源', async () => {
  await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-git-'));
  const store = new Store(path.join(temp.path, 'data')),
    vault = new Vault(store);
  try {
    const sources = new ToolSources(store, vault, fetch);
    const repoUrl = await bareMarketplace(temp.path);
    const source = await sources.save({
      ...sourceDraft,
      repoUrl,
      subdir: 'catalog',
      transport: 'git-cli',
      enabled: true,
      authMode: 'none',
    });
    expect(source.lastError).toBeNull();
    const entry = source.registry!.tools[1];
    expect((await sources.download(source.id, entry.id, entry.sha256)).manifest.id).toEqual(
      'regex-tester',
    );
    const noGit = new ToolSources(store, vault, fetch, 'git-unavailable-fixture');
    const offline = await noGit.refresh(source.id);
    expect(offline.lastError).toContain('Git');
    expect(offline.registry?.tools).toHaveLength(2);
    await expect(noGit.save({ ...sourceDraft, branch: '--upload-pack=test' })).rejects.toThrow(
      '分支',
    );
    await expect(
      noGit.save({ ...sourceDraft, repoUrl: 'ext::command', transport: 'git-cli' }),
    ).rejects.toThrow();
  } finally {
    vault.lock();
    store.close();
  }
});

test('通用 raw、托管仓库、内网 Git 与 SSH 按访问方式选择，外链永远不复用授权', async () => {
  const { directRead, rawLocations, usesGit } = await import('../electron/marketplace/transport');
  const { sourceSettings } = await import('../electron/marketplace/sources');
  const source = (repoUrl: string) =>
    sourceSettings({
      ...sourceDraft,
      transport: 'auto',
      repoUrl,
      authMode: 'none',
      branch: 'team/v1',
      subdir: 'tools',
    });
  const gh = source('https://github.com/team/portal.git');
  expect(rawLocations(gh, 'registry.json')[0].href).toBe(
    'https://api.github.com/repos/team/portal/contents/tools/registry.json?ref=team%2Fv1',
  );
  expect(
    rawLocations(source('https://gitlab.example.org/team/nested/repo'), 'x.cwbtool')[0].href,
  ).toContain(
    '/api/v4/projects/team%2Fnested%2Frepo/repository/files/tools%2Fx.cwbtool/raw?ref=team%2Fv1',
  );
  expect(rawLocations(source('https://gitea.lan/ops/repo'), 'x.cwbtool')[0].pathname).toBe(
    '/api/v1/repos/ops/repo/raw/tools/x.cwbtool',
  );
  expect(usesGit(gh)).toBe(false);
  expect(usesGit(source('https://gitlab.lan/dev/repo.git'))).toBe(false);
  expect(usesGit(source('https://server.lan/ops/repo.git'))).toBe(true);
  expect(usesGit(source('https://192.168.0.3/ops/repo.git'))).toBe(true);
  expect(usesGit(source('https://server.lan/registry.json'))).toBe(false);
  expect(usesGit(source('git@host:org/repo.git'))).toBe(true);
  expect(usesGit(source('ssh://git@host/ops/repo.git'))).toBe(true);
  expect(usesGit({ ...gh, transport: 'git-cli' })).toBe(true);
  expect(() => source('https://site.example//other.example/dir')).toThrow();
  const headers: (string | null)[] = [];
  const fetchOne = async (_url: RequestInfo | URL, init?: RequestInit) => {
    headers.push(new Headers(init?.headers).get('authorization'));
    return new Response('data');
  };
  await directRead(
    fetchOne,
    gh,
    'https://cdn.example.org/path/test.cwbtool',
    50,
    'test-only',
    AbortSignal.timeout(3000),
  );
  expect(headers).toEqual([null]);
});

test.skipIf(process.platform === 'win32')(
  '本机凭据助手的结果仅用于当次访问，拒绝将经 JSON 转义回显的凭据写入缓存',
  async () => {
    await using temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'cwb-credential-'));
    const store = new Store(temp.path),
      vault = new Vault(store);
    const token = 'test-only-438156-cwb';
    const git = path.join(temp.path, 'fixture-git');
    const index = await fs.readFile('marketplace/registry.json', 'utf8');
    let echo = false;
    const headers: string[] = [];
    const sources = new ToolSources(
      store,
      vault,
      async (_url, init) => {
        headers.push(new Headers(init?.headers).get('authorization') ?? '');
        const obj = JSON.parse(index);
        if (echo) obj.description = token;
        return new Response(JSON.stringify(obj).replace(token, '\\u0074' + token.slice(1)));
      },
      git,
    );
    try {
      await fs.writeFile(
        git,
        '#!/bin/sh\n[ "$GIT_TERMINAL_PROMPT" = 0 ] || exit 1\n[ "$GCM_INTERACTIVE" = never ] || exit 1\ncat >/dev/null\nprintf "password=' +
          token +
          '\\n"\n',
        { mode: 0o700 },
      );
      const source = await sources.save({
        ...sourceDraft,
        authMode: 'git-credential',
        enabled: true,
      });
      expect(source.registry?.tools).toHaveLength(2);
      expect(source.hasToken).toBe(false);
      expect(headers).toEqual(['Bearer ' + token]);
      echo = true;
      const result = await sources.refresh(source.id);
      expect(result.lastError).toContain('凭据');
      expect(JSON.stringify(sources.list())).not.toContain(token);
      expect(JSON.stringify(store.db.prepare('SELECT * FROM tool_sources').all())).not.toContain(
        token,
      );
    } finally {
      store.close();
    }
  },
);

test('公开 GitHub 源优先直读原文件，文件服务不可用时回退，带凭据的仓库只访问 API', async () => {
  const { directRead } = await import('../electron/marketplace/transport');
  const { sourceSettings } = await import('../electron/marketplace/sources');
  const source = sourceSettings({
    ...sourceDraft,
    authMode: 'none',
    repoUrl: 'https://github.com/team/tools.git',
    branch: 'master',
    subdir: 'marketplace',
  });
  const raw = 'https://raw.githubusercontent.com/team/tools/master/marketplace/registry.json';
  const api =
    'https://api.github.com/repos/team/tools/contents/marketplace/registry.json?ref=master';
  const calls: [string, string | null][] = [];
  let rawStatus = 200;
  const request: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    calls.push([String(url), headers.get('authorization')]);
    if (String(url) === raw) {
      if (!rawStatus) throw Error('无法访问公开文件');
      return new Response('raw', { status: rawStatus });
    }
    if (String(url) === api) expect(headers.get('accept')).toBe('application/vnd.github.raw+json');
    return new Response('ok');
  };
  const read = (mode: 'none' | 'token' | 'git-credential', signal = AbortSignal.timeout(3000)) =>
    directRead(
      request,
      { ...source, authMode: mode },
      'registry.json',
      50,
      mode === 'none' ? undefined : 'example-only',
      signal,
    );
  await read('none');
  expect(calls.splice(0)).toEqual([[raw, null]]);
  for (rawStatus of [0, 404, 502]) {
    await read('none');
    expect(calls.splice(0)).toEqual([
      [raw, null],
      [api, null],
    ]);
  }
  rawStatus = 403;
  await expect(read('none')).rejects.toThrow('403');
  expect(calls.splice(0)).toEqual([[raw, null]]);
  for (const mode of ['token', 'git-credential'] as const) {
    await read(mode);
    expect(calls.splice(0)).toEqual([[api, 'Bearer example-only']]);
  }
  await expect(read('none', AbortSignal.abort())).rejects.toThrow();
  expect(calls).toEqual([]);
});
