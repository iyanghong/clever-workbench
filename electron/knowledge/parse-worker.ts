import { parentPort } from 'node:worker_threads';
import { parseFile, type ParseJob } from './parse';

parentPort!.on('message', async (job: ParseJob) => {
  const result = await parseFile(job, __dirname);
  parentPort!.postMessage(result);
});
