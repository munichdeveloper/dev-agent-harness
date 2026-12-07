// Credential proxy for a Codex run on a ChatGPT subscription. The Codex Action's own Responses API proxy forwards every
// model request here (its upstream URL) with a placeholder key; this proxy runs as the runner account, listens on
// 127.0.0.1 only and holds the short-lived ChatGPT access token the caller fetched from the Software Factory broker. It
// swaps the placeholder for that token and the account id, and forwards to the ChatGPT Codex backend. The token is never
// readable by the worker account. Only model requests pass, and no server-side tool, because those would reach the
// network on the agent's behalf.
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { writeFileSync } from 'node:fs';
import { logText, maxRequestBytes } from './claude-proxy.js';

export const chatgptPath = '/v1/responses';
/** The Codex backend of a ChatGPT login, the endpoint the Codex CLI itself uses with `codex login`. */
export const chatgptUpstream = { secure: true, host: 'chatgpt.com', port: 443, path: '/backend-api/codex/responses' };
const forwardedHeaders = ['content-type', 'accept', 'openai-beta', 'user-agent', 'originator', 'session_id', 'version'];
/** Tool types Codex executes itself on the runner; every other type would be run by the server. */
export const clientToolTypes = new Set(['function', 'custom', 'local_shell']);

/** Returns the reason a request is refused, or null when it may be forwarded. */
export function chatgptRefusal(method: string | undefined, url: string | undefined, headers: IncomingHttpHeaders, body: Buffer): string | null {
  if (method !== 'POST') return 'method';
  const parsed = new URL(url ?? '', 'http://127.0.0.1');
  if (parsed.pathname !== chatgptPath) return 'path';
  if ([...parsed.searchParams].length) return 'query';
  if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') return 'encoding';
  if (body.length > maxRequestBytes) return 'size';
  let payload: unknown;
  try { payload = JSON.parse(body.toString('utf8')); } catch { return 'json'; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'json';
  const fields = payload as Record<string, unknown>;
  if (typeof fields.model !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,80}$/.test(fields.model)) return 'model';
  if (fields.tools !== undefined) {
    if (!Array.isArray(fields.tools)) return 'tools';
    for (const tool of fields.tools) {
      if (!tool || typeof tool !== 'object') return 'tools';
      const type = (tool as Record<string, unknown>).type;
      if (typeof type !== 'string' || !clientToolTypes.has(type)) return 'server-tool';
    }
  }
  return null;
}

/** The ChatGPT backend stores nothing: a request asking to store the response is sent with store false. */
export function chatgptBody(body: Buffer): Buffer {
  const payload = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
  if (payload.store === false) return body;
  return Buffer.from(JSON.stringify({ ...payload, store: false }));
}

export interface ChatgptCredential { accessToken: string; accountId: string }
export function chatgptHeaders(headers: IncomingHttpHeaders, credential: ChatgptCredential, length: number): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of forwardedHeaders) { const value = headers[name]; if (typeof value === 'string') result[name] = value; }
  return { 'openai-beta': 'responses=experimental', originator: 'codex_cli_rs', ...result,
    authorization: `Bearer ${credential.accessToken}`, 'chatgpt-account-id': credential.accountId, 'content-length': String(length) };
}

export interface ChatgptProxyOptions { credential: ChatgptCredential; upstream: { secure: boolean; host: string; port: number; path: string } }
/**
 * Parses the run's configuration: HARNESS_CHATGPT_ACCESS_TOKEN and HARNESS_CHATGPT_ACCOUNT_ID. The upstream is the ChatGPT
 * Codex backend unless a test names a stand-in on this host's loopback.
 */
