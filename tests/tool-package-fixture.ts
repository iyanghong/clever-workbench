import * as yazl from 'yazl';
import { buffer } from 'node:stream/consumers';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const fixtureManifest = {
  schemaVersion: 1,
  id: 'demo-tool',
  name: '离线样例',
  version: '1.0.0',
  author: '开发者',
  description: '本地处理',
  sdkVersion: 1,
  entry: 'dist/index.html',
  permissions: ['storage'],
};

export async function fixtureZip(entries: [string, string | Buffer, number?][]) {
  const zip = new yazl.ZipFile();
  const bytes = buffer(zip.outputStream);
  for (const [file, data, mode] of entries) zip.addBuffer(Buffer.from(data), file, { mode });
  zip.end();
  return bytes;
}

export const toolFixture = (
  fields: Record<string, unknown> = {},
  html = '<h1>离线样例</h1>',
  extra: [string, string | Buffer, number?][] = [],
) =>
  fixtureZip([
    ['manifest.json', JSON.stringify({ ...fixtureManifest, ...fields })],
    ['dist/index.html', html],
    ...extra,
  ]);

export async function bareMarketplace(root: string) {
  const cwd = path.join(root, 'source'),
    bare = path.join(root, 'mirror.git');
  await fs.mkdir(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  git('init', '-b', 'main');
  // This disposable fixture must work without a host gitconfig or a developer identity.
  const config = path.join(cwd, '.git', 'config');
  git('config', '--file', config, 'user.name', '工具广场测试数据');
  git('config', '--file', config, 'user.email', 'marketplace@example.invalid');
  await fs.cp('marketplace', path.join(cwd, 'catalog'), { recursive: true });
  git('add', 'catalog');
  git('commit', '-m', '建立隔离的广场测试样例');
  git('clone', '--bare', '--no-local', cwd, bare);
  return pathToFileURL(bare).href;
}
