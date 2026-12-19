import { workerData, parentPort } from 'node:worker_threads';
import { loadMarkdown } from '../../src/shared/markdown';
try {
  const { content } = loadMarkdown(workerData.markdown);
  parentPort!.postMessage({ value: content });
} catch {
  parentPort!.postMessage({ error: '正文转换失败，请精简后再试。' });
}
