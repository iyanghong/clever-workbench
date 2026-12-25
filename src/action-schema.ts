import type { ActionSchema, ToolAction } from './marketplace-types.ts';
export const text: ActionSchema = { type: 'string' };
export const flag: ActionSchema = { type: 'boolean' };
export const integer: ActionSchema = { type: 'integer' };
export function choice(...values: string[]): ActionSchema {
  return { type: 'string', enum: values };
}
export function object(
  properties: Record<string, ActionSchema>,
  required = Object.keys(properties),
): ActionSchema {
  return { type: 'object', properties, required, additionalProperties: false };
}
export const opened = object({ opened: flag });

// Both the native registry and the portable package use these exact declarations.
export function utilityActions(
  name: string,
  title: string,
  description: string,
  properties: Record<string, ActionSchema>,
  required: string[],
  outputSchema: ActionSchema,
): ToolAction[] {
  const labels: Record<string, string> = {
    left: '比较前的原文',
    right: '比较后的原文',
    mode: '比较格式',
    ignoreWhitespace: '忽略行内多余空白',
    operation: '处理方式',
    path: '查询路径',
    indent: '缩进空格数',
    direction: '转换方向',
    delimiter: '列分隔符',
    hasHeader: '首行是列名',
    options: '文本处理选项',
    cron: '五段 Cron 表达式',
    input: '待处理内容',
    prefix: '行前缀',
    suffix: '行后缀',
    columns: '列号，从 1 开始',
    pattern: '正则表达式',
    flags: '正则标记',
    replacement: '替换内容',
    separator: '拼接分隔符',
  };
  const inputs: Record<string, string> = {
    process: '{"id":1}',
    convert: 'id,name\n1,test',
    inspect: 'now',
    transform: 'a\na',
  };
  const values: Record<string, unknown> = {
    path: '$',
    columns: '1',
    flags: 'g',
    separator: ', ',
    hasHeader: true,
    ignoreWhitespace: false,
    options: {},
    cron: '',
    input: name === 'inspect' ? 'now' : '',
  };
  function annotate(props: Record<string, ActionSchema>): Record<string, ActionSchema> {
    return Object.fromEntries(
      Object.entries(props).map(([key, rule]) => {
        const def = rule.enum?.[0] ?? values[key] ?? (key === 'delimiter' ? ',' : '');
        const example =
          key === 'input'
            ? inputs[name]
            : key === 'cron'
              ? '0 9 * * *'
              : key === 'left'
                ? 'a=1'
                : key === 'right'
                  ? 'a=2'
                  : def;
        return [
          key,
          {
            ...rule,
            ...(rule.properties ? { properties: annotate(rule.properties) } : {}),
            description: rule.description ?? labels[key] ?? key,
            default: def,
            examples: [example ?? def],
          },
        ];
      }),
    );
  }
  properties = annotate(properties);
  const tags = [
    title,
    ...({
      process: ['JSON', '格式化'],
      convert: ['CSV', '表格'],
      inspect: ['时间戳', '定时'],
      transform: ['去重', '日志'],
      compare: ['差异', 'diff'],
    }[name] ?? []),
  ];
  return [
    {
      tags,
      agentHint: description + ' 直接返回结果，大段输入可传会话句柄。',
      name,
      title,
      description,
      mode: 'headless',
      effect: 'read',
      inputSchema: object(properties, required),
      outputSchema,
    },
    {
      name: 'open',
      tags,
      agentHint: '需要在工具页继续编辑时使用，用户确认后预填。',
      title: '打开' + title,
      description: '带参数打开工具并预填输入，保留用户手动执行的选择。',
      mode: 'ui',
      effect: 'read',
      inputSchema: object(properties, []),
      outputSchema: opened,
    },
  ];
}
