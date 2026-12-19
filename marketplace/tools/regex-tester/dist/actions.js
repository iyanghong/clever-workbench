// This function also runs in a disposable browser Worker, so keep it self-contained.
export function calculate({ pattern, text, flags = 'g', replacement = '' }, operation) {
  if (!/^[gimsu]*$/.test(flags) || pattern.length > 2048 || text.length > 250000)
    throw Error('请检查标志位，表达式最多 2048 字符，文本最多 25 万字符。');
  const re = new RegExp(pattern, flags);
  const matches = [];
  let size = 0;
  for (const m of text.matchAll(flags.includes('g') ? re : new RegExp(pattern, flags + 'g'))) {
    const groups = m.slice(1).map((v) => v ?? null);
    size += m[0].length + groups.reduce((sum, v) => sum + (v?.length ?? 0), 0);
    if (matches.length >= 5000 || size > 1000000) throw Error('匹配结果过多，请缩小范围。');
    matches.push({ value: m[0], index: m.index, groups });
    if (!flags.includes('g')) break;
  }
  if (operation === 'match') return matches;
  const cost = replacement.length + (replacement.match(/\$['\x60]/g) || []).length * text.length;
  if (
    cost * matches.length > 2000000 ||
    (replacement.match(/\$(?:\d|&|<)/g) || []).length * size > 2000000
  )
    throw Error('替换结果过大，请缩小范围。');
  const preview = text.replace(re, replacement);
  if (preview.length > 2000000) throw Error('替换结果过大，请缩小范围。');
  return operation === 'replace' ? preview : { matches, preview };
}
export default {
  match: (input) => calculate(input, 'match'),
  replace: (input) => calculate(input, 'replace'),
};
