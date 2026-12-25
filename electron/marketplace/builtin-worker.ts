import { workerData, parentPort } from 'node:worker_threads';
import { computeBuiltin } from './actions';
import { validateActionData } from './validation';

// Only build-time functions run here. External packages run in Chromium.
async function run() {
  try {
    const { action, input } = workerData;
    const value = await computeBuiltin(action, input);
    validateActionData(value, action.outputSchema, '动作结果');
    parentPort!.postMessage({ value });
  } catch (error) {
    parentPort!.postMessage({
      error:
        workerData.action.providerId === 'zip-text'
          ? 'Git 查询失败，请核对仓库、分支、日期和提交。'
          : error instanceof Error
            ? error.message.slice(0, 300)
            : '内置动作运行失败。',
    });
  }
}
void run();
