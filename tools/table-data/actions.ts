import { choice, integer, flag, text, object, utilityActions } from '../../src/action-schema.ts';
import { convertTable, type TableDirection, type Delimiter } from './logic.ts';
export type Launch = {
  input: string;
  direction?: TableDirection;
  delimiter?: Delimiter | 'auto';
  hasHeader?: boolean;
};
export const actions = utilityActions(
  'convert',
  '表格数据转换',
  'CSV 与 JSON 数组双向转换，返回文本和行列数。',
  {
    input: text,
    direction: choice('csv-json', 'json-csv'),
    delimiter: choice('auto', ',', '\t', ';'),
    hasHeader: flag,
  },
  ['input'],
  object({ text, rows: integer, columns: integer }),
);
export default {
  convert: ({ input, direction = 'csv-json', delimiter, hasHeader }: Launch) =>
    convertTable(input, direction, delimiter, hasHeader),
};
