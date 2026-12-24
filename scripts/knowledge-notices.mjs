import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Build from bundled inputs, including nested dependencies with different versions.
// The PDF modules are copied directly and therefore do not appear in esbuild metadata.
export async function writeKnowledgeNotices(...bundles) {
  const directories = new Set(['node_modules/pdfjs-dist']);
  for (const { metafile } of bundles) {
    for (const output of Object.values(metafile.outputs)) {
      for (const [name, stats] of Object.entries(output.inputs)) {
        if (!stats.bytesInOutput) continue;
        const root = name.replaceAll('\\', '/').match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1];
        if (root) directories.add(root);
      }
    }
  }
  const seen = new Set();
  const notices = [
    'Clever Workbench · 知识库离线解析与预览组件',
    'PDF 字体、字符映射和解码资源的许可说明随对应文件保存在 pdf-assets 目录。',
  ];
  for (const dir of [...directories].sort()) {
    const read = (name) => readFile(path.join(dir, name), 'utf8');
    const pkg = JSON.parse(await read('package.json'));
    const id = pkg.name + '@' + pkg.version;
    if (seen.has(id)) continue;
    seen.add(id);
    const authors = typeof pkg.author === 'string' ? pkg.author : pkg.author?.name;
    const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type;
    notices.push(['='.repeat(72), id, license, authors].filter(Boolean).join('\n'));
    const entries = await readdir(dir, { withFileTypes: true });
    const files = entries
      .filter(
        (entry) => entry.isFile() && /^(?:licen[cs]e|notice|copying)(?:\.|$)/i.test(entry.name),
      )
      .map((entry) => entry.name);
    for (const file of files.sort()) notices.push((await read(file)).trim());
    if (pkg.name === 'pptx-preview') {
      // npm metadata and the author's source distribution terms differ.
      const terms = (await read('README.md')).split(/^# 关于授权\s*$/m)[1]?.split(/^# /m)[0];
      if (!terms?.trim()) throw Error('请核对 pptx-preview 包的授权说明。');
      notices.push(terms.trim());
    }
  }
  await writeFile('dist-electron/knowledge-notices.txt', notices.join('\n\n') + '\n');
}
