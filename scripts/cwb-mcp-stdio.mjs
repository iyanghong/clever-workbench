import { createInterface } from 'node:readline';
const port = Number(process.env.CWB_MCP_PORT),
  token = process.env.CWB_MCP_TOKEN;
if (!Number.isInteger(port) || port < 1024 || port > 65535 || !token)
  throw Error('缺少本机 MCP 配置。');
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  if (!line.trim()) continue;
  let request;
  try {
    request = JSON.parse(line);
    const res = await fetch('http://127.0.0.1:' + port + '/mcp', {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: line,
    });
    if (!res.ok) throw Error();
    if (res.status !== 202) process.stdout.write(JSON.stringify(await res.json()) + '\n');
  } catch {
    if (request?.id !== undefined)
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          error: { code: -32000, message: '无法连接本机工作台，请检查服务与令牌。' },
        }) + '\n',
      );
  }
}
