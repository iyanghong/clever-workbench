import { useEffect, useState } from 'react';
import { Button, Input } from 'antd';
import type { AgentApprovalCard, AgentMessage } from '../../agent-types';
import type { TimelineBlock } from '../../agent-v2';
import { cleanIpcError } from '../../shared/ipc-error';

export function batchBlock(
  timeline: TimelineBlock[] = [],
  card: AgentApprovalCard,
  previous?: AgentApprovalCard,
): TimelineBlock[] {
  const tail = timeline.at(-1);
  return card.batch && card.batch === previous?.batch && tail?.kind === 'batch'
    ? [...timeline.slice(0, -1), { kind: 'batch', tokens: [...tail.tokens, card.token] }]
    : [...timeline, { kind: 'batch', tokens: [card.token] }];
}
export function segments(msg: AgentMessage): AgentMessage[] {
  if (!msg.timeline?.length) return [msg];
  return msg.timeline.map((block) => ({
    ...msg,
    usage: undefined,
    status: undefined,
    content: block.kind === 'text' ? block.text : '',
    toolCalls: block.kind === 'tool' ? msg.toolCalls?.filter((t) => t.id === block.id) : undefined,
    approvals:
      block.kind === 'batch'
        ? msg.approvals?.filter((a) => block.tokens.includes(a.token))
        : undefined,
    uiCards: block.kind === 'ui' ? msg.uiCards?.filter((c) => c.id === block.id) : undefined,
    timeline: [block],
  }));
}

const labels: Record<string, string> = {
  name: '名称',
  title: '标题',
  markdown: '正文',
  newContent: '替换正文',
  content: '内容',
  category: '分类',
  notes: '说明',
  tags: '标签',
  tagIds: '颜色标签 ID',
  systemId: '系统 ID',
  dueAt: '预计完成时间',
  urgentAt: '临期开始时间',
  status: '状态',
  username: '用户名',
  address: '地址',
  port: '端口',
  frequency: '频率',
  repository: '仓库',
  reason: '理由',
  candidates: '候选列表',
  note: '进展',
  environmentId: '环境 ID',
  fields: '变更字段',
};
export type Edited = {
  input?: Record<string, unknown>;
  preview?: Partial<AgentApprovalCard>;
  error?: string;
};
export function ApprovalEditor({
  card,
  change,
}: {
  card: AgentApprovalCard;
  change: (value: Edited) => void;
}) {
  const [opened, setOpened] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const token = card.token;
  const input = card.editable!;
  const fields = (input.fields ?? input) as Record<string, unknown>;
  useEffect(() => {
    if (!Object.keys(draft).length) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const values = Object.fromEntries(
          Object.entries(draft).map(([k, v]) => [
            k,
            typeof fields[k] === 'object' ? JSON.parse(v) : v,
          ]),
        );
        const edited = input.fields
          ? { ...input, fields: { ...fields, ...values } }
          : { ...input, ...values };
        const preview = await window.desktop.agent.previewApproval(token, edited);
        if (live) {
          change({ input: edited, preview });
          setError('');
        }
      } catch (e) {
        if (live) {
          const error = cleanIpcError(e);
          change({ error });
          setError(error);
        }
      }
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [draft, token]);
  const keys = Object.keys(fields).filter(
    (k) => !['id', 'kind', 'oldSnippet', 'mode', 'spaceId', 'directory', 'extension'].includes(k),
  );
  if (card.actionId.endsWith('.create') && !keys.includes('markdown')) keys.push('markdown');
  return (
    <div className="agent-edit">
      <Button size="small" type="link" onClick={() => setOpened(!opened)}>
        {opened ? '收起编辑' : '微调内容'}
      </Button>
      {opened &&
        keys.map((k) => (
          <label key={k}>
            {labels[k] ?? k}
            {typeof fields[k] === 'object' ? '（JSON）' : ''}
            <Input.TextArea
              aria-label={labels[k] ?? k}
              autoSize={{
                minRows: ['newContent', 'markdown', 'candidates'].includes(k) ? 3 : 1,
                maxRows: 10,
              }}
              value={
                draft[k] ??
                (typeof fields[k] === 'object'
                  ? JSON.stringify(fields[k], null, 2)
                  : String(fields[k] ?? ''))
              }
              onChange={(e) => {
                change({ error: '正在校验…' });
                setDraft({ ...draft, [k]: e.target.value });
              }}
            />
          </label>
        ))}
      {error && (
        <div role="alert" className="error-text">
          {error}
        </div>
      )}
    </div>
  );
}
