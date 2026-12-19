import { workerData, parentPort } from 'node:worker_threads';
import { computeBuiltin } from './actions';
import { validateActionData } from './validation';

// Only build-time functions run here. External packages run in Chromium.
try {
  const { action, input } = workerData;
  const value = computeBuiltin(action, input);
  validateActionData(value, action.outputSchema, '动作结果');
  parentPort!.postMessage({ value });
} catch (error) {
  parentPort!.postMessage({
    error: error instanceof Error ? error.message.slice(0, 300) : '内置动作运行失败。',
  });
}
