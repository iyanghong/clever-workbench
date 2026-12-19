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
  return [
    {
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
      title: '打开' + title,
      description: '带参数打开工具并预填输入，保留用户手动执行的选择。',
      mode: 'ui',
      effect: 'read',
      inputSchema: object(properties, []),
      outputSchema: opened,
    },
  ];
}
