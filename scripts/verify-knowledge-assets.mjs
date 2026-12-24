// Read-only packaging check. Pass one or more macOS/Windows app.asar paths.
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { extractFile, listPackage } from '@electron/asar';

const archives = process.argv.slice(2);
assert(archives.length, '请传入一个或多个 app.asar 路径。');
const config = JSON.parse(readFileSync('package.json', 'utf8'));
assert.equal(config.build.npmRebuild, false, '知识库不能依赖原生扩展重建。');
for (const file of archives) {
  const archive = path.resolve(file);
  const entries = listPackage(archive).map((s) => s.replaceAll('\\', '/').replace(/^\//, ''));
  assert(!entries.some((name) => name.endsWith('.node')), '应用归档含原生 Node 扩展。');
  const required = [
    'dist-electron/main.cjs',
    'dist-electron/preload.cjs',
    'dist-electron/knowledge-worker.cjs',
    'dist-electron/office-preview.js',
    'dist-electron/knowledge-notices.txt',
    'dist-electron/agent-rag-worker.cjs',
    'dist-electron/ledger-import-worker.cjs',
    'dist-electron/pdf.mjs',
    'dist-electron/pdf.worker.mjs',
    'dist-electron/pdf-assets/cmaps/Adobe-GB1-UCS2.bcmap',
    'dist-electron/pdf-assets/standard_fonts/LiberationSans-Regular.ttf',
    'dist-electron/pdf-assets/wasm/openjpeg.wasm',
    'dist-electron/pdf-assets/iccs/CGATS001Compat-v2-micro.icc',
    'dist-electron/guidance/features/knowledge-agent.json',
    'dist-electron/guidance/features/knowledge-files.json',
    'dist/index.html',
  ];
  const get = (name) => extractFile(archive, name.split('/').join(path.sep));
  const worker = entries.find((name) => /^dist\/assets\/pdf\.worker\.min-[^/]+\.mjs$/.test(name));
  const viewer = entries.find((name) => /^dist\/assets\/PdfPreview-[^/]+\.js$/.test(name));
  assert(worker && viewer, '缺少渲染端 PDF 预览或对应的本机 Worker。');
  assert(get(viewer).includes(path.basename(worker)), 'PDF 预览没有引用打包的本机 Worker。');
  required.push(worker, viewer);
  for (const name of required) {
    assert(entries.includes(name), name + ' 未打包。');
    const bytes = get(name);
    assert(bytes.length && bytes.equals(readFileSync(name)), name + ' 与当前生产构建不符。');
  }
  const notices = get('dist-electron/knowledge-notices.txt').toString('utf8');
  for (const name of [
    'pdfjs-dist',
    'docx-preview',
    'pptx-preview',
    'jszip',
    'iconv-lite',
    'exceljs',
  ]) {
    const pkg = JSON.parse(readFileSync('node_modules/' + name + '/package.json', 'utf8'));
    assert(notices.includes(name + '@' + pkg.version), name + ' 未列明打包版本。');
  }
  assert(notices.includes('自用商用均可'), '请复核幻灯片预览包的发布说明。');
  assert.equal(JSON.parse(get('package.json').toString()).version, config.version);
  console.log(
    archive,
    '通过。',
    required.length,
    '项离线资源与当前生产构建一致，无原生 Node 扩展。',
  );
}
