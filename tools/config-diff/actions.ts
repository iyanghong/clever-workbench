import { choice, flag, integer, object, text, utilityActions } from '../../src/action-schema.ts';
import { compareConfigurations, type DiffMode } from './logic.ts';

export type Launch = { left: string; right: string; mode?: DiffMode; ignoreWhitespace?: boolean };
export const actions = utilityActions(
  'compare',
  '配置对比',
  '比较文本、JSON 或环境变量，返回逐行差异与统计。',
  {
    left: text,
    right: text,
    mode: choice('text', 'json', 'env'),
    ignoreWhitespace: flag,
  },
  ['left', 'right'],
  object({
    rows: { type: 'array', items: { type: 'object' } },
    added: integer,
    removed: integer,
    same: integer,
  }),
);
export default {
  compare: ({ left, right, mode = 'text', ignoreWhitespace }: Launch) =>
    compareConfigurations(left, right, mode, ignoreWhitespace),
};
