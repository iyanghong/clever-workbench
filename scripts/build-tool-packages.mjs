import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectToolPackage, makeZip } from '../electron/marketplace/package.ts';

export async function buildToolPackages(tools) {
  const root = path.resolve(import.meta.dirname, '..');
  const out = path.join(root, 'dist-electron/builtin-tool-packages');
  await fs.rm(out, { recursive: true, force: true });
  await fs.mkdir(out, { recursive: true });
  const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const css = await fs.readFile(path.join(root, 'src/features/tools/utility.css'), 'utf8');
  const base = await fs.readFile(path.join(root, 'scripts/tool-shell.css'), 'utf8');
  for (const tool of tools.filter((t) => !t.controller)) {
    const result = await build({
      stdin: {
        loader: 'tsx',
        resolveDir: root,
        contents: `
    import {createRoot} from 'react-dom/client';
    import {ConfigProvider,theme} from 'antd';
    import zhCN from 'antd/locale/zh_CN';
    import Tool from ${JSON.stringify(tool.renderer)};
    const sdk=window.cwbTool,root=createRoot(document.getElementById('tool'));
    function render(value){
      root.render(<ConfigProvider locale={zhCN} button={{autoInsertSpace:false}}
          theme={{algorithm:value.theme==='dark'?theme.darkAlgorithm:theme.defaultAlgorithm,
            token:{fontSize:13,borderRadius:7,motion:false,colorBorder:value.highContrast?value.variables.text:value.variables.line}}}>
        <Tool launch={sdk.launch.get()} registerFlush={()=>()=>{}}/>
      </ConfigProvider>);
    }
    render(sdk.theme.get());sdk.theme.onChange(render);
   `,
      },
      define: {
        'window.desktop.copyText': 'window.cwbTool.clipboard.writeText',
        'process.env.NODE_ENV': '"production"',
      },
      bundle: true,
      minify: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      jsx: 'automatic',
      write: false,
    });
    const script = result.outputFiles[0];
    if (script.text.includes('window.desktop')) throw Error(tool.id + ' 包含未适配的工作台接口。');
    const manifest = {
      schemaVersion: 1,
      sdkVersion: tool.actions ? 2 : 1,
      ...(tool.actions ? { minAppVersion: '0.1.53' } : {}),
      id: tool.id,
      name: tool.title,
      version,
      author: 'Clever Workbench',
      description: tool.description,
      icon: tool.icon,
      entry: 'dist/index.html',
      permissions: script.text.includes('clipboard.writeText') ? ['clipboard'] : [],
    };
    let handlers;
    if (tool.actions) {
      const { actions } = await import(pathToFileURL(tool.actions).href);
      manifest.actions = actions;
      manifest.actionsEntry = 'dist/actions.js';
      handlers = await build({
        entryPoints: [tool.actions],
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        bundle: true,
        write: false,
        minify: true,
      });
    }
    const files = new Map([
      ['manifest.json', Buffer.from(JSON.stringify(manifest))],
      [
        'dist/index.html',
        Buffer.from(
          '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="./tool.css"></head><body><div id="tool"></div><script src="./tool.js"></script></body></html>',
        ),
      ],
      ['dist/tool.css', Buffer.from(base + '\n' + css)],
      ['dist/tool.js', Buffer.from(script.contents)],
    ]);
    if (handlers) files.set(manifest.actionsEntry, Buffer.from(handlers.outputFiles[0].contents));
    const bytes = await makeZip(files);
    await inspectToolPackage(bytes, version);
    await fs.writeFile(path.join(out, tool.id + '.cwbtool'), bytes);
  }
}
