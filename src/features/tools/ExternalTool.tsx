import { connectTool } from '../../live-tool';
import { useAgentLauncher } from '../agent/AgentLauncher';
import { useEffect, useRef, useState } from 'react';
import type { InstalledTool, ToolTheme } from '../../marketplace-types';

function readTheme(): ToolTheme {
  const root = document.documentElement,
    style = getComputedStyle(root),
    data = root.dataset;
  const variables = Object.fromEntries(
    [
      'bg',
      'panel',
      'surface',
      'text',
      'secondary',
      'muted',
      'line',
      'accent',
      'selected',
      'hover',
      'danger',
      'success',
    ].map((key) => [
      key,
      style.getPropertyValue('--' + key).trim() || style.getPropertyValue('--panel').trim(),
    ]),
  );
  return {
    theme: data.theme === 'dark' ? 'dark' : 'light',
    highContrast: data.highContrast === 'true',
    reduceMotion: data.reduceMotion === 'true',
    reduceTransparency: data.reduceTransparency === 'true',
    variables,
  };
}

export function ExternalTool({ tool, ticket }: { tool: InstalledTool; ticket?: string }) {
  const { launch } = useAgentLauncher();
  const draft = useRef(launch);
  draft.current = launch;
  const frame = useRef<HTMLIFrameElement>(null);
  const [error, setError] = useState(''),
    [ready, setReady] = useState(false);
  useEffect(() => {
    const sdk = window.desktop.toolSdk;
    let active = true,
      token = '',
      port: MessagePort | undefined,
      pending = 0;
    const link = connectTool(
      tool.id,
      tool.name,
      tool.sdkVersion === 2 ? (value) => port?.postMessage({ type: 'apply', value }) : undefined,
    );
    const sync = () => port?.postMessage({ type: 'theme', value: readTheme() });
    const observer = new MutationObserver(sync);
    const timeout = setTimeout(() => {
      if (active && !port) setError('工具未能启动，请返回目录后重新打开或安装。');
    }, 15000);
    function connect(event: MessageEvent) {
      if (
        !active ||
        !token ||
        port ||
        event.source !== frame.current?.contentWindow ||
        event.data?.type !== 'cwb-tool-ready' ||
        event.data.token !== token ||
        event.ports.length !== 1
      )
        return;
      port = event.ports[0];
      port.onmessage = async ({ data }) => {
        if (
          !active ||
          !Number.isSafeInteger(data?.id) ||
          typeof data.method !== 'string' ||
          !Array.isArray(data.args)
        )
          return;
        const { id } = data;
        if (pending >= 32) return port?.postMessage({ id, error: '请求过多，请稍后再试。' });
        pending++;
        try {
          let value: unknown;
          if (tool.sdkVersion === 2 && data.method === 'agent.publish') link.publish(data.args[0]);
          else if (tool.sdkVersion === 2 && data.method === 'agent.draft') {
            const prompt = data.args[0];
            if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 2000)
              throw Error('提问草稿无效。');
            await draft.current({ prompt });
          } else value = await sdk.call(token, data.method, data.args);
          if (active) port?.postMessage({ id, value });
        } catch (e) {
          if (active)
            port?.postMessage({
              id,
              error: String(e).replace(/^.*?Error invoking remote method '[^']+': Error: /, ''),
            });
        } finally {
          pending--;
        }
      };
      sync();
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [
          'data-theme',
          'data-high-contrast',
          'data-reduce-motion',
          'data-reduce-transparency',
          'style',
          'class',
        ],
      });
      setReady(true);
      clearTimeout(timeout);
    }
    window.addEventListener('message', connect);
    void sdk
      .open(tool.id, ticket)
      .then((session) => {
        if (!active || !frame.current) {
          void sdk.close(session.token).catch(() => {});
          return;
        }
        token = session.token;
        frame.current.src = session.url;
      })
      .catch(() => {
        if (active) setError('无法加载工具。请检查工具包或重新安装。');
      });
    return () => {
      active = false;
      link.close();
      clearTimeout(timeout);
      observer.disconnect();
      port?.close();
      window.removeEventListener('message', connect);
      if (token) void sdk.close(token).catch(() => {});
    };
  }, [tool.id, tool.packageHash, ticket]);
  return (
    <div className="tool-sandbox">
      {error ? (
        <p role="alert" className="tool-error">
          {error}
        </p>
      ) : (
        !ready && <p role="status">正在打开离线工具…</p>
      )}
      <iframe
        ref={frame}
        title={tool.name}
        sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer"
      />
    </div>
  );
}
