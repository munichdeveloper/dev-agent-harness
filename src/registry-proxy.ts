// Registry proxy for one coding run whose request carries the Software Factory's registries entry. It runs as the
// runner account and listens on 127.0.0.1 only; the worker account may reach this port and nothing else outside its
// own loopback, so it needs no DNS. A request names its registry in the first path segment
// (http://127.0.0.1:<port>/registry.npmjs.org/<path>): only read requests (GET, HEAD) to the hosts of the fixed allowlist
// pass, over HTTPS. For GitHub Packages the proxy adds the job's read token itself, so the token never reaches the
// worker's files, environment or commands. Redirects (GitHub Packages answers downloads with one) are followed here,
// to allowed hosts and GitHub's download hosts only, without the token.
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The registries a worker may reach; the same list as the Software Factory's `registryAllowlist`. */
export const registryAllowlist = ['registry.npmjs.org', 'repo.maven.apache.org', 'repo1.maven.org', 'maven.pkg.github.com', 'npm.pkg.github.com'] as const;
export type Registry = typeof registryAllowlist[number];
const packagesHosts = new Set<string>(['maven.pkg.github.com', 'npm.pkg.github.com']);
/** Hosts a registry may redirect a download to (GitHub Packages stores files there); reached without the token. */
export const redirectHost = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.githubusercontent\.com$/;
const forwardedHeaders = ['accept', 'accept-encoding', 'user-agent', 'if-none-match', 'if-modified-since', 'npm-command', 'npm-session'];
const returnedHeaders = ['content-type', 'content-length', 'content-encoding', 'etag', 'last-modified', 'cache-control', 'date', 'x-checksum-sha1', 'x-checksum-md5'];
const maxRedirects = 5;
const maxLogLines = 2000;

/**
 * The hosts of a `registries` value (comma or space separated) that are on the allowlist, without duplicates, and the
 * ones that are not (ignored, reported by the caller). The Factory sends its own list; the harness never widens it.
 */
export function parseRegistries(value: string): { hosts: Registry[]; ignored: string[] } {
  const hosts: Registry[] = [], ignored: string[] = [];
  for (const item of value.split(/[\s,]+/).filter(Boolean)) {
    const host = item.toLowerCase();
    if ((registryAllowlist as readonly string[]).includes(host)) { if (!hosts.includes(host as Registry)) hosts.push(host as Registry); }
    else if (!ignored.includes(item)) ignored.push(item.slice(0, 100));
  }
  return { hosts, ignored };
}

/** Where a request goes, or why it is refused. The path keeps its query; the host comes from the fixed list only. */
export function registryTarget(method: string | undefined, url: string | undefined, hosts: readonly string[]): { host: string; path: string } | { refused: string } {
  if (method !== 'GET' && method !== 'HEAD') return { refused: 'method' };
  const match = /^\/([a-z0-9.-]+)(\/[^#]*)?$/.exec(url ?? '');
  if (!match) return { refused: 'path' };
  if (!hosts.includes(match[1]!)) return { refused: 'host' };
  return { host: match[1]!, path: match[2] ?? '/' };
}

export interface PackagesCredential { user: string; token: string }
/** The headers sent upstream: a fixed set from the client, plus the read token for GitHub Packages on its own hosts. */
export function registryHeaders(headers: IncomingHttpHeaders, host: string, credential?: PackagesCredential): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of forwardedHeaders) { const value = headers[name]; if (typeof value === 'string') result[name] = value; }
  if (credential && packagesHosts.has(host)) {
    result.authorization = host === 'npm.pkg.github.com' ? `Bearer ${credential.token}` : `Basic ${Buffer.from(`${credential.user}:${credential.token}`).toString('base64')}`;
  }
  return result;
}

/** The next hop of a redirect, or null when it leaves the allowed hosts. Only HTTPS; the token never follows. */
export function redirectTarget(location: string | undefined, from: { host: string; path: string }, hosts: readonly string[]): { host: string; path: string } | null {
  if (!location) return null;
  let next: URL;
  try { next = new URL(location, `https://${from.host}${from.path}`); } catch { return null; }
  if (next.protocol !== 'https:' || next.port || next.username || next.password) return null;
  if (!hosts.includes(next.hostname) && !redirectHost.test(next.hostname)) return null;
  return { host: next.hostname, path: `${next.pathname}${next.search}` };
}

