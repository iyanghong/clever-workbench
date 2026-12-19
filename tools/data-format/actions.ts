import { choice, integer, text, utilityActions } from '../../src/action-schema.ts';
import { processJson, type JsonOperation } from './logic.ts';
export type Launch = { input: string; operation?: JsonOperation; path?: string; indent?: number };
export const actions = utilityActions(
  'process',
  '数据格式助手',
  '格式化、压缩、排序、查询或转义 JSON 文本，返回处理后的字符串。',
  {
    input: text,
    operation: choice('format', 'minify', 'sort', 'query', 'escape', 'unescape'),
    path: text,
    indent: { ...integer, enum: [2, 4] },
  },
  ['input'],
  text,
);
export default {
  process: ({ input, operation = 'format', path, indent }: Launch) =>
    processJson(input, operation, path, indent),
};
