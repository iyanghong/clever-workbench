function base64({ input, decode = false, urlSafe = false }) {
  if (decode) {
    const encoded = urlSafe ? input.replace(/-/g, '+').replace(/_/g, '/') : input;
    const data = Uint8Array.from(atob(encoded), (ch) => ch.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  }
  const bytes = new TextEncoder().encode(input),
    parts = [];
  for (let i = 0; i < bytes.length; i += 8192)
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  const encoded = btoa(parts.join(''));
  return urlSafe ? encoded.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : encoded;
}
function decodeJwt({ token }) {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts.slice(0, 2).some((p) => !/^[A-Za-z0-9_-]+$/.test(p)))
    throw Error('请输入由三个部分组成的 JWT。');
  const [header, payload] = parts
    .slice(0, 2)
    .map((input) => JSON.parse(base64({ input, urlSafe: true, decode: true })));
  if ([header, payload].some((v) => !v || typeof v !== 'object' || Array.isArray(v)))
    throw Error('JWT 头部与载荷须为 JSON 对象。');
  const expiry = Number.isFinite(payload.exp) ? payload.exp * 1000 : NaN;
  const valid = Number.isFinite(new Date(expiry).getTime());
  return {
    header,
    payload,
    expired: valid ? expiry <= Date.now() : null,
    expiresAt: valid ? new Date(expiry).toISOString() : null,
  };
}
export function unicode(input, decode) {
  if (decode)
    return input.replace(/\\u([a-f0-9]{4})/gi, (_, v) => String.fromCharCode(parseInt(v, 16)));
  return input
    .split('')
    .map((c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    .join('');
}
export default {
  'decode-jwt': decodeJwt,
  base64,
  url: ({ input, decode = false }) =>
    decode ? decodeURIComponent(input) : encodeURIComponent(input),
};
