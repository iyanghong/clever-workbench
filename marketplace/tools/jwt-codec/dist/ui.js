import actions, { unicode } from './actions.js';
const sdk = window.cwbTool;
const el = (id) => document.getElementById(id);
const mode = el('mode'),
  input = el('input'),
  output = el('result');
let decoded;
function status(text = '', error = false) {
  el('state').textContent = text;
  el('state').classList.toggle('error', error);
}
function reset() {
  decoded = undefined;
  el('handoff').hidden = true;
  el('comparison').hidden = true;
  el('other').value = '';
  el('compare').setAttribute('aria-expanded', 'false');
  output.value = '';
  el('copy').disabled = true;
  status();
}
function change() {
  reset();
  const jwt = mode.value === 'jwt';
  el('decode').hidden = jwt;
  el('run').textContent = jwt ? '解析 JWT' : '编码';
  input.placeholder = jwt ? '粘贴 JWT，例如 header.payload.signature' : '输入要处理的文本';
}
function run(decode) {
  reset();
  try {
    const text = input.value;
    if (mode.value === 'jwt') {
      decoded = actions['decode-jwt']({ token: text });
      el('handoff').hidden = false;
      output.value = JSON.stringify({ header: decoded.header, payload: decoded.payload }, null, 2);
      status(
        decoded.expiresAt
          ? (decoded.expired ? '已过期' : '尚未过期') +
              ' · ' +
              new Date(decoded.expiresAt).toLocaleString() +
              ' · 签名未验证'
          : '未提供有效过期时间 · 签名未验证',
      );
    } else {
      output.value =
        mode.value === 'unicode'
          ? unicode(text, decode)
          : mode.value === 'url'
            ? actions.url({ input: text, decode })
            : actions.base64({ input: text, decode, urlSafe: mode.value === 'base64url' });
      status(decode ? '已解码' : '已编码');
    }
    el('copy').disabled = !output.value;
  } catch {
    status('无法解析，请检查输入内容和处理方式。', true);
  }
}
input.oninput = reset;
el('run').onclick = () => run(false);
el('decode').onclick = () => run(true);
el('clear').onclick = () => {
  input.value = '';
  reset();
  input.focus();
};
el('copy').onclick = async () => {
  try {
    await sdk.clipboard.writeText(output.value);
    status('结果已复制。');
  } catch {
    status('复制失败，请手动复制。', true);
  }
};
el('paste').onclick = async () => {
  try {
    input.value = await sdk.clipboard.readText();
    reset();
  } catch {
    status('无法读取剪贴板，请手动粘贴。', true);
  }
};
mode.onchange = () => {
  change();
  void sdk.storage.set('mode', mode.value).catch(() => status('本次偏好未保存。', true));
};
const launch = sdk.launch.get();
const saved = launch.mode ?? (await sdk.storage.get('mode').catch(() => null));
if ([...mode.options].some((option) => option.value === saved)) mode.value = saved;
input.value = launch.input ?? '';
change();
if (launch.input && mode.value === 'jwt') run(false);

const payload = () => JSON.stringify(decoded.payload, null, 2);
async function send(id, params) {
  try {
    return await sdk.actions.invoke(id, params);
  } catch (error) {
    status(
      error.message.includes('取消')
        ? '已取消操作。'
        : '无法完成操作，请检查工具、授权和内容大小。',
      true,
    );
  }
}
el('format').onclick = () =>
  send('tool.data-format.open', { input: payload(), operation: 'format' });
el('compare').onclick = () => {
  const panel = el('comparison');
  panel.hidden = !panel.hidden;
  el('compare').setAttribute('aria-expanded', String(!panel.hidden));
  if (!panel.hidden) el('other').focus();
};
el('diff').onclick = () => {
  try {
    const text = el('other').value.trim();
    const right = text.startsWith('{')
      ? JSON.parse(text)
      : actions['decode-jwt']({ token: text }).payload;
    void send('tool.config-diff.open', {
      left: payload(),
      right: JSON.stringify(right, null, 2),
      mode: 'json',
    });
  } catch {
    status('第二份内容无法解码，请粘贴 JWT 或 JSON 对象。', true);
  }
};
el('note').onclick = async () => {
  const current = decoded;
  const times = Object.fromEntries(
    ['exp', 'iat', 'nbf']
      .filter((key) => Number.isFinite(current.payload[key]))
      .map((key) => [key, current.payload[key]]),
  );
  const expiry = current.expiresAt
    ? (current.expired ? '已过期' : '尚未过期') + ' · ' + current.expiresAt
    : '没有有效的过期时间';
  const fence = String.fromCharCode(96).repeat(3);
  const markdown = [
    '仅解码，未验证签名。',
    expiry,
    '',
    fence + 'json',
    JSON.stringify(times, null, 2),
    fence,
  ].join('\n');
  el('note').disabled = true;
  try {
    const result = await send('host.documents.create', {
      title: 'JWT 排查笔记 · ' + new Date().toLocaleDateString('zh-CN'),
      markdown,
    });
    if (result && decoded === current) status('已保存到技术文档。');
  } finally {
    el('note').disabled = false;
  }
};

const publishContext = () =>
  sdk.agent?.publish({ mode: mode.value, length: input.value.length }).catch(() => {});
document.addEventListener('input', publishContext);
document.addEventListener('change', publishContext);
sdk.agent?.onApply((value) => {
  if (value.mode !== undefined) mode.value = value.mode;
  if (value.input !== undefined) input.value = value.input;
  input.dispatchEvent(new Event('input'));
  publishContext();
});
publishContext();
