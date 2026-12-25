export type ModelCapabilities = {
  vision: boolean;
  thinking: boolean;
  effort: 'auto' | 'low' | 'medium' | 'high';
  cache: boolean;
};
export type ModelOverrides = Record<string, Partial<ModelCapabilities>>;
export function capabilitiesFor(model: string, overrides?: ModelOverrides): ModelCapabilities {
  return {
    vision:
      /gpt-(4o|4\.1|5|4-turbo)|o[134](?:-|$)|claude-(?:3|sonnet|opus|haiku)|gemini|llava|vision|[-_]vl\b|gemma3/i.test(
        model,
      ),
    thinking: true,
    effort: 'auto',
    cache: /claude|gpt-|^o[134]/i.test(model),
    ...(Object.hasOwn(overrides ?? {}, model) ? overrides?.[model] : {}),
  };
}
export type SlashCommand = {
  trigger: string;
  name: string;
  template: string;
  scope?: string;
  tools?: string;
};
export const builtins: SlashCommand[] = [
  {
    trigger: '/audit',
    name: '知识库体检',
    template: '检查授权的知识库，列出资料缺口、重复内容和待处理项。',
  },
  {
    trigger: '/capture',
    name: '沉淀为笔记',
    template: '根据本次对话整理可复用的笔记，标明出处并申请新建。',
  },
  {
    trigger: '/review',
    name: '工作回顾',
    template: '查询本周工作任务，按系统总结完成、进行中和风险。',
  },
  {
    trigger: '/diff',
    name: '配置或文档对比',
    template: '使用配置对比工具比较指定内容，列出重要差异与影响。',
  },
  {
    trigger: '/ledger-draft',
    name: '整理台账候选',
    template: '从指定资料提取非凭据台账候选，整理为一个系统的导入校对草稿。',
  },
];
export type PortablePolicy = {
  helper: { providerId: string; model: string } | null;
  actionGrants: Record<string, 'read' | 'write'>;
  commands: SlashCommand[];
  mcp: { port: number; write: boolean };
};
export const defaults: PortablePolicy = {
  helper: null,
  actionGrants: {},
  commands: [],
  mcp: { port: 37621, write: false },
};
export type Question = {
  title: string;
  type: 'single_select' | 'multi_select' | 'text' | 'textarea';
  required?: boolean;
  input?: 'text' | 'number' | 'date';
  suggestions?: string[];
  options?: { label: string; description?: string; recommended?: boolean }[];
};
export type Clarification = {
  id: string;
  questions: Question[];
  status: 'pending' | 'skipped' | 'answered' | 'cancelled';
  answers?: string[][];
};
export type Attachment = {
  id: string;
  name: string;
  mime: string;
  size: number;
  sensitive: boolean;
  preview: string;
};
export type TimelineBlock =
  | { kind: 'thinking' | 'text'; text: string }
  | { kind: 'tool' | 'ui'; id: string }
  | { kind: 'batch'; tokens: string[] }
  | { kind: 'ask'; card: Clarification };
export type TurnUsage = {
  input: number;
  output: number;
  cached: number;
  context: number;
  window: number;
};
export type TurnData = {
  timeline?: TimelineBlock[];
  usage?: TurnUsage;
  attachments?: Attachment[];
  toolContext?: ToolContext;
};
export type ToolContext = { toolId: string; title: string; data: Record<string, unknown> };
export function appendDelta(
  timeline: TimelineBlock[] = [],
  kind: 'thinking' | 'text',
  delta: string,
): TimelineBlock[] {
  const last = timeline.at(-1);
  return last?.kind === kind
    ? [...timeline.slice(0, -1), { kind, text: last.text + delta }]
    : [...timeline, { kind, text: delta }];
}

export function cleanContext(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error('工具上下文须为对象。');
  const json = JSON.stringify(v, (_, v) =>
    typeof v === 'string'
      ? v.replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '')
      : v,
  );
  if (new TextEncoder().encode(json).length > 8192) throw Error('工具上下文不能超过 8 KB。');
  return JSON.parse(json);
}
export type McpClient = 'Claude Code' | 'Codex' | 'Cursor' | 'stdio';
