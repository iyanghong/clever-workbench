import type { Question } from '../../src/agent-v2';
import { choice, flag, object, text } from '../../src/action-schema';
import type { ChatToolDef } from './providers';
import { validateActionData, stringField } from '../marketplace/validation';
const label = { ...text, minLength: 1, maxLength: 160 };
const q = object(
  {
    title: { ...label, maxLength: 500 },
    required: { ...flag, description: '默认必填' },
    type: choice('single_select', 'multi_select', 'text', 'textarea'),
    input: choice('text', 'number', 'date'),
    options: {
      type: 'array',
      minItems: 2,
      maxItems: 12,
      items: object({ label, description: { ...text, maxLength: 400 }, recommended: flag }, [
        'label',
      ]),
    },
    suggestions: { type: 'array', items: label, maxItems: 8 },
  },
  ['title', 'type'],
);
export const askTool: ChatToolDef = {
  name: 'agent__ask_user',
  description:
    '暂停并请求用户回答 1 至 8 题。选择题需要 2 至 12 个选项，界面自动提供其他输入。文本可给出建议。请勿索取密码、令牌或私钥。',
  inputSchema: object({ questions: { type: 'array', minItems: 1, maxItems: 8, items: q } }),
};
export function questionsFrom(input: Record<string, unknown>) {
  validateActionData(input, askTool.inputSchema);
  const questions = input.questions as Question[];
  for (const question of questions) {
    stringField(question.title, 500);
    if (question.type.endsWith('_select')) {
      if (
        !question.options ||
        new Set(question.options.map((o) => stringField(o.label, 160).trim())).size !==
          question.options.length
      )
        throw Error('选择题需要至少两个不同的选项。');
    }
    if (question.options && !question.type.endsWith('_select'))
      throw Error('输入题使用 suggestions 提供建议。');
  }
  return questions;
}
export function validateAnswers(questions: Question[], value: unknown): string[][] {
  if (!Array.isArray(value) || value.length !== questions.length) throw Error('回答数量不匹配。');
  return questions.map((q, i) => {
    const list = value[i];
    const max = q.type === 'textarea' ? 6000 : 500;
    if (
      !Array.isArray(list) ||
      list.length > (q.type === 'multi_select' ? (q.options?.length ?? 0) + 1 : 1) ||
      list.some(
        (v) => typeof v !== 'string' || v.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(v),
      )
    )
      throw Error('请检查第 ' + (i + 1) + ' 题的回答格式和长度。');
    const answers: string[] = list.map((v) => v.trim()).filter(Boolean);
    if (q.required !== false && !answers.length) throw Error('请填写第 ' + (i + 1) + ' 题。');
    if (
      new Set(answers).size !== answers.length ||
      (q.options && answers.filter((v) => !q.options?.some((o) => o.label.trim() === v)).length > 1)
    )
      throw Error('请勿重复作答，每题只可补充一项。');
    return answers;
  });
}
