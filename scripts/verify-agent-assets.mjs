// Read-only check. Pass app.asar paths built from this dist-electron directory.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { extractFile } from '@electron/asar';
import { inspectToolPackage } from '../electron/marketplace/package.ts';
const archives = process.argv.slice(2);
assert(archives.length, '请提供 app.asar 文件路径。');
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const location = 'dist-electron/builtin-tool-packages';
const packages = readdirSync(location).filter((s) => s.endsWith('.cwbtool'));
assert(packages.length > 0, '未构建内置工具包。');
const resources = [
  'tool-sdk.js',
  'runner-preload.cjs',
  'tool-runner.html',
  'builtin-actions.cjs',
  'agent-rag-worker.cjs',
  'preload.cjs',
  'main.cjs',
].map((f) => 'dist-electron/' + f);
for (const file of packages) {
  const name = location + '/' + file;
  const { manifest } = await inspectToolPackage(readFileSync(name));
  assert.equal(manifest.id + '.cwbtool', file);
  assert.equal(manifest.sdkVersion, 2);
  assert(
    manifest.actions?.length && manifest.actions.every((a) => a.tags?.length && a.agentHint),
    file + ' 缺少动作说明。',
  );
  resources.push(name);
}
for (const file of archives) {
  const archive = path.resolve(file);
  for (const name of resources) {
    const bytes = extractFile(archive, name.split('/').join(path.sep));
    assert.equal(hash(bytes), hash(readFileSync(name)), name + ' 与当前构建不符。');
  }
  const bridge = path.join(path.dirname(archive), 'cwb-mcp-stdio.mjs');
  assert.equal(
    hash(readFileSync(bridge)),
    hash(readFileSync('scripts/cwb-mcp-stdio.mjs')),
    'stdio 桥接脚本不符。',
  );
  console.log(
    archive + ' 已核对 ' + packages.length + ' 个 SDK v2 工具包、主进程与沙箱资源、MCP 桥接。',
  );
}
