import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildBugBundle, buildReplayPlan, hostAllowed, jiraMarkdown, parseHar, verifyTrace,
  type MaskOptions,
} from '@traceforge/core';
import { loadConfig, type ServerConfig, type SiteConfig } from './config.js';
import { payloadToTrace, RateLimiter, type SdkPayload } from './ingest.js';
import { JiraClient, shouldCommentAt } from './jira.js';
import { Store, type Incident } from './store.js';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');
const INGEST_LIMIT = 256 * 1024;
const ADMIN_LIMIT = 1024 * 1024;
const HAR_LIMIT = 25 * 1024 * 1024;

export interface StartOptions {
  dir: string;
  port?: number;
  /** For tests: config object instead of the file. */
  config?: ServerConfig;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'Body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const isText = typeof body === 'string';
  res.writeHead(status, {
    'content-type': isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(isText ? body : JSON.stringify(body));
}

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function sendFile(res: http.ServerResponse, file: string, type: string, extra: Record<string, string> = {}) {
  const full = path.join(PUBLIC_DIR, file);
  if (!fs.existsSync(full)) return send(res, 404, 'Not found');
  res.writeHead(200, { 'content-type': type, ...extra });
  fs.createReadStream(full).pipe(res);
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function parseCookies(header = '') {
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function clientIp(req: http.IncomingMessage) {
  return req.socket.remoteAddress ?? 'unknown';
}

export function createApp(cfg: ServerConfig, store: Store, opts: { fetchImpl?: typeof fetch; log?: (m: string) => void } = {}) {
  const log = opts.log ?? ((m: string) => console.log(m));
  const limiter = new RateLimiter(cfg.rateLimitPerMinute);
  const mask: MaskOptions = { mode: cfg.masking.mode, keepKeys: cfg.masking.keepKeys };
  const jira = cfg.jira ? new JiraClient(cfg.jira, opts.fetchImpl) : undefined;
  const sessionValue = crypto.createHmac('sha256', cfg.adminToken).update('traceforge-admin-session').digest('base64url');
  const pending = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    pending.add(p);
    p.catch((e) => log(`background task failed: ${(e as Error).message}`)).finally(() => pending.delete(p));
  };

  function siteForKey(key: string): SiteConfig | undefined {
    return cfg.sites.find((s) => safeEqual(s.key, key));
  }

  function originAllowed(site: SiteConfig, origin: string): URL | null {
    try {
      const u = new URL(origin);
      if (!/^https?:$/.test(u.protocol)) return null;
      const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
      return hostAllowed(u.hostname, [site.domain, ...(site.extraHosts ?? [])]) || (local && site.domain === 'localhost') ? u : null;
    } catch {
      return null;
    }
  }

  function isAdmin(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization ?? '';
    if (auth.startsWith('Bearer ') && safeEqual(auth.slice(7), cfg.adminToken)) return true;
    const c = parseCookies(req.headers.cookie)['tf_admin'];
    return Boolean(c) && safeEqual(c, sessionValue);
  }

  function bundleFor(inc: Incident) {
    const trace = store.getTrace(inc.sampleTraceId);
    if (!trace) throw new HttpError(410, 'Sample trace was purged');
    return { trace, files: buildBugBundle(trace, store.getHar(inc.sampleTraceId)) };
  }

  async function createJira(inc: Incident) {
    if (!jira?.ready || inc.jira) return inc.jira;
    const { trace, files } = bundleFor(inc);
    const md = jiraMarkdown(trace, Object.keys(files).filter((f) => f !== 'trace.json'));
    const dash = `${cfg.publicUrl.replace(/\/+$/, '')}/#/incident/${inc.fingerprint}`;
    const site = cfg.sites.find((s) => s.domain === inc.siteDomain);
    const issue = await jira.createIssue(md.summary, `${md.description}\n\nTraceForge: ${dash}`, site?.jiraProjectKey);
    inc.jira = { key: issue.key, url: issue.url, createdAt: new Date().toISOString(), lastCommentAtOccurrence: inc.occurrences };
    store.saveIncident(inc);
    const attach: Record<string, string> = {};
    for (const name of ['api.spec.ts', 'ui.spec.ts', 'case.md', 'repro.sh', 'mock.har']) if (files[name]) attach[name] = files[name];
    await jira.attach(issue.key, attach).catch((e) => log(`Jira attach failed: ${(e as Error).message}`));
    log(`Jira ${issue.key} created for ${inc.fingerprint}`);
    return inc.jira;
  }

  function afterRecord(inc: Incident, isNew: boolean, regressed: boolean) {
    if (!jira?.ready) return;
    if (isNew && cfg.jira?.autoCreate) track(createJira(inc));
    else if (inc.jira && regressed) {
      track(jira.comment(inc.jira.key, `*TraceForge:* this bug came back after it was verified as fixed. Seen ${inc.occurrences} times in total, last on ${inc.lastSeen}.`));
    } else if (inc.jira && shouldCommentAt(inc.occurrences)) {
      inc.jira.lastCommentAtOccurrence = inc.occurrences;
      store.saveIncident(inc);
      track(jira.comment(inc.jira.key, `*TraceForge:* seen ${inc.occurrences} times now (environments: ${inc.environments.join(', ')}). Last: ${inc.lastSeen}.`));
    }
  }

  async function handleIngest(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    const origin = String(req.headers.origin ?? '');
    const key = String(req.headers['x-tf-key'] ?? url.searchParams.get('key') ?? '');
    const site = key ? siteForKey(key) : undefined;
    const allowed = site && origin ? originAllowed(site, origin) : null;
    const cors: Record<string, string> = allowed
      ? { 'access-control-allow-origin': allowed.origin, vary: 'Origin', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-tf-key', 'access-control-max-age': '600' }
      : {};
    if (req.method === 'OPTIONS') {
      // The key is not sent on a preflight, so allow any configured site's domain here; POST checks the key.
      const pre = cfg.sites.map((s) => originAllowed(s, origin)).find(Boolean);
      if (!pre) return send(res, 403, { error: 'origin not allowed' });
      res.writeHead(204, { 'access-control-allow-origin': pre.origin, vary: 'Origin', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, x-tf-key', 'access-control-max-age': '600' });
      return res.end();
    }
    if (!site) return send(res, 401, { error: 'unknown site key' }, cors);
    if (!allowed) return send(res, 403, { error: `origin not allowed for ${site.domain}` }, cors);
    if (!limiter.allow(`${site.key}|${clientIp(req)}`)) return send(res, 429, { error: 'rate limited' }, cors);
    const raw = await readBody(req, INGEST_LIMIT);
    let body: SdkPayload;
    try {
      body = JSON.parse(raw);
    } catch {
      return send(res, 400, { error: 'invalid JSON' }, cors);
    }
    let trace;
    try {
      trace = payloadToTrace(body, allowed.hostname, allowed.origin, mask);
    } catch (e) {
      return send(res, 400, { error: (e as Error).message }, cors);
    }
    const { incident, isNew, regressed } = store.record(trace);
    afterRecord(incident, isNew, regressed);
    return send(res, 202, { ok: true, fingerprint: incident.fingerprint, isNew, occurrences: incident.occurrences }, cors);
  }

  async function json<T>(req: http.IncomingMessage, limit = ADMIN_LIMIT): Promise<T> {
    const raw = await readBody(req, limit);
    if (!raw) return {} as T;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new HttpError(400, 'invalid JSON');
    }
  }

  function getIncident(fp: string): Incident {
    const inc = store.incidents.get(fp);
    if (!inc) throw new HttpError(404, 'incident not found');
    return inc;
  }

  async function handleAdmin(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (!isAdmin(req)) return send(res, 401, { error: 'login required' });
    // Writes must come from our own page (custom header blocks cross-site form posts).
    if (req.method !== 'GET' && req.headers['x-tf-admin'] !== '1' && !String(req.headers.authorization ?? '').startsWith('Bearer ')) {
      return send(res, 403, { error: 'missing X-TF-Admin header' });
    }
    const parts = url.pathname.split('/').filter(Boolean); // api, incidents, fp, action
    if (req.method === 'GET' && url.pathname === '/api/incidents') {
      return send(res, 200, { incidents: store.list(), jira: Boolean(jira?.ready), verifyEnvs: Object.entries(cfg.verify).filter(([k, v]) => k !== 'auth' && v).map(([k]) => k) });
    }
    if (req.method === 'GET' && url.pathname === '/api/setup') {
      const base = cfg.publicUrl.replace(/\/+$/, '');
      return send(res, 200, {
        publicUrl: base,
        sites: cfg.sites.map((s) => ({
          domain: s.domain,
          snippet: `<script src="${base}/sdk.js" data-key="${s.key}" data-endpoint="${base}/ingest" defer></script>`,
        })),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/import-har') {
      const raw = await readBody(req, HAR_LIMIT);
      let result;
      try {
        result = parseHar(raw, mask);
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      const { incident, isNew, regressed } = store.record(result.trace, result.maskedHar);
      if (isNew) {
        incident.hasHar = true;
        store.saveIncident(incident);
      }
      afterRecord(incident, isNew, regressed);
      return send(res, 201, { fingerprint: incident.fingerprint, isNew, occurrences: incident.occurrences });
    }
    if (parts[0] === 'api' && parts[1] === 'incidents' && parts[2]) {
      const inc = getIncident(parts[2]);
      const action = parts[3];
      if (req.method === 'GET' && !action) {
        const { trace, files } = bundleFor(inc);
        return send(res, 200, { incident: inc, trace, files: Object.keys(files), slots: buildReplayPlan(trace).slots });
      }
      if (req.method === 'GET' && action === 'files' && parts[4]) {
        const { files } = bundleFor(inc);
        const name = parts[4];
        if (!Object.hasOwn(files, name)) throw new HttpError(404, 'no such file');
        return send(res, 200, files[name], {
          'content-type': 'text/plain; charset=utf-8',
          'content-disposition': `${url.searchParams.has('download') ? 'attachment' : 'inline'}; filename="${name}"`,
        });
      }
      if (req.method === 'POST' && action === 'jira') {
        if (!jira?.ready) throw new HttpError(400, 'Jira is not set up. Add "jira" to the config and set JIRA_API_TOKEN.');
        const j = await createJira(inc);
        return send(res, 200, { jira: j });
      }
      if (req.method === 'POST' && action === 'status') {
        const b = await json<{ status?: string }>(req);
        if (!['open', 'ignored', 'fixed'].includes(b.status ?? '')) throw new HttpError(400, 'status must be open, ignored or fixed');
        inc.status = b.status as Incident['status'];
        store.saveIncident(inc);
        return send(res, 200, { incident: inc });
      }
      if (req.method === 'POST' && action === 'verify') {
        const b = await json<{ env?: string }>(req);
        const env = b.env ?? 'staging';
        const apiUrl = (cfg.verify as Record<string, string | undefined>)[env];
        if (!apiUrl || env === 'auth') throw new HttpError(400, `No API URL for "${env}". Set verify.${env} in the config.`);
        const { trace } = bundleFor(inc);
        const plan = buildReplayPlan(trace);
        const data: Record<string, string> = {};
        for (const sl of plan.slots) if (process.env[sl.env]) data[sl.name] = process.env[sl.env] as string;
        const result = await verifyTrace(trace, { apiUrl, environment: env, auth: cfg.verify.auth, data, fetchImpl: opts.fetchImpl });
        inc.verifyRuns = [{ ...result, by: 'dashboard' }, ...inc.verifyRuns].slice(0, 20);
        if (result.verdict === 'fixed') inc.status = 'fixed';
        store.saveIncident(inc);
        if (jira?.ready && inc.jira) {
          const lines = result.steps.map((st) => `- ${st.passed ? 'PASS' : st.skipped ? 'SKIP' : 'FAIL'} ${st.method} ${st.path} → ${st.status || '-'} (${st.note})`);
          track(
            jira.comment(inc.jira.key, `*TraceForge verify on ${env}:* ${result.verdict.toUpperCase()}\n${result.summary}\n${lines.join('\n')}`).then(async () => {
              if (result.verdict === 'fixed' && cfg.jira?.verifiedTransition) await jira.transition(inc.jira!.key, cfg.jira.verifiedTransition);
            }),
          );
        }
        return send(res, 200, { result, incident: inc });
      }
    }
    throw new HttpError(404, 'not found');
  }

  const handler = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (url.pathname === '/health') return send(res, 200, { ok: true, version: '0.1.0' });
      if (url.pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      if (url.pathname === '/sdk.js' && req.method === 'GET') {
        return sendFile(res, 'sdk.js', 'application/javascript; charset=utf-8', { 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' });
      }
      if (url.pathname === '/ingest') return await handleIngest(req, res, url);
      if (url.pathname.startsWith('/api/')) return await handleAdmin(req, res, url);
      if (url.pathname === '/login' && req.method === 'POST') {
        const form = new URLSearchParams(await readBody(req, 4096));
        if (!safeEqual(form.get('token') ?? '', cfg.adminToken)) {
          res.writeHead(303, { location: '/?error=1' });
          return res.end();
        }
        const secure = cfg.publicUrl.startsWith('https') ? '; Secure' : '';
        res.writeHead(303, { location: '/', 'set-cookie': `tf_admin=${sessionValue}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secure}` });
        return res.end();
      }
      if (url.pathname === '/logout' && req.method === 'POST') {
        res.writeHead(303, { location: '/', 'set-cookie': 'tf_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
        return res.end();
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        return sendFile(res, isAdmin(req) ? 'index.html' : 'login.html', 'text/html; charset=utf-8', SECURITY_HEADERS);
      }
      if (req.method === 'GET' && (url.pathname === '/app.js' || url.pathname === '/style.css')) {
        return sendFile(res, url.pathname.slice(1), url.pathname.endsWith('.js') ? 'application/javascript; charset=utf-8' : 'text/css; charset=utf-8', SECURITY_HEADERS);
      }
      return send(res, 404, 'Not found');
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) log(`error ${req.method} ${url.pathname}: ${(e as Error).stack}`);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'internal error' : (e as Error).message });
    }
  };
  return { handler, settle: () => Promise.allSettled([...pending]) };
}

export async function startServer(opts: StartOptions) {
  const log = opts.log ?? ((m: string) => console.log(m));
  const cfg = opts.config ?? loadConfig(opts.dir);
  const store = new Store(opts.dir);
  const app = createApp(cfg, store, { fetchImpl: opts.fetchImpl, log });
  const server = http.createServer((req, res) => void app.handler(req, res));
  server.requestTimeout = 30_000;
  const port = opts.port ?? cfg.port;
  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve));
  const actual = (server.address() as { port: number }).port;
  const purge = setInterval(() => store.purge(cfg.retentionDays), 6 * 3600_000);
  purge.unref();
  log(`TraceForge collector on http://localhost:${actual}  (sites: ${cfg.sites.map((s) => s.domain).join(', ')}; Jira: ${cfg.jira ? 'on' : 'off'})`);
  return { server, store, port: actual, settle: app.settle, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
