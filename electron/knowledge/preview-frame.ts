import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const previewScheme = 'workbench-preview';

// Opaque origin, only the shipped renderer can run. The document cannot import code, navigate,
// connect to other origins, or see desktop IPC. File bytes arrive over a private MessagePort.
export async function previewFrame(request: Request, dist: string) {
  if (request.url !== previewScheme + '://office/view') return new Response(null, { status: 404 });
  const nonce = randomBytes(24).toString('base64');
  const script = await readFile(path.join(dist, 'office-preview.js'), 'utf8');
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:#e4e7ea;color:#18202b;font:14px system-ui}
    #viewport{display:flex;justify-content:center;min-width:fit-content}
    #document{background:white}a{pointer-events:none}.docx-wrapper{padding:16px!important}
    #document>div{max-width:none}*{scrollbar-width:thin}
    nav{display:flex;gap:10px;overflow:auto;padding:12px 8px}
    nav button{position:relative;border:2px solid #ccc;width:100px;height:58px;cursor:pointer;flex:none;overflow:hidden;background:white;padding:0;border-radius:4px}
    nav button[aria-current]{border-color:#096ad9}nav button:focus-visible{outline:2px solid #096ad9}
    .mini{pointer-events:none;width:960px;height:540px;zoom:.1;position:absolute;top:0;left:0}
    </style></head><body><div id="viewport"><div id="document"></div></div><script nonce="${nonce}">${script}</script></body></html>`,
    {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; connect-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts`,
      },
    },
  );
}
