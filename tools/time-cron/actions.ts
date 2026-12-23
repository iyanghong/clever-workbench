import { text, integer, object, utilityActions } from '../../src/action-schema.ts';
import { formatDateInput, describeCron, nextCronRuns } from './logic.ts';
export type Launch = { input?: string; cron?: string };
export const actions = utilityActions(
  'inspect',
  '时间与 Cron',
  '转换时间戳或日期（留空或传 "now" 表示当前时间），可同时按本地时区查看 Cron 接下来的五次执行时间。',
  {
    input: {
      ...text,
      maxLength: 128,
      description: '可选，时间戳或日期时间字符串；不传、留空或传 "now" 表示当前时间。',
    },
    cron: {
      ...text,
      maxLength: 512,
      description: '可选，5 段 Cron 表达式（分 时 日 月 周）。',
    },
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
  inspect: ({ input, cron }: Launch) => {
    const trimmed = input?.trim() ?? '';
    const resolvedInput = !trimmed || trimmed.toLowerCase() === 'now' ? String(Date.now()) : input!;
    const date = formatDateInput(resolvedInput);
    const trimmedCron = cron?.trim();
    return !trimmedCron
      ? date
      : {
          ...date,
          description: describeCron(trimmedCron),
          runs: nextCronRuns(trimmedCron, new Date(date.milliseconds)).map((run) =>
            run.toISOString(),
          ),
        };
  },
};
