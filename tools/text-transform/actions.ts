import { choice, integer, text, object, utilityActions } from '../../src/action-schema.ts';
import {
  transformText,
  defaultTextOptions,
  type TextOperation,
  type TextOptions,
} from './logic.ts';
export type Launch = { input: string; operation?: TextOperation; options?: Partial<TextOptions> };
export const actions = utilityActions(
  'transform',
  '批量文本处理',
  '按行处理、去重、排序、提取或替换文本，返回文本与输入输出统计。',
  {
    input: text,
    operation: choice(
      'trim',
      'remove-empty',
      'dedupe',
      'sort-asc',
      'sort-desc',
      'prefix-suffix',
      'columns',
      'regex-extract',
      'regex-replace',
      'join',
    ),
    options: object(
      Object.fromEntries(
        Object.keys(defaultTextOptions).map((key) => [key, { ...text, maxLength: 4096 }]),
      ),
      [],
    ),
  },
  ['input'],
  object({
    text,
    inputLines: integer,
    outputLines: integer,
    inputCharacters: integer,
    outputCharacters: integer,
  }),
);
export default {
  transform: ({ input, operation = 'trim', options }: Launch) =>
    transformText(input, operation, { ...defaultTextOptions, ...options }),
};
