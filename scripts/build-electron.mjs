import { build } from 'esbuild';
import { writeKnowledgeNotices } from './knowledge-notices.mjs';
import { execFileSync } from 'node:child_process';
import { cp, copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// Copy raw documents; malformed or missing guidance must not become a build gate.
await rm('dist-electron/guidance', { recursive: true, force: true });
await mkdir('dist-electron/guidance', { recursive: true });
async function copyGuidance(relative = '') {
  const source = path.join('content/guidance', relative);
  const entries = await readdir(source, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const file = path.join(relative, entry.name);
    if (entry.isDirectory()) await copyGuidance(file);
    else if (entry.isFile() && entry.name.endsWith('.json')) {
      const target = path.join('dist-electron/guidance', file);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join('content/guidance', file), target).catch(() => {
        console.warn(`操作指引未能复制：${file}；应用仍可使用其他有效内容。`);
      });
    }
  }
}
await copyGuidance();
const officePreview = await build({
  metafile: true,
  entryPoints: ['electron/knowledge/office-preview.ts'],
  outfile: 'dist-electron/office-preview.js',
  platform: 'browser',
  bundle: true,
  format: 'iife',
  target: 'es2022',
  minify: true,
  supported: { 'inline-script': false },
});
const knowledgeWorker = await build({
  metafile: true,
  entryPoints: ['electron/knowledge/parse-worker.ts'],
  outfile: 'dist-electron/knowledge-worker.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
});
await writeKnowledgeNotices(officePreview, knowledgeWorker);
for (const file of ['pdf.mjs', 'pdf.worker.mjs'])
  await copyFile('node_modules/pdfjs-dist/legacy/build/' + file, 'dist-electron/' + file);
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
  await cp('node_modules/pdfjs-dist/' + dir, 'dist-electron/pdf-assets/' + dir, {
    recursive: true,
  });
}
await build({
  entryPoints: ['electron/ledger-import-worker.ts'],
  outfile: 'dist-electron/ledger-import-worker.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  sourcemap: true,
});
const { generateToolRegistries } = await import('./generate-tools.mjs');
const tools = await generateToolRegistries();
await rm(path.join('dist-electron', 'tools'), { recursive: true, force: true });
for (const tool of tools.filter((tool) => tool.worker)) {
  await build({
    entryPoints: [tool.worker],
    outfile: path.join('dist-electron', 'tools', tool.id, 'worker.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    sourcemap: true,
  });
}
await build({
  entryPoints: ['electron/main.ts'],
  outfile: 'dist-electron/main.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  external: ['electron', 'original-fs'],
  sourcemap: true,
});
await copyFile('scripts/macos-update-helper.sh', 'dist-electron/macos-update-helper.sh');
if (process.platform === 'darwin') {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'cwb-build-mac-unlock-'));
  try {
    const slices = ['arm64', 'x86_64'].map((arch) => {
      const output = path.join(temporary, arch);
      execFileSync(
        'xcrun',
        [
          '--sdk',
          'macosx',
          'swiftc',
          '-parse-as-library',
          '-O',
          '-target',
          `${arch}-apple-macos13.0`,
          'electron/native/mac-unlock.swift',
          '-o',
          output,
        ],
        { stdio: 'inherit' },
      );
      return output;
    });
    execFileSync('xcrun', [
      'lipo',
      '-create',
      ...slices,
      '-output',
      'dist-electron/cwb-mac-unlock',
    ]);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
await build({
  entryPoints: ['electron/preload.ts'],
  outfile: 'dist-electron/preload.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  external: ['electron'],
});

await build({
  entryPoints: ['electron/marketplace/browser/tool-sdk.ts'],
  outfile: 'dist-electron/tool-sdk.js',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
});

const { buildToolPackages } = await import('./build-tool-packages.mjs');
await buildToolPackages(tools);

await build({
  entryPoints: ['electron/marketplace/builtin-worker.ts'],
  outfile: 'dist-electron/builtin-actions.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
});

await copyFile('electron/marketplace/browser/runner.html', 'dist-electron/tool-runner.html');
await build({
  entryPoints: ['electron/marketplace/browser/runner-preload.ts'],
  outfile: 'dist-electron/runner-preload.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  external: ['electron'],
});

await build({
  entryPoints: ['electron/marketplace/markdown-worker.ts'],
  outfile: 'dist-electron/action-markdown.cjs',
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
});

await build({
  entryPoints: ['electron/agent/rag-worker.ts'],
  outfile: 'dist-electron/agent-rag-worker.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  sourcemap: true,
});
