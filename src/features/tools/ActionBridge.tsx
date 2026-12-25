import { useEffect, useRef, useState } from 'react';
import { Button } from 'antd';
import './action-confirm.css';
import type { ActionMessage, ActionDestination } from '../../marketplace-types';
import type { Route } from '../../app/modules';
import { Dialog } from '../../shared/Dialog';
import { openDialogSelector } from '../../shared/modal-state';

type Prompt = Extract<ActionMessage, { kind: 'confirm' }>;
type Props = {
  route: Route;
  navigate: (
    route: ActionDestination | Route,
    guidance: boolean,
    current: () => boolean,
  ) => Promise<{ ok: boolean; message?: string }>;
};
export function ActionBridge({ route, navigate }: Props) {
  const routeRef = useRef(route);
  routeRef.current = route;
  const [prompt, setPrompt] = useState<Prompt>();
  const active = useRef('');
  const answer = (token: string, approved: boolean, error?: string) => {
    if (active.current !== token) return;
    active.current = '';
    setPrompt(undefined);
    void window.desktop.actions.respond(token, approved, error).catch(() => {});
  };
  useEffect(() => {
    let observer: MutationObserver | undefined;
    const unsubscribe = window.desktop.actions.onRequest((message) => {
      const { token } = message;
      if (message.kind === 'cancel') {
        if (active.current === token) {
          observer?.disconnect();
          active.current = '';
          setPrompt(undefined);
        }
        return;
      }
      const current = routeRef.current;
      if (message.kind === 'refresh') {
        if (current.module === message.module || current.module === 'home') {
          const nextRoute =
            current.module === message.module && message.objectId
              ? { ...current, objectId: message.objectId }
              : current;
          void navigate(nextRoute, false, () => routeRef.current === current);
        }
        return;
      }
      active.current = token;
      if (message.kind === 'confirm' && message.mcp && document.querySelector(openDialogSelector)) {
        observer?.disconnect();
        observer = new MutationObserver(() => {
          if (active.current !== token || document.querySelector(openDialogSelector)) return;
          observer?.disconnect();
          setPrompt(message);
        });
        observer.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['open', 'data-workbench-dialog'],
        });
        return;
      }
      if (document.querySelector(openDialogSelector)) {
        answer(token, false, '请先完成当前弹窗中的操作。');
        return;
      }
      if (message.kind === 'confirm') {
        setPrompt(message);
        return;
      }
      void navigate(
        message.destination,
        false,
        () => active.current === token && current === routeRef.current,
      ).then((result) => answer(token, result.ok, result.message));
    });
    return () => {
      active.current = '';
      observer?.disconnect();
      unsubscribe();
    };
  }, [navigate]);
  if (!prompt) return null;
  return (
    <Dialog
      title={(prompt.mcp ? '来自本机 MCP 客户端 · ' : '') + '确认' + prompt.title}
      className="modal action-confirm"
      exclusive
      onClose={() => answer(prompt.token, false)}
    >
      <p>以下调用将写入工作台。请核对来源和内容。</p>
      <p className="action-chain">{prompt.chain.join(' → ')}</p>
      <dl>
        <dt>标题</dt>
        <dd>{prompt.subject}</dd>
        {prompt.system && (
          <>
            <dt>所属系统</dt>
            <dd>{prompt.system}</dd>
          </>
        )}
        {prompt.markdown && (
          <>
            <dt>正文</dt>
            <dd>
              <pre>{prompt.markdown}</pre>
            </dd>
          </>
        )}
      </dl>
      <div className="modal-actions">
        <Button onClick={() => answer(prompt.token, false)}>拒绝</Button>
        <Button type="primary" onClick={() => answer(prompt.token, true)}>
          {prompt.mcp ? '确认执行' : '确认创建'}
        </Button>
      </div>
    </Dialog>
  );
}
