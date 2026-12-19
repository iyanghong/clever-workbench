import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chmod, cp, copyFile, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { selectMode } from './environment.ts';

const root = path.resolve(import.meta.dirname, '../..');
const args = process.argv.slice(2);
let active;
let cancelled = false;
function cancel() {
  cancelled = true;
  active?.kill('SIGTERM');
}
process.once('SIGINT', cancel);
process.once('SIGTERM', cancel);

function run(program, argv, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, argv, { cwd: root, env, stdio: 'inherit' });
    active = child;
    child.on('error', reject);
    child.on('close', (code) => {
      if (active === child) active = undefined;
      resolve(code ?? 1);
    });
  });
}

async function docker(...argv) {
  if (cancelled) throw Error('已取消隔离测试。');
  const result = await run('docker', argv);
  if (result !== 0) throw Error('Docker ' + argv[0] + ' 失败，已停止隔离测试。');
}

async function isolated() {
  const endpoint =
    (!process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) ||
    execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
      encoding: 'utf8',
    }).trim();
  if (!/^(unix|npipe):\/\//.test(endpoint))
    throw Error('隔离测试仅使用本地 Docker，请检查 Docker 上下文。');
  const name = 'cwb-e2e-' + randomUUID();
  const temp = await mkdtemp(path.join(os.tmpdir(), 'cwb-e2e-'));
  const source = path.join(temp, 'source');
  const dependencies = path.join(temp, 'dependencies');
  const image = 'clever-workbench-e2e:local';
  let created = false;
  try {
    await mkdir(dependencies);
    for (const file of ['package.json', 'package-lock.json'])
      await copyFile(path.join(root, file), path.join(dependencies, file));
    console.log('正在准备隔离测试环境，首次运行需要下载 Linux 依赖。');
    await docker('build', '--file', 'scripts/e2e/Dockerfile', '--tag', image, dependencies);

    // No workspace mount, credentials, desktop sockets or inherited test environment.
    await mkdir(source);
    for (const item of [
      'build/icon.iconset/icon_128x128.png',
      'content/guidance',
      'docs/tools.md',
      'electron',
      'index.html',
      'marketplace',
      'playwright.config.ts',
      'scripts',
      'src',
      'tests',
      'tools',
      'tsconfig.json',
      'vite.config.ts',
    ]) {
      await cp(path.join(root, item), path.join(source, item), {
        recursive: true,
        filter: async (file) => {
          const entry = path.basename(file);
          if (entry.startsWith('.') || entry === 'node_modules') return false;
          const stat = await lstat(file);
          return stat.isDirectory() || stat.isFile();
        },
      });
    }
    // docker cp preserves the host UID. The unprivileged container user needs read
    // access to private fixture copies, without changing any repository permissions.
    for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
      await chmod(path.join(entry.parentPath, entry.name), entry.isDirectory() ? 0o755 : 0o644);
    }
    const forwarded = [];
    let destination = path.join(root, 'test-results');
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--output') destination = path.resolve(root, args[++i]);
      else if (args[i].startsWith('--output=')) destination = path.resolve(root, args[i].slice(9));
      else forwarded.push(args[i]);
    }

    await docker(
      'create',
      '--name',
      name,
      '--init',
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=512',
      '--cpus=2',
      '--memory=2304m',
      '--shm-size=512m',
      '--env=CWB_E2E_MODE=isolated',
      '--env=TZ=Asia/Shanghai',
      image,
      'sh',
      '-ec',
      'mkdir -p test-results && cp -R /tmp/project/. . && npm run build && ' +
        'exec dbus-run-session -- sh scripts/e2e/virtual.sh "$@"',
      'cwb-e2e',
      ...forwarded,
    );
    created = true;
    await docker('cp', source, name + ':/tmp/project');
    if (cancelled) throw Error('已取消隔离测试。');
    const result = await run('docker', ['start', '--attach', name]);
    if (!cancelled) {
      await mkdir(destination, { recursive: true });
      const output = await mkdtemp(path.join(destination, 'isolated-'));
      await docker('cp', name + ':/workbench/test-results/.', output);
      console.log('隔离测试输出保存在 ' + output);
    }
    return result;
  } finally {
    if (created) await run('docker', ['rm', '--force', name]).catch(() => {});
    await rm(temp, { recursive: true, force: true });
  }
}

try {
  const mode = selectMode(args, process.env);
  if (mode !== 'isolated') {
    if (args[0] === '--desktop') args.shift();
    process.exitCode = await run(
      process.execPath,
      [path.join(root, 'node_modules/@playwright/test/cli.js'), 'test', ...args],
      { ...process.env, CWB_E2E_MODE: mode },
    );
  } else process.exitCode = await isolated();
} catch (error) {
  console.error(
    error.code === 'ENOENT' && error.path === 'docker'
      ? '未找到 Docker，请先安装并启动隔离环境。'
      : error.message,
  );
  process.exitCode = 1;
}
