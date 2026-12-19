import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { SourceSettings } from '../../src/marketplace-types';
import { ownedDirectory } from './repository';
import { SourceError } from './transport';
import { safePath } from './validation';

type GitRun = {
  cwd: string;
  executable: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  max?: number;
};
function git(args: string[], opts: GitRun) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_|^GCM_|^SSH_ASKPASS/i.test(key)),
  );
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(
      opts.executable,
      ['-c', 'credential.interactive=false', ...args],
      {
        encoding: 'buffer',
        windowsHide: true,
        timeout: 20000,
        signal: opts.signal,
        maxBuffer: opts.max ?? 65536,
        cwd: opts.cwd,
        env: {
          ...env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never',
          GIT_ASKPASS: '',
          SSH_ASKPASS: '',
          SSH_ASKPASS_REQUIRE: 'never',
          GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=12',
          GIT_LITERAL_PATHSPECS: '1',
          ...opts.env,
        },
      },
      (error, stdout) => {
        if (error)
          return reject(
            new SourceError(
              error.code === 'ENOENT'
                ? '未找到本机 Git，请安装 Git 或改用 HTTPS 直连。'
                : '本机 Git 拉取失败，请检查仓库、分支和非交互访问权限。',
            ),
          );
        resolve(stdout);
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.stdin);
  });
}

export async function credential(url: URL, opts: GitRun) {
  const data = await git(['credential', 'fill'], {
    ...opts,
    stdin: 'protocol=https\nhost=' + url.host + '\npath=' + url.pathname.slice(1) + '\n\n',
    max: 32768,
  });
  try {
    const password = data
      .toString()
      .split(/\r?\n/)
      .find((line) => line.startsWith('password='))
      ?.slice(9);
    if (!password || !/^[!-~]{1,8192}$/.test(password))
      throw new SourceError('未能通过本机 Git 凭据助手获取访问权限。');
    return password;
  } finally {
    data.fill(0);
  }
}

export async function gitRead(
  source: SourceSettings,
  id: string,
  file: string,
  limit: number,
  token: string | undefined,
  opts: GitRun,
) {
  const cache = await ownedDirectory(path.join(opts.cwd, 'tool-source-cache'));
  const cwd = await fs.mkdtemp(path.join(cache, safePath(id) + '-'));
  const env: NodeJS.ProcessEnv = {
    GIT_ALLOW_PROTOCOL: source.repoUrl.startsWith('file:')
      ? 'file'
      : source.repoUrl.startsWith('https:')
        ? 'https'
        : 'ssh',
    GIT_LFS_SKIP_SMUDGE: '1',
  };
  if (token) {
    // Keep credentials out of argv, the remote URL, and the checkout's local config.
    Object.assign(env, {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.' + source.repoUrl + '.extraHeader',
      GIT_CONFIG_VALUE_0: 'Authorization: Bearer ' + token,
    });
  }
  const config = [
    '-c',
    'core.hooksPath=' + path.join(cwd, 'no-hooks'),
    '-c',
    'http.followRedirects=false',
    '-c',
    'submodule.recurse=false',
  ];
  if (source.authMode !== 'git-credential') config.push('-c', 'credential.helper=');
  const run = (args: string[], max?: number) =>
    git([...config, ...args], { ...opts, cwd, env, max });
  try {
    const clone = [
      'clone',
      '--quiet',
      '--no-checkout',
      '--no-local',
      '--single-branch',
      '--no-recurse-submodules',
      '--depth=1',
      '--branch',
      source.branch,
    ];
    let folder = 'sparse';
    try {
      await run([...clone, '--sparse', '--filter=blob:none', '--', source.repoUrl, folder]);
    } catch (error) {
      if (
        opts.signal.aborted ||
        (error instanceof SourceError && error.message.startsWith('未找到'))
      )
        throw error;
      folder = 'shallow';
      await run([...clone, '--', source.repoUrl, folder]);
    }
    // Read exactly the requested blob. No checkout filters, executable files or links are run.
    const asset = safePath([source.subdir, file].filter(Boolean).join('/'));
    const result = (await run(['-C', folder, 'ls-tree', '-z', 'HEAD', '--', asset])).toString();
    const match = /^100(?:644|755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/.exec(result);
    if (!match || match[2] !== asset)
      throw new SourceError('Git 源未找到指定的普通文件，请核对子目录。');
    const data = await run(['-C', folder, 'cat-file', 'blob', match[1]], limit + 1);
    if (data.length > limit) throw new SourceError('工具源文件大小超限。');
    return data;
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
