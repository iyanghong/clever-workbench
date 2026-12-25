// This file is bundled for the opaque-origin tool frame. No preload or Node bindings.
import type {
  ToolInfo,
  ToolTheme,
  ToolSDK,
  ToolActionContext,
  ActionInput,
} from '../../../src/marketplace-types';

const script = document.currentScript as HTMLScriptElement;
const { token, tool, launch, actionsEntry } = JSON.parse(
  new TextDecoder().decode(Uint8Array.from(atob(script.dataset.init!), (s) => s.charCodeAt(0))),
) as {
  token: string;
  tool: ToolInfo;
  launch: Record<string, unknown>;
  actionsEntry?: string;
};
script.remove();
// CSP cannot by itself exclude peer connections. This bootstrap precedes all package scripts.
for (const name of [
  'RTCPeerConnection',
  'webkitRTCPeerConnection',
  'RTCDataChannel',
  'WebTransport',
]) {
  Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false });
}
// Avoid replacing the tool with Chromium's error page when an offline link is clicked.
// CSP, frame-navigation policy and request filtering enforce the actual boundary.
function keepPage(event: MouseEvent) {
  const link = event
    .composedPath()
    .find((node) => node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement);
  if (
    link instanceof Element &&
    link.hasAttribute('href') &&
    !link.getAttribute('href')?.startsWith('#')
  )
    event.preventDefault();
}
window.addEventListener('click', keepPage, true);
window.addEventListener('auxclick', keepPage, true);
const channel = new MessageChannel(),
  port = channel.port1;
let seq = 0;
const pending = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (reason: Error) => void }
>();
let theme: ToolTheme = {
  theme: 'light',
  highContrast: false,
  reduceMotion: false,
  reduceTransparency: false,
  variables: {},
};
const changes = new Set<(v: ToolTheme) => void>();
const launched = new Set<(v: ActionInput) => void>();
const applied = new Set<(input: ActionInput) => void>();
let initial = launch;
port.onmessage = ({ data }) => {
  if (data.type === 'start' && actionsEntry) {
    void execute(actionsEntry, data.name, data.input);
  } else if (data.type === 'theme') {
    theme = data.value;
    const root = document.documentElement;
    Object.assign(root.dataset, {
      cwbTheme: theme.theme,
      cwbContrast: String(theme.highContrast),
      cwbTransparency: theme.reduceTransparency ? 'reduce' : 'normal',
      cwbMotion: theme.reduceMotion ? 'reduce' : 'normal',
    });
    root.style.colorScheme = theme.theme;
    for (const [key, value] of Object.entries(theme.variables))
      root.style.setProperty('--cwb-' + key, value);
    changes.forEach((fn) => fn(theme));
  } else if (data.type === 'apply' && tool.sdkVersion === 2 && !actionsEntry) {
    initial = data.value;
    applied.forEach((fn) => fn(initial));
  } else if (data.type === 'launch') {
    initial = data.value;
    launched.forEach((fn) => fn(initial));
  } else {
    const request = pending.get(data.id);
    if (!request) return;
    pending.delete(data.id);
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data.value);
  }
};
function call<T>(method: string, ...args: unknown[]) {
  return new Promise<T>((resolve, reject) => {
    if (pending.size >= 32) throw Error('请稍后再试，工具请求过多。');
    const id = ++seq;
    port.postMessage({ id, method, args });
    pending.set(id, { resolve: (value) => resolve(value as T), reject });
  });
}
const sdk: ToolSDK = {
  ...(tool.sdkVersion === 2 && !actionsEntry
    ? {
        agent: {
          publish: (data: ActionInput) => call<void>('agent.publish', data),
          draft: (prompt: string) => call<void>('agent.draft', prompt),
          onApply: (fn: (input: ActionInput) => void) => {
            applied.add(fn);
            return () => {
              applied.delete(fn);
            };
          },
        },
      }
    : {}),
  tool,
  theme: {
    get: () => theme,
    onChange: (fn: (t: ToolTheme) => void) => {
      changes.add(fn);
      return () => changes.delete(fn);
    },
  },
  launch: {
    get: () => initial,
    onLaunch: (fn: (v: ActionInput) => void) => {
      launched.add(fn);
      queueMicrotask(() => {
        if (launched.has(fn)) fn(initial);
      });
      return () => launched.delete(fn);
    },
  },
  actions: {
    list: (filter = {}) => call('actions.list', filter),
    invoke: (id, input) => call('actions.invoke', id, input),
  },
  storage: {
    get: (key) => call('storage.get', key),
    set: (key, value) => call('storage.set', key, value),
    remove: (key) => call('storage.remove', key),
    clear: () => call('storage.clear'),
    keys: () => call('storage.keys'),
  },
  clipboard: {
    readText: () => call('clipboard.readText'),
    writeText: (text) => call('clipboard.writeText', text),
  },
  files: {
    openText: (options) => call('files.openText', options),
    openBinary: (options) => call('files.openBinary', options),
    saveText: (text, options) => call('files.saveText', text, options),
    saveBinary: (bytes, options) => call('files.saveBinary', bytes, options),
  },
};
async function execute(entry: string, name: string, input: unknown) {
  try {
    const module = await import(
      new URL('/' + entry.split('/').map(encodeURIComponent).join('/'), location.href).href
    );
    if (
      !module.default ||
      !Object.hasOwn(module.default, name) ||
      typeof module.default[name] !== 'function'
    )
      throw Error('工具未实现该动作。');
    const ctx: ToolActionContext = { tool, storage: sdk.storage, invoke: sdk.actions.invoke };
    const value = await module.default[name](input, ctx);
    port.postMessage({ type: 'result', value });
  } catch (e) {
    port.postMessage({
      type: 'result',
      error:
        (e instanceof Error ? e.message : '外部动作执行失败。').slice(0, 500) ||
        '外部动作执行失败。',
    });
  }
}
if (!actionsEntry)
  Object.defineProperty(window, 'cwbTool', { value: sdk, writable: false, configurable: false });
window.parent.postMessage({ type: 'cwb-tool-ready', token }, '*', [channel.port2]);