export function chatgptProxyOptions(env: Record<string, string | undefined>): ChatgptProxyOptions {
  const accessToken = env.HARNESS_CHATGPT_ACCESS_TOKEN ?? '', accountId = env.HARNESS_CHATGPT_ACCOUNT_ID ?? '';
  if (!/^[\x21-\x7e]{20,8000}$/.test(accessToken)) throw new Error('Proxy token rejected');
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(accountId)) throw new Error('Proxy account rejected');
  const credential = { accessToken, accountId };
  if (!env.HARNESS_PROXY_UPSTREAM) return { credential, upstream: chatgptUpstream };
  const local = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(env.HARNESS_PROXY_UPSTREAM);
  if (!local) throw new Error('Proxy upstream rejected');
  return { credential, upstream: { secure: false, host: '127.0.0.1', port: Number(local[1]), path: chatgptUpstream.path } };
}

/** One log line for an upstream answer that is not a success (usage limit, expired token); it carries no credential. */
export function chatgptErrorLine(status: number, body: string): string {
  let detail: string;
  try {
    const parsed = JSON.parse(body) as { error?: unknown; detail?: unknown };
    const error = parsed.error && typeof parsed.error === 'object' ? parsed.error as { type?: unknown; code?: unknown; message?: unknown } : null;
    const parts = error ? [error.type, error.code, error.message] : [parsed.detail];
    detail = parts.filter((x): x is string => typeof x === 'string').map(x => logText(x)).join(': ');
  } catch { detail = logText(body, 200); }
  return `Upstream ${status}${detail ? `: ${detail}` : ''}`;
}

export function startChatgptProxy({ credential, upstream: target }: ChatgptProxyOptions): Promise<Server> {
  const send = target.secure ? httpsRequest : httpRequest;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (chunk: Buffer) => { size += chunk.length; if (size > maxRequestBytes) { req.destroy(); return; } chunks.push(chunk); });
    req.on('end', () => {
      const received = Buffer.concat(chunks), reason = chatgptRefusal(req.method, req.url, req.headers, received);
      if (reason) {
        console.log(`Refused ${req.method} ${new URL(req.url ?? '', 'http://127.0.0.1').pathname}: ${reason}`);
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'permission_error', message: `Refused by the harness proxy: ${reason}` } }));
        return;
      }
      const body = chatgptBody(received);
      const upstream = send({ host: target.host, port: target.port, method: 'POST', path: target.path,
        headers: chatgptHeaders(req.headers, credential, body.length), timeout: 600000 }, response => {
        const headers: Record<string, string | string[]> = {};
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined && !['connection', 'keep-alive', 'transfer-encoding'].includes(name)) headers[name] = value;
        }
        const status = response.statusCode ?? 502;
        res.writeHead(status, headers);
        if (status >= 400) {
          const errorChunks: Buffer[] = []; let errorSize = 0;
          response.on('data', (chunk: Buffer) => { if (errorSize < 65536) { errorChunks.push(chunk); errorSize += chunk.length; } });
          response.on('end', () => console.log(chatgptErrorLine(status, Buffer.concat(errorChunks).toString('utf8').slice(0, 65536))));
        }
        response.pipe(res);
      });
      upstream.on('timeout', () => upstream.destroy(new Error('Upstream timeout')));
      upstream.on('error', error => { console.log(`Upstream unavailable: ${logText(error.message)}`); if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'api_error', message: 'Upstream unavailable' } })); });
      upstream.end(body);
    });
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server)); });
}

/* c8 ignore start -- process entry point, exercised by the action */
async function main() {
  const options = chatgptProxyOptions(process.env), portFile = process.env.HARNESS_PROXY_PORT_FILE ?? '';
  delete process.env.HARNESS_CHATGPT_ACCESS_TOKEN; delete process.env.HARNESS_CHATGPT_ACCOUNT_ID;
  if (!portFile) throw new Error('Proxy port file missing');
  const address = (await startChatgptProxy(options)).address();
  if (!address || typeof address === 'string') throw new Error('Proxy address unavailable');
  writeFileSync(portFile, `${address.port}\n`, { flag: 'wx', mode: 0o644 });
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main().catch(() => { console.error('Proxy failed to start'); process.exitCode = 1; });
/* c8 ignore stop */
