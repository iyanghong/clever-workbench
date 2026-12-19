import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  childFilename,
  inspectToolPackage,
  makeZip,
  packageLimit,
  utf8,
} from '../electron/marketplace/package.ts';
import { safePath, toolId } from '../electron/marketplace/validation.ts';
import {
  registryEntry,
  readRegistry,
  verifyDownload,
  limitedResponse,
  registryLimit,
} from '../electron/marketplace/registry.ts';

const [mode, dir] = process.argv.slice(2);
const root = path.resolve(dir ?? path.join(import.meta.dirname, '../marketplace'));

async function local(name, limit) {
  let file = root;
  for (const part of safePath(name).split('/')) {
    file = path.join(file, part);
    if ((await fs.lstat(file)).isSymbolicLink()) throw Error('不允许符号链接 ' + name);
  }
  const info = await fs.stat(file);
  if (!info.isFile() || info.size > limit) throw Error('文件无效或体积超限 ' + name);
  return fs.readFile(file);
}
async function optional(name) {
  try {
    return JSON.parse(utf8(await local(name, registryLimit)));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}
async function write(name, bytes) {
  const file = path.join(root, safePath(name));
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, bytes, { flag: 'wx' });
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
async function pack(id, previous) {
  const prefix = 'tools/' + toolId(id) + '/';
  const files = new Map([['manifest.json', await local(prefix + 'manifest.json', 512 * 1024)]]);
  let remaining = 50 * 1024 ** 2;
  async function add(folder) {
    const directory = path.join(root, prefix, folder);
    if (!(await fs.lstat(directory)).isDirectory()) throw Error('请提供已构建的 dist 目录。');
    for (const name of (await fs.readdir(directory)).sort()) {
      if (name === '.DS_Store') continue;
      const asset = safePath(folder + '/' + name);
      const info = await fs.lstat(path.join(directory, name));
      if (info.isDirectory()) await add(asset);
      else {
        if (files.size >= 500) throw Error('工具文件数量超限。');
        const data = await local(prefix + asset, remaining);
        remaining -= data.length;
        files.set(asset, data);
      }
    }
  }
  await add('dist');
  // Optional common styles are copied into each archive for offline use.
  try {
    const css = await local('shared/tool.css', remaining);
    files.set('shared/tool.css', css);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Different Node versions can deflate identical inputs differently. Preserve the
  // indexed bytes only when the entire published package and every source file match.
  if (previous && previous.package === childFilename(id, previous.version)) {
    const existing = await local(previous.package, packageLimit)
      .then((bytes) => verifyDownload(previous, bytes))
      .catch(() => undefined);
    if (existing && isDeepStrictEqual(existing.files, files))
      return { pkg: existing, reused: true };
  }
  const pkg = await inspectToolPackage(await makeZip(files));
  if (pkg.manifest.id !== id) throw Error('目录名须与工具 ID 一致 ' + id);
  return { pkg, reused: false };
}
async function build() {
  const meta = await optional('marketplace.json'),
    previous = await optional('registry.json');
  const now = new Date().toISOString(),
    tools = [];
  const packages = path.join(root, 'packages');
  await fs.mkdir(packages, { recursive: true });
  if (!(await fs.lstat(packages)).isDirectory()) throw Error('产物目录无效。');
  for (const id of (await fs.readdir(path.join(root, 'tools'))).sort()) {
    if (id.startsWith('.')) continue;
    const old = previous.tools?.find((t) => t.id === id);
    const { pkg, reused } = await pack(id, old);
    const tool = registryEntry(
      pkg,
      old?.sha256 === pkg.hash ? old.updatedAt : now,
      meta.changelog?.[id] ?? '',
    );
    if (!reused) await write(tool.package, pkg.bytes);
    tools.push(tool);
  }
  const result = {
    schemaVersion: 1,
    name: meta.name ?? '工具广场',
    description: meta.description ?? '可离线安装的工具',
    updatedAt: previous.updatedAt ?? now,
    tools,
  };
  if (JSON.stringify(previous) !== JSON.stringify(result)) result.updatedAt = now;
  const data = Buffer.from(JSON.stringify(result, null, 2) + '\n');
  readRegistry(data);
  await write('registry.json', data);
}
async function check() {
  const registry = readRegistry(await local('registry.json', registryLimit));
  for (const tool of registry.tools) {
    const bytes = tool.package.startsWith('https://')
      ? await limitedResponse(
          await fetch(tool.package, { redirect: 'error', signal: AbortSignal.timeout(30000) }),
          tool.size,
        )
      : await local(tool.package, tool.size);
    await verifyDownload(tool, bytes);
    console.log(
      tool.id + ' v' + tool.version + ' · ' + tool.size + ' 字节 · SHA-256 ' + tool.sha256,
    );
  }
  console.log('已校验 ' + registry.tools.length + ' 个工具。');
}
try {
  if (mode === 'build') await build();
  else if (mode !== 'check') throw Error('用法：node scripts/marketplace.mjs build|check [目录]');
  await check();
} catch (error) {
  console.error('工具广场处理失败。' + error.message);
  process.exitCode = 1;
}
