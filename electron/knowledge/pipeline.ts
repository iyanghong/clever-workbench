import { Worker } from 'node:worker_threads';
import type { ParseJob } from './parse';
import { extraction, type Extraction } from './parse-text';

// One worker keeps the queue bounded. A malformed, slow or over-budget file cannot pin following jobs.
export class ParseWorker {
  private worker?: Worker;
  private idle?: ReturnType<typeof setTimeout>;
  private abort?: () => void;
  private terminating = new Set<Promise<unknown>>();
  constructor(private script?: string) {}
  async run(job: ParseJob): Promise<Extraction> {
    if (!this.script) {
      const { parseFile } = await import('./parse');
      return parseFile(job);
    }
    clearTimeout(this.idle);
    this.idle = undefined;
    const worker = (this.worker ??= new Worker(this.script, {
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    }));
    return new Promise((resolve) => {
      let settled = false;
      const finish = (data: Extraction, scheduleIdle = true) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.abort = undefined;
        worker.off('message', onMessage);
        worker.off('error', failed);
        worker.off('exit', failed);
        if (scheduleIdle && this.worker === worker)
          this.idle = setTimeout(() => void this.close(), 15000).unref();
        resolve(data);
      };
      const onMessage = (data: Extraction) => finish(data, true);
      const failed = () => {
        finish(
          extraction([], { status: 'failed', error: '解析超时或超出资源上限，请拆分文件后重试。' }),
          false,
        );
        void this.close();
      };
      const timer = setTimeout(failed, 60000);
      timer.unref?.();
      this.abort = () => finish(extraction([], { status: 'failed', error: '解析已停止。' }), false);
      worker.once('message', onMessage);
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.postMessage(job);
    });
  }
  close(): Promise<void> {
    clearTimeout(this.idle);
    this.idle = undefined;
    const worker = this.worker;
    this.worker = undefined;
    if (worker) {
      const done = worker.terminate().catch(() => {});
      this.terminating.add(done);
      void done.finally(() => this.terminating.delete(done));
    }
    const abort = this.abort;
    this.abort = undefined;
    abort?.();
    if (!this.terminating.size) return Promise.resolve();
    return Promise.allSettled([...this.terminating]).then(() => {});
  }
}
