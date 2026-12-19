import { text, integer, object, utilityActions } from '../../src/action-schema.ts';
import { formatDateInput, describeCron, nextCronRuns } from './logic.ts';
export type Launch = { input?: string; cron?: string };
export const actions = utilityActions(
  'inspect',
  '时间与 Cron',
  '转换时间戳或日期，可同时按本地时区查看 Cron 接下来的五次执行时间。',
  {
    input: { ...text, maxLength: 128 },
    cron: { ...text, maxLength: 512 },
  },
  [],
  object(
    {
      iso: text,
      local: text,
      seconds: integer,
      milliseconds: integer,
      relative: text,
      description: text,
      runs: { type: 'array', items: text },
    },
    ['iso', 'local', 'seconds', 'milliseconds', 'relative'],
  ),
);
export default {
  inspect: ({ input = String(Date.now()), cron }: Launch) => {
    const date = formatDateInput(input);
    return cron === undefined
      ? date
      : {
          ...date,
          description: describeCron(cron),
          runs: nextCronRuns(cron, new Date(date.milliseconds)).map((run) => run.toISOString()),
        };
  },
};
