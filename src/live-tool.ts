import { useEffect, useRef, useSyncExternalStore } from 'react';
import { cleanContext, type ToolContext } from './agent-v2';
import type { ActionInput, ToolSDK } from './marketplace-types';
type Live = ToolContext & { apply?: (data: ActionInput) => void; draft?: (prompt: string) => void };
let active: Live | undefined;
const listeners = new Set<() => void>();
function update(next?: Live) {
  active = next;
  listeners.forEach((fn) => fn());
}
export function useLiveTool() {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    () => active,
  );
}
export function connectTool(
  toolId: string,
  title: string,
  apply?: Live['apply'],
  draft?: Live['draft'],
) {
  const token = { toolId, title, apply, draft };
  const publish = (data: ActionInput) => update({ ...token, data: cleanContext(data) });
  publish({});
  return {
    publish,
    close: () => {
      if (active?.apply === apply && active?.toolId === toolId) update();
    },
  };
}
export function useToolLink<T extends object>(
  id: string,
  title: string,
  data: T,
  apply: (value: Partial<T>) => void,
) {
  const cb = useRef(apply);
  cb.current = apply;
  const link = useRef<ReturnType<typeof connectTool> | null>(null);
  const sdk = (window as Window & { cwbTool?: ToolSDK }).cwbTool?.agent;
  useEffect(() => {
    const accept = (input: ActionInput) => cb.current(input as Partial<T>);
    if (sdk) return sdk.onApply(accept);
    const current = connectTool(id, title, accept);
    link.current = current;
    return current.close;
  }, [id, title, sdk]);
  const summary = JSON.stringify(data, (_, v) => (typeof v === 'string' ? v.slice(0, 420) : v));
  useEffect(() => {
    const value = JSON.parse(summary);
    if (sdk) void sdk.publish(value).catch(() => {});
    else link.current?.publish(value);
  }, [summary, sdk]);
}
