import { ipcRenderer } from 'electron';

// This preload belongs to the trusted empty outer document only.
if (process.isMainFrame)
  ipcRenderer.on('run-action', (_event, { url, token, name, input }) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.referrerPolicy = 'no-referrer';
    const ready = (event: MessageEvent) => {
      if (
        event.source !== frame.contentWindow ||
        event.data?.type !== 'cwb-tool-ready' ||
        event.data.token !== token ||
        event.ports.length !== 1
      )
        return;
      window.removeEventListener('message', ready);
      const [port] = event.ports;
      let pending = 0;
      port.onmessage = async ({ data }) => {
        if (data?.type === 'result') {
          port.close();
          frame.remove();
          ipcRenderer.send('run-complete', token, data.value, data.error);
          return;
        }
        if (
          !Number.isSafeInteger(data?.id) ||
          typeof data.method !== 'string' ||
          !Array.isArray(data.args)
        )
          return;
        const { id } = data;
        if (pending >= 32) return port.postMessage({ id, error: '工具请求过多。' });
        pending++;
        try {
          const value = await ipcRenderer.invoke('run-call', token, data.method, data.args);
          port.postMessage({ id, value });
        } catch (error) {
          port.postMessage({ id, error: String(error).slice(0, 500) });
        } finally {
          pending--;
        }
      };
      port.postMessage({ type: 'start', name, input });
    };
    window.addEventListener('message', ready);
    frame.src = url;
    document.body.appendChild(frame);
  });
