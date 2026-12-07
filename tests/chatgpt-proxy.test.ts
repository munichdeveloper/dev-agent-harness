import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { chatgptBody, chatgptErrorLine, chatgptHeaders, chatgptProxyOptions, chatgptRefusal, startChatgptProxy } from '../src/chatgpt-proxy.js';

const body = (value: unknown) => Buffer.from(JSON.stringify(value));
const responses = { model: 'gpt-6.1-sol', stream: true, store: false, input: [], tools: [{ type: 'function', name: 'shell' }, { type: 'custom', name: 'apply_patch' }] };
const token = 'header.payload-of-a-test-token.signature';

it('forwards only model requests with client tools', () => {
  expect(chatgptRefusal('POST', '/v1/responses', {}, body(responses))).toBeNull();
  expect(chatgptRefusal('GET', '/v1/responses', {}, body(responses))).toBe('method');
  for (const path of ['/v1/models', '/v1/files', '/backend-api/codex/responses', '/v1/responses/x']) expect(chatgptRefusal('POST', path, {}, body(responses))).toBe('path');
  expect(chatgptRefusal('POST', '/v1/responses?x=1', {}, body(responses))).toBe('query');
  expect(chatgptRefusal('POST', '/v1/responses', { 'content-encoding': 'gzip' }, body(responses))).toBe('encoding');
  expect(chatgptRefusal('POST', '/v1/responses', {}, Buffer.from('{'))).toBe('json');
  expect(chatgptRefusal('POST', '/v1/responses', {}, body([]))).toBe('json');
  expect(chatgptRefusal('POST', '/v1/responses', {}, body({ ...responses, model: 'GPT 6' }))).toBe('model');
  expect(chatgptRefusal('POST', '/v1/responses', {}, body({ ...responses, tools: {} }))).toBe('tools');
  for (const type of ['web_search', 'web_search_preview', 'file_search', 'code_interpreter', 'mcp', 'image_generation', undefined]) {
    expect(chatgptRefusal('POST', '/v1/responses', {}, body({ ...responses, tools: [{ type }] }))).toBe('server-tool');
  }
});
it('sends the token and account instead of the placeholder and never stores', () => {
  const headers = chatgptHeaders({ authorization: 'Bearer harness-proxy-placeholder', 'content-type': 'application/json', cookie: 'x', 'x-api-key': 'k' }, { accessToken: token, accountId: 'acc-1' }, 12);
  expect(headers).toEqual({ 'openai-beta': 'responses=experimental', originator: 'codex_cli_rs', 'content-type': 'application/json',
    authorization: `Bearer ${token}`, 'chatgpt-account-id': 'acc-1', 'content-length': '12' });
  expect(JSON.parse(chatgptBody(body({ ...responses, store: true })).toString()).store).toBe(false);
  expect(JSON.parse(chatgptBody(body({ model: 'm' })).toString()).store).toBe(false);
  const unchanged = body(responses);
  expect(chatgptBody(unchanged)).toBe(unchanged);
});
it('reads its configuration from the environment only in the expected shape', () => {
  expect(chatgptProxyOptions({ HARNESS_CHATGPT_ACCESS_TOKEN: token, HARNESS_CHATGPT_ACCOUNT_ID: 'acc-1' }).upstream.host).toBe('chatgpt.com');
  expect(() => chatgptProxyOptions({ HARNESS_CHATGPT_ACCESS_TOKEN: 'short', HARNESS_CHATGPT_ACCOUNT_ID: 'acc-1' })).toThrow('token');
  expect(() => chatgptProxyOptions({ HARNESS_CHATGPT_ACCESS_TOKEN: token, HARNESS_CHATGPT_ACCOUNT_ID: 'a b' })).toThrow('account');
  expect(() => chatgptProxyOptions({ HARNESS_CHATGPT_ACCESS_TOKEN: token, HARNESS_CHATGPT_ACCOUNT_ID: 'acc-1', HARNESS_PROXY_UPSTREAM: 'http://example.com:80' })).toThrow('upstream');
  expect(chatgptProxyOptions({ HARNESS_CHATGPT_ACCESS_TOKEN: token, HARNESS_CHATGPT_ACCOUNT_ID: 'acc-1', HARNESS_PROXY_UPSTREAM: 'http://127.0.0.1:8080' }).upstream)
    .toEqual({ secure: false, host: '127.0.0.1', port: 8080, path: '/backend-api/codex/responses' });
});
it('names the upstream error without a credential', () => {
  expect(chatgptErrorLine(429, JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached' } }))).toBe('Upstream 429: usage_limit_reached: The usage limit has been reached');
  expect(chatgptErrorLine(401, JSON.stringify({ detail: 'Unauthorized' }))).toBe('Upstream 401: Unauthorized');
  expect(chatgptErrorLine(502, 'bad gateway')).toBe('Upstream 502: bad gateway');
});
it('forwards a request to the Codex backend path with the token and refuses others', async () => {
  const seen: { path?: string; headers?: IncomingHttpHeaders; body?: string } = {};
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => { Object.assign(seen, { path: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() }); res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('data: {}\n\n'); });
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as AddressInfo).port;
  const proxy = await startChatgptProxy(chatgptProxyOptions({ HARNESS_CHATGPT_ACCESS_TOKEN: token, HARNESS_CHATGPT_ACCOUNT_ID: 'acc-1', HARNESS_PROXY_UPSTREAM: `http://127.0.0.1:${port}` }));
  const base = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  try {
    const ok = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer harness-proxy-placeholder', 'content-type': 'application/json' }, body: JSON.stringify({ ...responses, store: true }) });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('data: {}\n\n');
    expect(seen.path).toBe('/backend-api/codex/responses');
    expect(seen.headers?.authorization).toBe(`Bearer ${token}`);
    expect(seen.headers?.['chatgpt-account-id']).toBe('acc-1');
    expect(JSON.parse(seen.body ?? '{}').store).toBe(false);
    const refused = await fetch(`${base}/v1/files`, { method: 'POST', body: '{}' });
    expect(refused.status).toBe(403);
  } finally { proxy.close(); upstream.close(); }
});
