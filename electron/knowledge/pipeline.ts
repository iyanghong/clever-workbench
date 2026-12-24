import { Worker } from 'node:worker_threads';
import type { ParseJob } from './parse';
import { extraction, type Extraction } from './parse-text';

// One worker keeps the queue bounded. A malformed, slow or over-budget file cannot pin following jobs.
export class ParseWorker {
  private worker?: Worker;
  private idle?: ReturnType<typeof setTimeout>;
  private abort?: () => void;
  constructor(private script?: string) {}
  async run(job: ParseJob): Promise<Extraction> {
    if (!this.script) {
      const { parseFile } = await import('./parse');
      return parseFile(job);
    }
    clearTimeout(this.idle);
    const worker = (this.worker ??= new Worker(this.script, {
      resourceLimits: { maxOldGenerationSizeMb: 384 },
    }));
    return new Promise((resolve) => {
      const failed = () => {
        finish(
          extraction([], { status: 'failed', error: '解析超时或超出资源上限，请拆分文件后重试。' }),
        );
        this.close();
      };
      const finish = (data: Extraction) => {
        clearTimeout(timer);
        this.abort = undefined;
        worker.off('message', finish);
        worker.off('error', failed);
        worker.off('exit', failed);
        this.idle = setTimeout(() => this.close(), 15000).unref();
        resolve(data);
      };
      const timer = setTimeout(failed, 60000);
      this.abort = failed;
      worker.once('message', finish);
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.postMessage(job);
    });
  }
  close() {
    clearTimeout(this.idle);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) void worker.terminate();
    this.abort?.();
  }
}
