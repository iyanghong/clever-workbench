import { Worker } from 'node:worker_threads';
import fs from 'node:fs/promises';
import type { ToolProgress } from '../../src/tool-types';

export class ToolCancelledError extends Error {
  constructor(message = '操作已取消。') {
    super(message);
    this.name = 'ToolCancelledError';
  }
}

/** A worker lives for one operation. Only small progress records and results cross this boundary. */
export function runToolWorker<T>(
  filename: string,
  work: unknown,
  report: (value: ToolProgress) => void,
  signal?: AbortSignal,
) {
  if (signal?.aborted) return Promise.reject(new ToolCancelledError());
  return new Promise<T>((resolve, reject) => {
    const worker = new Worker(filename, { workerData: work });
    let result: T,
      received = false,
      cancelled = false,
      failure: Error | undefined;
    const owned = new Set<string>();
    const onAbort = () => {
      cancelled = true;
      void worker.terminate();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', (message) => {
      if (cancelled) return;
      if (message.type === 'progress') report(message.progress);
      else if (message.type === 'result') {
        result = message.result;
        received = true;
      } else if (message.type === 'error') failure = new Error(message.error);
      else if (message.type === 'owned' && typeof message.filename === 'string')
        owned.add(message.filename);
    });
    worker.once('error', (error) => {
      if (!cancelled) failure = error instanceof Error ? error : new Error(String(error));
    });
    worker.once('exit', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (!cancelled && !failure && code === 0 && received) {
        resolve(result!);
        return;
      }
      const reason = cancelled
        ? new ToolCancelledError()
        : (failure ?? new Error('工具处理进程意外退出，已清理本次未完成输出，请重试。'));
      void Promise.all(
        [...owned].map((file) => fs.rm(file, { recursive: true, force: true })),
      ).then(
        () => reject(reason),
        () =>
          reject(
            cancelled
              ? new ToolCancelledError('操作已取消，但部分临时文件未能清理，请检查输出位置。')
              : new Error(
                  `${failure?.message ?? '工具处理进程意外退出。'} 本次临时文件未能全部清理，请检查输出位置。`,
                ),
          ),
      );
    });
  });
}
