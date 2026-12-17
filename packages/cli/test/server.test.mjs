import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../dist/server/server.js';
import { cmdFromHar, cmdVerify, parseArgs } from '../dist/cli.js';
import { defaultConfig } from '../dist/server/config.js';
import { toAdf, shouldCommentAt } from '../dist/server/jira.js';
import { checkoutHar, SECRETS } from '../../core/test/fixtures.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tf-'));
const quiet = () => {};

function listen(handler) {
  const s = http.createServer(handler);
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r(s)));
}
const close = (s) => new Promise((r) => { s.closeAllConnections(); s.close(r); });

/** A fake shop API: checkout is broken until `state.fixed` is true. */
async function fakeShop(state) {
  return listen((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/cart/items') return res.end('{"cartId":"c1"}');
      if (req.url.startsWith('/api/checkout/')) {
        if (!state.fixed) { res.writeHead(500); return res.end('{"error":"PAYMENT_GATEWAY_TIMEOUT"}'); }
        return res.end('{"ok":true}');
      }
      res.writeHead(404); res.end('{}');
    });
  });
}

/** A fake Jira Cloud that records calls. */
async function fakeJira() {
  const calls = [];
  const server = await listen((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: b, type: req.headers['content-type'], atl: req.headers['x-atlassian-token'] });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/rest/api/3/issue') return res.end(JSON.stringify({ key: `QA-${100 + calls.length}` }));
      if (req.method === 'GET' && req.url.endsWith('/transitions')) return res.end(JSON.stringify({ transitions: [{ id: '31', name: 'Ready for QA' }] }));
      res.end('{}');
    });
  });
  return { server, calls, url: `http://127.0.0.1:${server.address().port}` };
}

test('parseArgs handles flags, values and positionals', () => {
  const { positional, flags } = parseArgs(['a.har', '--out', 'x', '--all', '--env=staging']);
  assert.deepEqual(positional, ['a.har']);
  assert.deepEqual(flags, { out: 'x', all: true, env: 'staging' });
});

test('CLI: from-har writes the bundle, verify reports still failing then fixed', async () => {
  const dir = tmp();
  const harFile = path.join(dir, 'bug.har');
  fs.writeFileSync(harFile, JSON.stringify(checkoutHar()));
  const lines = [];
  const { folder } = cmdFromHar(harFile, { out: path.join(dir, 'bugs') }, (l) => lines.push(l));
  for (const f of ['bug.md', 'api.spec.ts', 'case.md', 'repro.sh', 'mock.har', 'trace.json', 'README.md', '.env.example']) {
    assert.ok(fs.existsSync(path.join(folder, f)), `missing ${f}`);
  }
  const all = fs.readdirSync(folder).map((f) => fs.readFileSync(path.join(folder, f), 'utf8')).join('\n');
  for (const s of [SECRETS.card, SECRETS.email, SECRETS.jwt, SECRETS.password]) assert.ok(!all.includes(s), `bundle leaked ${s}`);
  assert.match(lines.join('\n'), /POST \/api\/checkout\/:id returns 500/);

  fs.writeFileSync(path.join(folder, '.env'), 'TF_PASSWORD=test-pass # from the test vault\n');
  const state = { fixed: false };
  const shop = await fakeShop(state);
  const api = `http://127.0.0.1:${shop.address().port}`;
  const r1 = await cmdVerify(folder, { api, auth: 'Bearer t' }, quiet);
  assert.equal(r1.verdict, 'still-failing', r1.summary);
  state.fixed = true;
  const r2 = await cmdVerify(folder, { api, auth: 'Bearer t' }, quiet);
  assert.equal(r2.verdict, 'fixed', r2.summary);
  assert.ok(fs.readdirSync(folder).filter((f) => f.startsWith('verify-')).length >= 2);
  await close(shop);
});

function cfgFor(extra = {}) {
  const c = defaultConfig();
  c.sites = [{ domain: 'shop.example.com', key: 'tfpub_testkey_123456' }];
  c.rateLimitPerMinute = 5;
  return { ...c, ...extra };
}

function sdkPayload(orderId = 1231) {
  return {
    sessionId: 'tf_abc',
    page: 'https://stage.shop.example.com/checkout?email=priya.sharma@gmail.com',
    reason: 'POST failed',
    events: [
      { kind: 'navigation', ts: 1, pageUrl: 'https://stage.shop.example.com/checkout' },
      { kind: 'click', ts: 2, label: 'Add to cart', selector: '[data-testid="add"]', role: 'button' },
      { kind: 'request', ts: 3, method: 'POST', url: '/api/cart/items', status: 200, requestBody: { sku: 'MON-240' } },
      { kind: 'click', ts: 4, label: 'Place order', selector: '#pay', role: 'button' },
      { kind: 'request', ts: 5, method: 'POST', url: `/api/checkout/${orderId}`, status: 500,
        requestHeaders: { 'content-type': 'application/json', authorization: 'Bearer abc.def.ghi-raw-token' },
        requestBody: JSON.stringify({ email: SECRETS.email, cardNumber: SECRETS.card, cvv: SECRETS.cvv }),
        responseBody: { error: 'PAYMENT_GATEWAY_TIMEOUT', message: `timeout for order ${orderId}` } },
    ],
  };
}

