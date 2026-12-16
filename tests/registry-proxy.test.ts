import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { findPoms, githubPackagesRepositories, mavenWorkerSettings, parseRegistries, redirectTarget, registryHeaders, registryProxyOptions,
  registryTarget, requestLine, startRegistryProxy } from '../src/registry-proxy.js';

const token = 'ghs_fixture-not-a-real-token-0123456789';
const all = ['registry.npmjs.org', 'repo.maven.apache.org', 'repo1.maven.org', 'maven.pkg.github.com', 'npm.pkg.github.com'];
const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r)))); });

it('takes only allowlisted registries from the request and never widens the list', () => {
  expect(parseRegistries(all.join(','))).toEqual({ hosts: all, ignored: [] });
  expect(parseRegistries(' registry.npmjs.org, REGISTRY.npmjs.org example.com,,evil.test ')).toEqual({ hosts: ['registry.npmjs.org'], ignored: ['example.com', 'evil.test'] });
  expect(parseRegistries('')).toEqual({ hosts: [], ignored: [] });
});
it('forwards only reads to an allowed host named in the first path segment', () => {
  const hosts = ['registry.npmjs.org'];
  expect(registryTarget('GET', '/registry.npmjs.org/left-pad', hosts)).toEqual({ host: 'registry.npmjs.org', path: '/left-pad' });
  expect(registryTarget('HEAD', '/registry.npmjs.org', hosts)).toEqual({ host: 'registry.npmjs.org', path: '/' });
  expect(registryTarget('GET', '/registry.npmjs.org/@scope%2fx?write=true', hosts)).toEqual({ host: 'registry.npmjs.org', path: '/@scope%2fx?write=true' });
  for (const method of ['PUT', 'POST', 'DELETE', 'CONNECT', undefined]) expect(registryTarget(method, '/registry.npmjs.org/x', hosts)).toEqual({ refused: 'method' });
  expect(registryTarget('GET', '/example.com/x', hosts)).toEqual({ refused: 'host' });
  expect(registryTarget('GET', '/repo1.maven.org/x', hosts)).toEqual({ refused: 'host' });
  for (const url of ['https://example.com/x', 'example.com:443', '/', '//registry.npmjs.org/x', '/registry.npmjs.org@example.com/x', undefined]) {
    expect(registryTarget('GET', url, hosts)).toHaveProperty('refused');
  }
});
it('adds the read token on GitHub Packages only, and passes no client credential', () => {
  const client: IncomingHttpHeaders = { accept: 'application/json', authorization: 'Bearer worker-chosen', cookie: 'c', 'user-agent': 'npm/11' };
  const credential = { user: 'actor', token };
  expect(registryHeaders(client, 'registry.npmjs.org', credential)).toEqual({ accept: 'application/json', 'user-agent': 'npm/11' });
  expect(registryHeaders(client, 'maven.pkg.github.com', credential).authorization).toBe(`Basic ${Buffer.from(`actor:${token}`).toString('base64')}`);
  expect(registryHeaders(client, 'npm.pkg.github.com', credential).authorization).toBe(`Bearer ${token}`);
  expect(registryHeaders(client, 'maven.pkg.github.com')).toEqual({ accept: 'application/json', 'user-agent': 'npm/11' });
});
it('follows redirects only over HTTPS to allowed hosts and GitHub download hosts', () => {
  const from = { host: 'maven.pkg.github.com', path: '/o/r/g/a/1/a-1.jar' };
  expect(redirectTarget('https://pkg-containers.githubusercontent.com/ghcr1/blobs/x?sig=1', from, all)).toEqual({ host: 'pkg-containers.githubusercontent.com', path: '/ghcr1/blobs/x?sig=1' });
  expect(redirectTarget('/o/r/other', from, all)).toEqual({ host: 'maven.pkg.github.com', path: '/o/r/other' });
  for (const location of ['http://pkg-containers.githubusercontent.com/x', 'https://example.com/x', 'https://evil.githubusercontent.com.example.com/x',
    'https://user:pw@objects.githubusercontent.com/x', 'https://objects.githubusercontent.com:8443/x', undefined, 'http://[']) {
    expect(redirectTarget(location, from, all)).toBeNull();
  }
});
it('logs status, method, host and path start, without query or control characters', () => {
  expect(requestLine(200, 'GET', 'registry.npmjs.org', '/left-pad?token=x')).toBe('200 GET registry.npmjs.org/left-pad');
  expect(requestLine(404, 'GET', 'repo1.maven.org', `/a\nb/${'x'.repeat(200)}`)).toMatch(/^404 GET repo1\.maven\.org\/ab\/x+\.\.\.$/);
});
it('reads its configuration from the environment only in the expected shape', () => {
  expect(registryProxyOptions({ HARNESS_REGISTRIES: 'registry.npmjs.org' })).toEqual({ hosts: ['registry.npmjs.org'] });
  expect(registryProxyOptions({ HARNESS_REGISTRIES: 'maven.pkg.github.com', HARNESS_PACKAGES_TOKEN: token, HARNESS_PACKAGES_USER: 'actor[bot]' }).credential).toEqual({ user: 'actor[bot]', token });
  // A stateless installation token (ghs_<app id>_<JWT>, about 520 characters) is accepted.
  const statelessToken = `ghs_123456_${'header'.repeat(3)}.${'a'.repeat(400)}.${'b'.repeat(90)}`;
  expect(registryProxyOptions({ HARNESS_REGISTRIES: 'npm.pkg.github.com', HARNESS_PACKAGES_TOKEN: statelessToken, HARNESS_PACKAGES_USER: 'app-name[bot]' }).credential).toEqual({ user: 'app-name[bot]', token: statelessToken });
  expect(() => registryProxyOptions({ HARNESS_REGISTRIES: 'registry.npmjs.org', HARNESS_PACKAGES_TOKEN: 'x'.repeat(4097), HARNESS_PACKAGES_USER: 'a' })).toThrow('token');
  expect(() => registryProxyOptions({ HARNESS_REGISTRIES: 'example.com' })).toThrow('No allowed registry');
  expect(() => registryProxyOptions({ HARNESS_REGISTRIES: 'registry.npmjs.org', HARNESS_PACKAGES_TOKEN: 'short', HARNESS_PACKAGES_USER: 'a' })).toThrow('token');
  expect(() => registryProxyOptions({ HARNESS_REGISTRIES: 'registry.npmjs.org', HARNESS_PACKAGES_TOKEN: token, HARNESS_PACKAGES_USER: 'a b' })).toThrow('user');
  expect(() => registryProxyOptions({ HARNESS_REGISTRIES: 'registry.npmjs.org', HARNESS_REGISTRY_UPSTREAM: 'http://example.com:80' })).toThrow('upstream');
  expect(registryProxyOptions({ HARNESS_REGISTRIES: 'registry.npmjs.org', HARNESS_REGISTRY_UPSTREAM: 'http://127.0.0.1:8080' }).upstream).toEqual({ host: '127.0.0.1', port: 8080 });
});
it('writes Maven mirrors for Central and the project\'s GitHub Packages repositories, without a credential', () => {
  const pom = `<project><repositories><!-- <repository><id>old</id><url>https://maven.pkg.github.com/o/old</url></repository> -->
    <repository><id>github</id><url>https://maven.pkg.github.com/munichdeveloper/controla</url></repository>
    <repository><id>other</id><url>https://example.com/maven</url></repository></repositories>
    <pluginRepositories><pluginRepository><id>gh-plugins</id><url>https://maven.pkg.github.com/o/plugins/</url></pluginRepository></pluginRepositories></project>`;
  expect(githubPackagesRepositories([pom, '<repository><id>github</id><url>https://maven.pkg.github.com/o/second</url></repository>'])).toEqual([
    { id: 'github', path: '/munichdeveloper/controla' }, { id: 'gh-plugins', path: '/o/plugins' }]);
  const settings = mavenWorkerSettings([pom], 4321, all);
  expect(settings).toContain('<mirrorOf>central</mirrorOf>\n      <url>http://127.0.0.1:4321/repo.maven.apache.org/maven2</url>');
  expect(settings).toContain('<id>harness-github</id>\n      <mirrorOf>github</mirrorOf>\n      <url>http://127.0.0.1:4321/maven.pkg.github.com/munichdeveloper/controla</url>');
  expect(settings).not.toMatch(/password|server|example\.com|old/);
  expect(mavenWorkerSettings([pom], 4321, ['repo1.maven.org'])).toContain('http://127.0.0.1:4321/repo1.maven.org/maven2');
  expect(mavenWorkerSettings([pom], 4321, ['registry.npmjs.org'])).not.toContain('<mirror>');
});
it('finds pom files of a checkout without dependency directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'poms-'));
  for (const dir of ['backend', 'node_modules/x', '.git', 'a/b/c/d']) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['pom.xml', 'backend/pom.xml', 'node_modules/x/pom.xml', '.git/pom.xml', 'a/b/c/d/pom.xml']) writeFileSync(join(root, file), '<project/>');
  expect(findPoms(root).map(f => f.slice(root.length))).toEqual(['/backend/pom.xml', '/pom.xml']);
});

