import { Worker } from 'node:worker_threads';
import path from 'node:path';
import type { JSONContent } from '@tiptap/core';
import type { ActionContext, ExecuteAction } from './actions';

function runWorker<T>(file: string, workerData: unknown, ctx: ActionContext): Promise<T> {
  return new Promise((resolve, reject) => {
    ctx.check();
    const worker = new Worker(file, {
      workerData,
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let done = false;
    const finish = (error?: Error, value?: T) => {
      if (done) return;
      done = true;
      ctx.signal.removeEventListener('abort', abort);
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(error);
      else resolve(value!);
    };
    const abort = () => finish(ctx.signal.reason);
    const timer = setTimeout(() => finish(Error('处理超时，请缩小输入范围。')), 10000);
    ctx.signal.addEventListener('abort', abort, { once: true });
    worker.once('message', (result) =>
      finish(result.error ? Error(result.error) : undefined, result.value),
    );
    worker.once('error', () => finish(Error('处理失败，请缩小输入范围。')));
    worker.once('exit', () => finish(Error('处理已停止。')));
  });
}
export function builtinRunner(resources: string): ExecuteAction {
  return (action, input, ctx) =>
    runWorker(path.join(resources, 'builtin-actions.cjs'), { action, input }, ctx);
}
export function markdownParser(resources: string) {
  return (markdown: string, ctx: ActionContext) =>
    runWorker<JSONContent>(path.join(resources, 'action-markdown.cjs'), { markdown }, ctx);
}