async function post(base, p, body, headers = {}) {
  const res = await fetch(base + p, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'text/plain', ...headers } });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}

test('server: ingest checks key and origin, masks again, merges duplicates, rate limits', async () => {
  const dir = tmp();
  const srv = await startServer({ dir, port: 0, config: cfgFor(), log: quiet });
  const base = `http://127.0.0.1:${srv.port}`;
  const ok = { origin: 'https://stage.shop.example.com', 'x-tf-key': 'tfpub_testkey_123456' };

  assert.equal((await post(base, '/ingest', sdkPayload(), { origin: ok.origin, 'x-tf-key': 'tfpub_wrong_000000' })).status, 401);
  assert.equal((await post(base, '/ingest', sdkPayload(), { ...ok, origin: 'https://evil-shop.example.com.attacker.io' })).status, 403);
  assert.equal((await post(base, '/ingest', sdkPayload(), { ...ok, origin: 'https://evilshop.example.com' })).status, 403);

  const a = await post(base, '/ingest', sdkPayload(1231), ok);
  assert.equal(a.status, 202);
  assert.equal(a.headers.get('access-control-allow-origin'), 'https://stage.shop.example.com');
  assert.equal(a.body.isNew, true);
  const b = await post(base, '/ingest?key=tfpub_testkey_123456', sdkPayload(1232), { origin: 'https://pr-77.shop.example.com' });
  assert.equal(b.status, 202);
  assert.equal(b.body.isNew, false);
  assert.equal(b.body.occurrences, 2);
  assert.equal(b.body.fingerprint, a.body.fingerprint);

  // Nothing raw on disk.
  const disk = fs.readdirSync(path.join(dir, 'traces')).map((f) => fs.readFileSync(path.join(dir, 'traces', f), 'utf8')).join('');
  for (const s of [SECRETS.card, SECRETS.email, 'abc.def.ghi-raw-token', `"${SECRETS.cvv}"`]) assert.ok(!disk.includes(s), `disk leaked ${s}`);
  const inc = JSON.parse(fs.readFileSync(path.join(dir, 'incidents', `${a.body.fingerprint}.json`), 'utf8'));
  assert.deepEqual(inc.environments.sort(), ['preview', 'staging']);

  // Preflight only for allowed origins.
  const pre = await fetch(`${base}/ingest`, { method: 'OPTIONS', headers: { origin: 'https://evil.io' } });
  assert.equal(pre.status, 403);

  // Rate limit: 5 per minute per key+IP (2 used above).
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await post(base, '/ingest', sdkPayload(), ok)).status);
  assert.ok(codes.includes(429), codes.join(','));
  await srv.close();
});

