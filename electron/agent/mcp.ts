import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ActionBroker } from '../marketplace/actions';
import type { McpClient } from '../../src/agent-v2';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const mcpAgent = 'workbench-mcp';
export type Device = {
  encrypt: (s: string) => Buffer;
  decrypt: (b: Buffer) => string;
  bridge: string;
  copy: (read: () => string) => Promise<void>;
};
export class LocalMcp {
  private server?: Server;
  private token = '';
  private abort = new AbortController();
  private starting = false;
  private port = 0;
  constructor(
    private broker: ActionBroker,
    private folder: string,
    private device: Device,
    private writable: () => boolean,
  ) {}
  get running() {
    return !!this.server?.listening && !!this.token;
  }
  private get file() {
    return path.join(this.folder, 'mcp-device.bin');
  }
  private secret(rotate = false) {
    if (!rotate && fs.existsSync(this.file)) {
      const value = this.device.decrypt(fs.readFileSync(this.file));
      if (!/^[\w-]{43}$/.test(value)) throw Error('本机令牌无效，请轮换。');
      return value;
    }
    const value = randomBytes(32).toString('base64url');
    const bytes = this.device.encrypt(value),
      tmp = this.file + '.' + randomBytes(6).toString('hex');
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
    try {
      fs.renameSync(tmp, this.file);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
    return value;
  }
  async start(port: number) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || this.server || this.starting)
      throw Error('请检查端口或先停止当前服务。');
    this.starting = true;
    try {
      this.port = port;
      this.token = this.secret();
      const server = createServer({ requestTimeout: 15000, maxHeaderSize: 8192 }, (req, res) => {
        void this.handle(req, res).catch(() => {
          if (!res.writableEnded) res.writeHead(400).end();
        });
      });
      this.server = server;
      server.maxConnections = 32;
      await new Promise<void>((resolve, reject) => {
        server.on('error', () => {
          if (this.server === server) this.stop();
          reject(Error('本机 MCP 启动失败，请检查端口是否占用。'));
        });
        server.once('close', () => reject(Error('服务启动已取消。')));
        server.listen(port, '127.0.0.1', () => {
          if (server !== this.server) {
            server.close();
            reject(Error('服务已停止。'));
          } else resolve();
        });
      });
    } finally {
      this.starting = false;
    }
  }
  stop() {
    const server = this.server;
    this.server = undefined;
    this.token = '';
    this.cancel();
    server?.close();
    server?.closeAllConnections();
  }
  cancel() {
    this.abort.abort(Error('MCP 服务或授权已变化。'));
    this.abort = new AbortController();
  }
  rotate() {
    const key = this.secret(true);
    this.cancel();
    if (this.server) this.token = key;
  }
  async copy(client: McpClient) {
    return this.device.copy(() => {
      if (!this.running) throw Error('请先开启本机 MCP 服务。');
      const url = 'http://127.0.0.1:' + this.port + '/mcp',
        auth = 'Bearer ' + this.token;
      if (client === 'Codex')
        return (
          '[mcp_servers.clever_workbench]\nurl = "' +
          url +
          '"\nhttp_headers = { Authorization = "' +
          auth +
          '" }'
        );
      if (client === 'Claude Code')
        return (
          'claude mcp add --transport http clever-workbench ' +
          url +
          " --header 'Authorization: " +
          auth +
          "'"
        );
      if (client !== 'Cursor' && client !== 'stdio') throw Error('客户端无效。');
      const config =
        client === 'stdio'
          ? {
              command: 'node',
              args: [this.device.bridge],
              env: { CWB_MCP_PORT: String(this.port), CWB_MCP_TOKEN: this.token },
            }
          : { url, headers: { Authorization: auth } };
      return JSON.stringify({ mcpServers: { 'clever-workbench': config } }, null, 2);
    });
  }
  private async handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    const host = '127.0.0.1:' + this.port;
    if (
      req.url !== '/mcp' ||
      req.headers.host !== host ||
      (req.headers.origin !== undefined && req.headers.origin !== 'http://' + host)
    )
      return res.writeHead(403).end();
    const got = Buffer.from(req.headers.authorization ?? ''),
      expected = Buffer.from('Bearer ' + this.token);
    if (!this.running || got.length !== expected.length || !timingSafeEqual(got, expected))
      return res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
    if (req.method !== 'POST') return res.writeHead(405, { allow: 'POST' }).end();
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))
      return res.writeHead(415).end();
    if (
      req.headers['mcp-protocol-version'] &&
      !versions.includes(String(req.headers['mcp-protocol-version']))
    )
      return res.writeHead(400).end();
    const disconnect = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, disconnect.signal]);
    res.once('close', () => disconnect.abort(Error('客户端已断开。')));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 2 * 1024 ** 2) return res.writeHead(413).end();
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    if (
      rpc?.jsonrpc !== '2.0' ||
      typeof rpc.method !== 'string' ||
      (rpc.id !== undefined && !['number', 'string'].includes(typeof rpc.id))
    )
      return res.writeHead(400).end();
    if (rpc.id === undefined) return res.writeHead(202).end();
    const reply = (result: unknown, error?: { code: number; message: string }) =>
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...(error ? { error } : { result }) }));
    const caller = this.broker.agentCaller(mcpAgent),
      params = rpc.params ?? {};
    if (rpc.method === 'initialize')
      return reply({
        protocolVersion: versions.includes(params.protocolVersion)
          ? params.protocolVersion
          : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'clever-workbench', version: '2.0.0' },
      });
    if (rpc.method === 'ping') return reply({});
    const tools = this.broker
      .list(caller, { mode: 'headless' })
      .filter((a) => a.effect === 'read' || this.writable());
    if (rpc.method === 'tools/list')
      return reply({
        tools: tools.map((a) => ({
          name: a.id,
          title: a.title,
          description: [a.description, a.agentHint].filter(Boolean).join(' '),
          inputSchema: a.inputSchema,
          annotations: {
            readOnlyHint: a.effect === 'read',
            destructiveHint: a.effect === 'write',
            openWorldHint: false,
          },
        })),
      });
    if (rpc.method !== 'tools/call')
      return reply(undefined, { code: -32601, message: '方法不存在。' });
    if (!tools.some((a) => a.id === params.name))
      return reply(undefined, { code: -32602, message: '动作不可用或未授权。' });
    try {
      const result = await this.broker.invoke(caller, params.name, params.arguments ?? {}, signal);
      signal.throwIfAborted();
      return reply({ content: [{ type: 'text', text: JSON.stringify(result) }] });
    } catch {
      return reply({
        isError: true,
        content: [{ type: 'text', text: '操作未完成，请检查参数、权限或工作台审批结果。' }],
      });
    }
  }
}
