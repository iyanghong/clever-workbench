import { Button, Input } from 'antd';
import { useState } from 'react';
import type { Clarification } from '../../agent-v2';
import { Dialog } from '../../shared/Dialog';
import { cleanIpcError } from '../../shared/ipc-error';
export type Draft = { choices?: string[]; other?: boolean; text?: string };
export function AskDialog({
  card,
  close,
  drafts,
  setDrafts,
}: {
  card: Clarification;
  close: () => void;
  drafts: Draft[];
  setDrafts: (v: Draft[]) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(skip = false) {
    setBusy(true);
    try {
      const values = card.questions.map((q, i) => {
        const d = drafts[i] ?? {};
        const value = d.text?.trim();
        return q.options
          ? [...(d.choices ?? []), ...(d.other && value ? [value] : [])]
          : value
            ? [value]
            : [];
      });
      await window.desktop.agent.answerQuestions(card.id, skip ? null : values);
      close();
    } catch (e) {
      setError(cleanIpcError(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="请补充信息" onClose={close} error={error} className="modal agent-ask">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="agent-questions">
          {card.questions.map((q, i) => {
            const d = drafts[i] ?? {},
              choices = d.choices ?? [],
              multi = q.type === 'multi_select';
            function update(patch: Draft) {
              const v = drafts.slice();
              v[i] = { ...d, ...patch };
              setDrafts(v);
            }
            const hint =
              q.input === 'number'
                ? '可填数值或“待定”'
                : q.input === 'date'
                  ? '例如本周五或 12 月 30 日'
                  : '请输入回答';
            return (
              <fieldset key={i} disabled={busy}>
                <legend>
                  {i + 1}. {q.title}
                  {q.required === false ? '（可跳过）' : ' *'}
                </legend>
                {q.options?.map((o) => (
                  <label key={o.label} className="ask-option">
                    <input
                      name={'answer-' + i}
                      type={multi ? 'checkbox' : 'radio'}
                      checked={choices.includes(o.label)}
                      onChange={(e) =>
                        update({
                          choices: multi
                            ? e.target.checked
                              ? [...choices, o.label]
                              : choices.filter((v) => v !== o.label)
                            : [o.label],
                          other: multi ? d.other : false,
                        })
                      }
                    />
                    <span>
                      {o.label}
                      {o.recommended && <b>推荐</b>}
                      {o.description && <small>{o.description}</small>}
                    </span>
                  </label>
                ))}
                {q.options && (
                  <label className="ask-option">
                    <input
                      name={'answer-' + i}
                      type={multi ? 'checkbox' : 'radio'}
                      checked={!!d.other}
                      onChange={(e) =>
                        update({ other: e.target.checked, choices: multi ? choices : [] })
                      }
                    />
                    其他
                  </label>
                )}
                {(!q.options || d.other) &&
                  (q.type === 'textarea' ? (
                    <Input.TextArea
                      aria-label={q.title}
                      value={d.text ?? ''}
                      maxLength={6000}
                      autoSize={{ minRows: 3, maxRows: 8 }}
                      onChange={(e) => update({ text: e.target.value })}
                    />
                  ) : (
                    <Input
                      aria-label={q.options ? '其他 · ' + q.title : q.title}
                      value={d.text ?? ''}
                      maxLength={500}
                      placeholder={hint}
                      onChange={(e) => update({ text: e.target.value })}
                    />
                  ))}
                {q.suggestions?.map((s) => (
                  <Button size="small" key={s} onClick={() => update({ text: s })}>
                    {s}
                  </Button>
                ))}
              </fieldset>
            );
          })}
        </div>
        <div className="modal-actions">
          <Button disabled={busy} onClick={() => void submit(true)}>
            跳过并改用普通对话回复
          </Button>
          <Button onClick={close}>稍后填写</Button>
          <Button type="primary" htmlType="submit" loading={busy}>
            提交回答
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
export function AskBlock({ card, open }: { card: Clarification; open: () => void }) {
  if (card.status === 'pending')
    return (
      <div className="agent-approval-card" role="region" aria-label="等待回答">
        <strong>等待回答 · {card.questions.length} 题</strong>
        <p>{card.questions[0]?.title}</p>
        <Button onClick={open}>继续填写</Button>
        <Button
          type="text"
          onClick={() => void window.desktop.agent.answerQuestions(card.id, null).catch(() => {})}
        >
          跳过并改用普通对话回复
        </Button>
      </div>
    );
  return (
    <details
      className="agent-approval-card agent-answers"
      onToggle={(event) => {
        const card = event.currentTarget;
        if (card.open)
          requestAnimationFrame(() => {
            if (card.open && card.isConnected)
              card.scrollIntoView({ block: 'nearest', behavior: 'instant' });
          });
      }}
    >
      <summary>
        {{ answered: '已回答', cancelled: '已取消', skipped: '已跳过' }[card.status]} ·{' '}
        {card.questions.length} 题
      </summary>
      {card.questions.map((q, i) => (
        <div key={i}>
          <strong>{q.title}</strong>
          <p style={{ whiteSpace: 'pre-wrap' }}>{card.answers?.[i]?.join('、') || '未填写'}</p>
        </div>
      ))}
    </details>
  );
}