test('server: admin API needs login; cookie login works; secrets are never returned', async () => {
  const dir = tmp();
  const cfg = cfgFor();
  const srv = await startServer({ dir, port: 0, config: cfg, log: quiet });
  const base = `http://127.0.0.1:${srv.port}`;
  assert.equal((await fetch(`${base}/api/incidents`)).status, 401);
  assert.equal((await fetch(`${base}/api/incidents`, { headers: { authorization: 'Bearer wrong-token-xxxxxxxx' } })).status, 401);
  const login = await fetch(`${base}/login`, { method: 'POST', body: `token=${encodeURIComponent(cfg.adminToken)}`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  const list = await fetch(`${base}/api/incidents`, { headers: { cookie } });
  assert.equal(list.status, 200);
  const text = await list.text();
  assert.ok(!text.includes(cfg.adminToken));
  // Cookie write without the X-TF-Admin header is refused (CSRF guard).
  const har = JSON.stringify(checkoutHar());
  assert.equal((await fetch(`${base}/api/import-har`, { method: 'POST', body: har, headers: { cookie } })).status, 403);
  const imp = await fetch(`${base}/api/import-har`, { method: 'POST', body: har, headers: { cookie, 'x-tf-admin': '1' } });
  assert.equal(imp.status, 201);
  const { fingerprint } = await imp.json();
  const detail = await (await fetch(`${base}/api/incidents/${fingerprint}`, { headers: { cookie } })).json();
  assert.ok(detail.files.includes('mock.har'));
  const spec = await (await fetch(`${base}/api/incidents/${fingerprint}/files/api.spec.ts`, { headers: { cookie } })).text();
  assert.match(spec, /@playwright\/test/);
  assert.equal((await fetch(`${base}/api/incidents/${fingerprint}/files/..%2F..%2Ftraceforge.config.json`, { headers: { cookie } })).status, 404);
  // Dashboard pages carry a strict CSP.
  const page = await fetch(`${base}/`, { headers: { cookie } });
  assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  assert.match(await page.text(), /<main id="view">/);
  assert.match(await (await fetch(`${base}/`)).text(), /Admin token/);
  await srv.close();
});

test('server + Jira: one ticket per bug, comment on repeat, verify comments and transitions', async () => {
  const jira = await fakeJira();
  const state = { fixed: false };
  const shop = await fakeShop(state);
  process.env.TF_PASSWORD = 'unused';
  const cfg = cfgFor({
    rateLimitPerMinute: 100,
    jira: { baseUrl: jira.url, email: 'qa@team.com', apiToken: 'jira-token', projectKey: 'QA', autoCreate: true, verifiedTransition: 'Ready for QA' },
    verify: { staging: `http://127.0.0.1:${shop.address().port}`, auth: 'Bearer test' },
  });
  const srv = await startServer({ dir: tmp(), port: 0, config: cfg, log: quiet });
  const base = `http://127.0.0.1:${srv.port}`;
  const ok = { origin: 'https://stage.shop.example.com', 'x-tf-key': 'tfpub_testkey_123456' };
  const a = await post(base, '/ingest', sdkPayload(1), ok);
  await srv.settle();
  await post(base, '/ingest', sdkPayload(2), ok);
  await srv.settle();
  await post(base, '/ingest', sdkPayload(3), ok);
  await srv.settle();

  const creates = jira.calls.filter((c) => c.method === 'POST' && c.url === '/rest/api/3/issue');
  assert.equal(creates.length, 1, 'one ticket for three errors');
  const issue = JSON.parse(creates[0].body);
  assert.equal(issue.fields.project.key, 'QA');
  assert.equal(issue.fields.description.type, 'doc');
  assert.ok(!creates[0].body.includes(SECRETS.card));
  assert.equal(creates[0].auth, `Basic ${Buffer.from('qa@team.com:jira-token').toString('base64')}`);
  const attach = jira.calls.find((c) => c.url.endsWith('/attachments'));
  assert.equal(attach.atl, 'no-check');
  assert.match(attach.body, /filename="api.spec.ts"/);
  const comments = () => jira.calls.filter((c) => c.url.endsWith('/comment'));
  assert.equal(comments().length, 1, 'comment at the 2nd occurrence only');

  const auth = { authorization: `Bearer ${cfg.adminToken}`, 'content-type': 'application/json' };
  const v1 = await (await fetch(`${base}/api/incidents/${a.body.fingerprint}/verify`, { method: 'POST', body: '{"env":"staging"}', headers: auth })).json();
  assert.equal(v1.result.verdict, 'still-failing', v1.result.summary);
  state.fixed = true;
  const v2 = await (await fetch(`${base}/api/incidents/${a.body.fingerprint}/verify`, { method: 'POST', body: '{"env":"staging"}', headers: auth })).json();
  assert.equal(v2.result.verdict, 'fixed', v2.result.summary);
  assert.equal(v2.incident.status, 'fixed');
  await srv.settle();
  assert.ok(jira.calls.some((c) => c.url.endsWith('/transitions') && c.method === 'POST' && c.body.includes('"31"')));
  assert.match(comments().at(-1).body, /FIXED/);

  // The bug comes back: reopened as regressed, with a Jira comment.
  const back = await post(base, '/ingest', sdkPayload(9), ok);
  await srv.settle();
  const inc = (await (await fetch(`${base}/api/incidents/${back.body.fingerprint}`, { headers: auth })).json()).incident;
  assert.equal(inc.status, 'regressed');
  assert.match(comments().at(-1).body, /came back/);
  await srv.close();
  await close(jira.server);
  await close(shop);
});

test('Jira helpers: ADF conversion and comment schedule', () => {
  const adf = toAdf('*Bold* line\n1. one\n2. two\n{code}\nGET /x\n{code}\n- a');
  assert.deepEqual(adf.content.map((c) => c.type), ['paragraph', 'orderedList', 'codeBlock', 'bulletList']);
  assert.deepEqual([1, 2, 3, 9, 10, 11, 100, 1000].map(shouldCommentAt), [false, true, false, false, true, false, true, true]);
});
