// 由 scripts/generate-tools.mjs 生成，请勿手动修改。
import handlers0, { actions as actions0 } from '../../tools/config-diff/actions.ts';
import handlers1, { actions as actions1 } from '../../tools/data-format/actions.ts';
import handlers2, { actions as actions2 } from '../../tools/table-data/actions.ts';
import handlers3, { actions as actions3 } from '../../tools/text-transform/actions.ts';
import handlers4, { actions as actions4 } from '../../tools/time-cron/actions.ts';
import handlers5, { actions as actions5 } from '../../tools/zip-text/actions.ts';
export const builtinActions = [
  { id: 'config-diff', actions: actions0, handlers: handlers0 },
  { id: 'data-format', actions: actions1, handlers: handlers1 },
  { id: 'table-data', actions: actions2, handlers: handlers2 },
  { id: 'text-transform', actions: actions3, handlers: handlers3 },
  { id: 'time-cron', actions: actions4, handlers: handlers4 },
  { id: 'zip-text', actions: actions5, handlers: handlers5 },
];
