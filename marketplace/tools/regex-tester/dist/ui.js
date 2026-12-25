import { calculate } from './actions.js';
const sdk = window.cwbTool;
const el = (id) => document.getElementById(id);
const input = el('text'),
  pattern = el('pattern'),
  marks = el('highlight'),
  groups = el('groups'),
  preview = el('preview'),
  replacement = el('replacement');
const templates = {
  ip: [
    '\\b((?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3})\\b',
    'g',
  ],
  port: ['\\b([1-9]\\d{0,3}|[1-5]\\d{4}|6[0-4]\\d{3}|65[0-4]\\d{2}|655[0-2]\\d|6553[0-5])\\b', 'g'],
  log: ['^.*\\b(ERROR|FATAL|Exception)\\b.*$', 'gim'],
  email: ['[\\w.+-]+@[\\w.-]+\\.[A-Za-z]{2,}', 'gi'],
};
const flags = [...'gimsu'].map((flag, index) => {
  const label = document.createElement('label'),
    box = document.createElement('input');
  box.type = 'checkbox';
  box.value = flag;
  box.title = ['全局', '忽略大小写', '多行', '点匹配换行', 'Unicode'][index];
  label.append(box, flag);
  el('flags').append(label);
  box.onchange = () => {
    update();
    void sdk.storage.set('flags', readFlags()).catch(() => {});
  };
  return box;
});
const readFlags = () =>
  flags
    .filter((f) => f.checked)
    .map((f) => f.value)
    .join('');
const setFlags = (value) =>
  flags.forEach((f) => {
    f.checked = value.includes(f.value);
  });
const script = URL.createObjectURL(
  new Blob(
    [
      'const compute = ' +
        calculate.toString() +
        ';onmessage=e=>{try{postMessage(compute(e.data))}catch(error){postMessage({error:error.message})}}',
    ],
    { type: 'text/javascript' },
  ),
);
let worker,
  timer,
  matches = [];
function report(msg, failed = false) {
  el('state').textContent = msg;
  el('state').classList.toggle('error', failed);
}
function row(table, cells, kind = 'td') {
  const tr = table.insertRow();
  for (const text of cells) {
    const cell = document.createElement(kind);
    cell.textContent = text;
    tr.appendChild(cell);
  }
}
function render(data) {
  if (data.error) {
    report(data.error, true);
    return;
  }
  matches = data.matches;
  el('lines').disabled = el('table').disabled = !matches.length;
  preview.value = data.preview;
  el('copy').disabled = !data.preview;
  const table = document.createElement('table'),
    fragment = document.createDocumentFragment();
  row(table, ['位置', '匹配文本', '捕获组'], 'th');
  let offset = 0;
  for (const [i, item] of matches.entries()) {
    const mark = document.createElement('mark');
    mark.textContent = item.value || '▏';
    fragment.append(input.value.slice(offset, item.index), mark);
    offset = item.index + item.value.length;
    if (i < 200)
      row(table, [
        item.index,
        item.value || '空匹配',
        item.groups.map((v, n) => '$' + (n + 1) + ' = ' + (v ?? '未匹配')).join('、') || '—',
      ]);
  }
  fragment.append(input.value.slice(offset));
  marks.replaceChildren(fragment);
  groups.replaceChildren(matches.length ? table : '没有匹配结果');
  report(
    '匹配 ' + matches.length + ' 处' + (matches.length > 200 ? ' · 捕获组仅列出前 200 项' : ''),
  );
}
function update() {
  clearTimeout(timer);
  worker?.terminate();
  worker = undefined;
  matches = [];
  el('lines').disabled = el('table').disabled = true;
  groups.replaceChildren();
  marks.replaceChildren();
  preview.value = '';
  el('copy').disabled = true;
  if (!pattern.value) return report('输入表达式或选择常用模板。');
  report('正在匹配…');
  timer = setTimeout(() => {
    const job = (worker = new Worker(script));
    timer = setTimeout(() => {
      job.terminate();
      report('匹配超时，请简化表达式或缩短输入。', true);
    }, 1200);
    job.onmessage = (e) => {
      if (job !== worker) return;
      clearTimeout(timer);
      job.terminate();
      render(e.data);
    };
    job.postMessage({
      text: input.value,
      pattern: pattern.value,
      flags: readFlags(),
      replacement: replacement.value,
    });
  }, 120);
}
el('template').onchange = (e) => {
  const pair = templates[e.target.value];
  if (!pair) return;
  pattern.value = pair[0];
  setFlags(pair[1]);
  update();
};
for (const field of [input, pattern, replacement]) field.oninput = update;
el('copy').onclick = async () => {
  try {
    await sdk.clipboard.writeText(preview.value);
    report('预览已复制。');
  } catch {
    report('复制失败，请手动复制。', true);
  }
};
el('clear').onclick = () => {
  input.value = '';
  input.focus();
  update();
};
const launch = sdk.launch.get();
input.value = launch.text ?? '';
pattern.value = launch.pattern ?? '';
replacement.value = launch.replacement ?? '';
const saved = launch.flags ?? (await sdk.storage.get('flags').catch(() => null));
setFlags(typeof saved === 'string' ? saved : 'g');
update();

async function send(name, input) {
  try {
    await sdk.actions.invoke('tool.' + name + '.open', input);
  } catch {
    report('无法发送，请缩小匹配范围或检查工具授权。', true);
  }
}
el('lines').onclick = () =>
  send('text-transform', {
    input: matches.map((item) => item.value).join('\n'),
    operation: 'trim',
  });
el('table').onclick = () => {
  const rows = matches.map(({ index, value, groups }) => ({
    位置: index,
    匹配文本: value,
    ...Object.fromEntries(groups.map((val, i) => ['捕获组' + (i + 1), val])),
  }));
  return send('table-data', {
    input: JSON.stringify(rows, null, 2),
    direction: 'json-csv',
    delimiter: ',',
  });
};

const publishContext = () =>
  sdk.agent
    ?.publish({
      pattern: pattern.value.slice(0, 256),
      flags: readFlags(),
      text: input.value.slice(0, 480),
      replacement: replacement.value.slice(0, 120),
    })
    .catch(() => {});
document.addEventListener('input', publishContext);
document.addEventListener('change', publishContext);
sdk.agent?.onApply((value) => {
  if (value.text !== undefined) input.value = value.text;
  if (value.pattern !== undefined) pattern.value = value.pattern;
  if (value.flags !== undefined) setFlags(value.flags);
  if (value.replacement !== undefined) replacement.value = value.replacement;
  update();
  publishContext();
});
publishContext();