function get(port: number, path: string, method = 'GET', headers: Record<string, string> = {}): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
      const chunks: Buffer[] = []; res.on('data', c => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on('error', reject); req.end();
  });
}
it('proxies reads, adds the token, follows an allowed redirect without it and refuses the rest', async () => {
  const seen: { path: string; authorization?: string }[] = [];
  const upstream = createServer((req, res) => {
    seen.push({ path: req.url ?? '', ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
    if (req.url === '/maven.pkg.github.com/o/r/a.jar') { res.writeHead(302, { location: 'https://pkg-containers.githubusercontent.com/blob/a?x=1' }); res.end(); return; }
    if (req.url === '/maven.pkg.github.com/o/r/bad.jar') { res.writeHead(302, { location: 'https://example.com/steal' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': 'a=b', etag: '"1"' }); res.end(`ok ${req.url}`);
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r)); servers.push(upstream);
  const lines: string[] = [];
  const proxy = await startRegistryProxy({ hosts: all, credential: { user: 'actor', token }, upstream: { host: '127.0.0.1', port: (upstream.address() as AddressInfo).port }, log: l => lines.push(l) });
  servers.push(proxy);
  const port = (proxy.address() as AddressInfo).port;
  const plain = await get(port, '/registry.npmjs.org/left-pad', 'GET', { authorization: 'Bearer worker' });
  expect(plain).toMatchObject({ status: 200, body: 'ok /registry.npmjs.org/left-pad' });
  expect(plain.headers['set-cookie']).toBeUndefined(); expect(plain.headers.etag).toBe('"1"');
  const jar = await get(port, '/maven.pkg.github.com/o/r/a.jar');
  expect(jar).toMatchObject({ status: 200, body: 'ok /pkg-containers.githubusercontent.com/blob/a?x=1' });
  expect((await get(port, '/maven.pkg.github.com/o/r/bad.jar')).status).toBe(502);
  expect((await get(port, '/example.com/x')).status).toBe(403);
  expect((await get(port, '/registry.npmjs.org/x', 'PUT')).status).toBe(403);
  expect(seen).toEqual([
    { path: '/registry.npmjs.org/left-pad' },
    { path: '/maven.pkg.github.com/o/r/a.jar', authorization: `Basic ${Buffer.from(`actor:${token}`).toString('base64')}` },
    { path: '/pkg-containers.githubusercontent.com/blob/a?x=1' },
    { path: '/maven.pkg.github.com/o/r/bad.jar', authorization: `Basic ${Buffer.from(`actor:${token}`).toString('base64')}` }]);
  expect(lines.join('\n')).not.toContain(token);
  expect(lines.join('\n')).not.toContain(Buffer.from(`actor:${token}`).toString('base64'));
  expect(lines).toContain('200 GET registry.npmjs.org/left-pad');
  expect(lines.some(l => l.startsWith('Refused') && l.endsWith(': host'))).toBe(true);
});