/** One printable, bounded log line per request: status, method, host and the start of the path; never a header. */
export function requestLine(status: number | string, method: string, host: string, path: string): string {
  const shown = path.split('?')[0]!.replace(/[^\x21-\x7e]+/g, '');
  return `${status} ${method} ${host}${shown.length > 160 ? `${shown.slice(0, 160)}...` : shown}`;
}

const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const unxml = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
/** Repository ids and paths of <repository> / <pluginRepository> entries on GitHub Packages, first one per id wins. */
export function githubPackagesRepositories(poms: readonly string[]): { id: string; path: string }[] {
  const found: { id: string; path: string }[] = [];
  for (const pom of poms) {
    const text = pom.replace(/<!--[\s\S]*?-->/g, '');
    for (const block of text.matchAll(/<(repository|pluginRepository)>([\s\S]*?)<\/\1>/g)) {
      const id = /<id>\s*([^<]*?)\s*<\/id>/.exec(block[2]!)?.[1], url = /<url>\s*([^<]*?)\s*<\/url>/.exec(block[2]!)?.[1];
      const path = url ? /^https:\/\/maven\.pkg\.github\.com(\/[A-Za-z0-9._/-]+?)\/?$/.exec(unxml(url))?.[1] : undefined;
      if (id && path && /^[A-Za-z0-9._-]{1,100}$/.test(unxml(id)) && !found.some(r => r.id === unxml(id))) found.push({ id: unxml(id), path });
    }
  }
  return found;
}
/**
 * The worker's Maven settings: mirrors that send Maven Central and the project's GitHub Packages repositories through
 * the proxy. It holds no credential; the proxy adds the token. Other repositories stay unreachable.
 */
