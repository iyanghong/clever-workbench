import { parentPort, workerData } from 'node:worker_threads';
import {
  buildAllChunks,
  rankHybridCandidates,
  rankHybridResults,
  type IndexSourceItem,
} from './rag-core';

type WorkerTask =
  | { op: 'chunk'; items: IndexSourceItem[] }
  | { op: 'rank'; params: Parameters<typeof rankHybridResults>[0] }
  | { op: 'rank-candidates'; params: Parameters<typeof rankHybridCandidates>[0] };

const task = workerData as WorkerTask;
try {
  if (task.op === 'chunk') {
    parentPort?.postMessage({ value: buildAllChunks(task.items) });
  } else if (task.op === 'rank') {
    parentPort?.postMessage({ value: rankHybridResults(task.params) });
  } else if (task.op === 'rank-candidates') {
    parentPort?.postMessage({ value: rankHybridCandidates(task.params) });
  } else {
    parentPort?.postMessage({ error: '未知索引任务类型。' });
  }
} catch (cause) {
  parentPort?.postMessage({
    error: cause instanceof Error ? cause.message : '索引计算失败。',
  });
}
