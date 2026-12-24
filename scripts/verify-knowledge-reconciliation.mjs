// Run after npm run build. All file operations stay in a new temporary library.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';

const workerFile = path.resolve('dist-electron/knowledge-worker.cjs');
assert(fs.existsSync(workerFile), '请先运行 npm run build 生成知识库解析 Worker。');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cwb-knowledge-verify-'));
const data = path.join(root, 'data');
const folder = path.join(root, '知识空间');
process.env.CLEVER_WORKBENCH_DATA_DIR = data;
const counts = { files: 1000, directories: 25, renamed: 40, modified: 8, missing: 2 };
const results = { ...counts };
const remaining = counts.files - counts.missing;
const relative = (i) => `目录${i % counts.directories}/文件-${i}.${i % 2 ? 'md' : 'txt'}`;
const original = (i) => path.join(folder, relative(i));
const moved = (i) => '归档/转存-' + path.posix.basename(relative(i));
async function measure(name, operation) {
  const start = performance.now();
  const value = await operation();
  results[name] = Math.round(performance.now() - start);
  return value;
}
function parseTimes(store) {
  return new Map(
    store
      .snapshot()
      .documents.filter((doc) => !doc.missingAt)
      .map((doc) => {
        const parsed = store.knowledge.parsed(doc.id);
        assert.equal(parsed?.status, 'ready', doc.relativePath);
        return [doc.id, parsed.parsedAt];
      }),
  );
}
let store;
try {
  const outfile = path.join(root, 'store.cjs');
  await build({
    entryPoints: ['electron/store.ts'],
    platform: 'node',
    bundle: true,
    external: ['electron', 'pdfjs-dist', 'pdfjs-dist/*'],
    outfile,
  });
  const { Store } = createRequire(import.meta.url)(outfile);
  const open = () => new Store(data, { defaultSpace: folder, workerFile });
  store = open();
  for (let i = 0; i < counts.files; i++) {
    fs.mkdirSync(path.dirname(original(i)), { recursive: true });
    fs.writeFileSync(original(i), `# 工作台示例\n\nSyntheticContent 设备编号-${i}-end`);
  }
  fs.mkdirSync(path.join(folder, '.git'));
  fs.writeFileSync(path.join(folder, '.git', 'ignored.md'), 'SyntheticContent');
  fs.writeFileSync(path.join(folder, '~$临时.docx'), 'ignore');
  await measure('initialScanMs', () => store.knowledge.refresh());
  await measure('initialParseMs', () => store.knowledge.parsePending());
  const before = new Map(store.snapshot().documents.map((d) => [d.relativePath, d.id]));
  assert.equal(before.size, counts.files);
  const parsed = parseTimes(store);
  assert.equal(parsed.size, counts.files);
  const first = await measure('singleSearchMs', () => store.searchDocuments('设备编号-32-end'));
  assert.deepEqual(first, [before.get(relative(32))]);

  fs.mkdirSync(path.join(folder, '归档'));
  let next = 0;
  for (let i = 0; i < counts.renamed; i++, next++) {
    fs.renameSync(original(next), path.join(folder, moved(next)));
  }
  for (let i = 0; i < counts.modified; i++, next++) {
    fs.appendFileSync(original(next), '\n存量改写');
  }
  for (let i = 0; i < counts.missing; i++, next++) fs.unlinkSync(original(next));
  await measure('reconcileAndParseMs', async () => {
    await store.knowledge.refresh();
    await store.knowledge.parsePending();
  });
  const records = store.snapshot().documents;
  assert.equal(records.length, counts.files);
  assert.equal(records.filter((doc) => doc.missingAt).length, counts.missing);
  for (let i = 0; i < counts.renamed; i++) {
    assert.equal(records.find((d) => d.relativePath === moved(i))?.id, before.get(relative(i)));
  }
  const after = parseTimes(store);
  results.reusedCache = [...after].filter(([id, time]) => time === parsed.get(id)).length;
  assert.equal(results.reusedCache, remaining - counts.modified);
  assert.equal(store.searchDocuments('存量改写').length, counts.modified);

  // Remove only the derived index in this disposable generation. Check FTS5
  // directly because a successful fallback scan alone would not prove recovery.
  const cache = path.join(store.knowledge.storage, 'agent-local.sqlite');
  store.close();
  const db = new DatabaseSync(cache);
  try {
    db.exec('DROP TABLE document_text_fts');
  } finally {
    db.close();
  }
  await measure('reopenAndRebuildFtsMs', () => {
    store = open();
    void store.knowledge.cache;
  });
  await measure('restartScanMs', () => store.knowledge.refresh());
  const index = new DatabaseSync(cache, { readOnly: true });
  try {
    results.ftsHitsAfterRebuild = index
      .prepare('SELECT count(*) AS n FROM document_text_fts WHERE document_text_fts MATCH ?')
      .get('syntheticcontent').n;
    assert.equal(results.ftsHitsAfterRebuild, remaining);
  } finally {
    index.close();
  }
  assert.deepEqual(parseTimes(store), after);
  assert.equal(store.searchDocuments('SyntheticContent').length, remaining);
  assert.equal(store.searchDocuments('存量改写').length, counts.modified);
  console.log(JSON.stringify(results));
} finally {
  store?.close();
  fs.rmSync(root, { recursive: true, force: true });
}