export function mavenWorkerSettings(poms: readonly string[], port: number, hosts: readonly string[]): string {
  const base = `http://127.0.0.1:${port}`, mirrors: { id: string; of: string; url: string }[] = [];
  const central = hosts.includes('repo.maven.apache.org') ? 'repo.maven.apache.org' : hosts.includes('repo1.maven.org') ? 'repo1.maven.org' : '';
  if (central) mirrors.push({ id: 'harness-central', of: 'central', url: `${base}/${central}/maven2` });
  if (hosts.includes('maven.pkg.github.com')) {
    for (const repository of githubPackagesRepositories(poms)) mirrors.push({ id: `harness-${repository.id}`, of: repository.id, url: `${base}/maven.pkg.github.com${repository.path}` });
  }
  const entries = mirrors.map(m => `    <mirror>\n      <id>${xml(m.id)}</id>\n      <mirrorOf>${xml(m.of)}</mirrorOf>\n      <url>${xml(m.url)}</url>\n    </mirror>\n`).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<settings>\n  <mirrors>\n${entries}  </mirrors>\n</settings>\n`;
}
/** pom.xml files of a checkout up to three levels deep, without dependency and VCS directories. */
export function findPoms(root: string, depth = 3): string[] {
  const result: string[] = [];
  const walk = (directory: string, level: number) => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isFile() && entry.name === 'pom.xml') result.push(join(directory, entry.name));
      else if (entry.isDirectory() && level < depth && !['node_modules', '.git', 'target'].includes(entry.name)) walk(join(directory, entry.name), level + 1);
    }
  };
  walk(root, 1);
  return result.sort();
}

export interface RegistryProxyOptions {
  hosts: readonly string[];
  credential?: PackagesCredential;
  /** Tests only: send every request to this local server instead of the registry host (the host stays in the path log). */
  upstream?: { host: string; port: number };
  log?: (line: string) => void;
}
export function registryProxyOptions(env: Record<string, string | undefined>): RegistryProxyOptions {
  const { hosts, ignored } = parseRegistries(env.HARNESS_REGISTRIES ?? '');
  if (!hosts.length) throw new Error('No allowed registry');
  if (ignored.length) console.log(`Ignored registries outside the allowlist: ${ignored.join(', ')}`);
  const token = env.HARNESS_PACKAGES_TOKEN ?? '', user = env.HARNESS_PACKAGES_USER ?? '';
  // GitHub App installation tokens (also the job token) are stateless JWTs of about 520 characters since October 2026.
  if (token && !/^[\x21-\x7e]{20,4096}$/.test(token)) throw new Error('Packages token rejected');
  if (token && !/^[A-Za-z0-9._[\]-]{1,100}$/.test(user)) throw new Error('Packages user rejected');
  const credential = token ? { credential: { user, token } } : {};
  if (!env.HARNESS_REGISTRY_UPSTREAM) return { hosts, ...credential };
  const local = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(env.HARNESS_REGISTRY_UPSTREAM);
  if (!local) throw new Error('Registry upstream rejected');
  return { hosts, ...credential, upstream: { host: '127.0.0.1', port: Number(local[1]) } };
}

export function startRegistryProxy({ hosts, credential, upstream, log = console.log }: RegistryProxyOptions): Promise<Server> {
  let lines = 0;
  const note = (line: string) => { if (lines++ < maxLogLines) log(line); else if (lines === maxLogLines + 1) log('Further requests not logged'); };
  const server = createServer((req, res) => {
    req.resume();
    const method = req.method ?? '', target = registryTarget(req.method, req.url, hosts);
    if ('refused' in target) {
      note(`Refused ${method.replace(/[^A-Z]/g, '').slice(0, 10)} ${requestLine('', '', '', (req.url ?? '').slice(0, 200)).trim()}: ${target.refused}`);
      res.writeHead(403, { 'content-type': 'text/plain' }); res.end(`Refused by the harness registry proxy: ${target.refused}\n`);
      return;
    }
    const send = (hop: { host: string; path: string }, redirects: number) => {
      const headers = registryHeaders(req.headers, hop.host, hop.host === target.host ? credential : undefined);
      const options = upstream
        ? { host: upstream.host, port: upstream.port, method, path: `/${hop.host}${hop.path}`, headers }
        : { host: hop.host, port: 443, servername: hop.host, method, path: hop.path, headers };
      const outgoing = (upstream ? httpRequest : httpsRequest)({ ...options, timeout: 120000 }, response => {
        const status = response.statusCode ?? 502;
        if ([301, 302, 303, 307, 308].includes(status)) {
          response.resume();
          const next = redirects < maxRedirects ? redirectTarget(response.headers.location, hop, hosts) : null;
          if (next) { send(next, redirects + 1); return; }
          note(`Refused redirect ${requestLine(status, method, hop.host, hop.path)}`);
          res.writeHead(502, { 'content-type': 'text/plain' }); res.end('Redirect refused by the harness registry proxy\n');
          return;
        }
        note(requestLine(status, method, hop.host, hop.path));
        const returned: Record<string, string> = {};
        for (const name of returnedHeaders) { const value = response.headers[name]; if (typeof value === 'string') returned[name] = value; }
        res.writeHead(status, returned);
        response.pipe(res);
      });
      outgoing.on('timeout', () => outgoing.destroy(new Error('Upstream timeout')));
      outgoing.on('error', error => {
        note(`Upstream unavailable ${requestLine('', method, hop.host, hop.path).trim()}: ${error.message.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 200)}`);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
        res.end();
      });
      outgoing.end();
    };
    send(target, 0);
  });
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server)); });
}

/* c8 ignore start -- process entry point, exercised by scripts/test-claude-run.sh */
async function main() {
  const [command, root, port] = process.argv.slice(2);
  if (command === 'maven-settings') {
    if (!root || !/^[1-9][0-9]{0,4}$/.test(port ?? '')) throw new Error('Usage: maven-settings <checkout> <port>');
    const poms = findPoms(root).map(file => { try { return readFileSync(file, 'utf8').slice(0, 1_000_000); } catch { return ''; } });
    process.stdout.write(mavenWorkerSettings(poms, Number(port), parseRegistries(process.env.HARNESS_REGISTRIES ?? '').hosts));
    return;
  }
  const options = registryProxyOptions(process.env), portFile = process.env.HARNESS_REGISTRY_PORT_FILE ?? '';
  delete process.env.HARNESS_PACKAGES_TOKEN;
  if (!portFile) throw new Error('Registry proxy port file missing');
  const address = (await startRegistryProxy(options)).address();
  if (!address || typeof address === 'string') throw new Error('Registry proxy address unavailable');
  writeFileSync(portFile, `${address.port}\n`, { flag: 'wx', mode: 0o644 });
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main().catch((error: unknown) => {
  // The messages are the proxy's own (never the token); printed so the run log names the cause.
  const reason = error instanceof Error ? error.message.replace(/[^\x20-\x7e]+/g, ' ').slice(0, 200) : 'unknown error';
  console.error(`Registry proxy failed: ${reason}`); process.exitCode = 1;
});
/* c8 ignore stop */
