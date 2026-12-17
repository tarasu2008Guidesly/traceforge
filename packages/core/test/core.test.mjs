import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  maskValue, maskString, maskUrl, maskHeaders, maskBodyText, luhnValid, verhoeffValid,
  routeTemplate, normalizeMessage, describeFailure, parseHar, buildReplayPlan,
  playwrightApiTest, testwhisperCase, curlScript, jiraMarkdown, buildBugBundle, verifyTrace,
  detectEnvironment, siteDomainFromHost, hostAllowed,
} from '../dist/index.js';
import { checkoutHar, SECRETS, withVerhoeff } from './fixtures.mjs';

const RAW = [
  SECRETS.card, SECRETS.cvv && `"${SECRETS.cvv}"`, SECRETS.email, SECRETS.aadhaar, SECRETS.upi, SECRETS.pan,
  SECRETS.jwt, 'real-session-cookie', SECRETS.password, '98765 43210',
];
function assertNoSecrets(text, where) {
  for (const s of RAW) assert.ok(!text.includes(s), `${where} leaked ${s}`);
}

// ---------------- masking ----------------

test('cards are masked only when Luhn-valid; timestamps and order ids are kept', () => {
  assert.equal(luhnValid('4111111111111111'), true);
  assert.equal(luhnValid(SECRETS.card), true);
  assert.equal(luhnValid('4111111111111112'), false);
  const r = maskString('card 4111 1111 1111 1111, ts 1797448743025, order 1234567890123');
  assert.match(r.value, /\*\*\*\*-\*\*\*\*-\*\*\*\*-1111/);
  assert.match(r.value, /1797448743025/);
  assert.match(r.value, /1234567890123/);
});

test('Indian PII: Aadhaar (Verhoeff), UPI, PAN, +91 mobile', () => {
  const aadhaar = withVerhoeff('34567890123');
  assert.equal(verhoeffValid(aadhaar), true);
  const r = maskString(`aadhaar ${aadhaar.slice(0, 4)} ${aadhaar.slice(4, 8)} ${aadhaar.slice(8)} upi ravi@okhdfc pan ABCPS1234K mob +91 98765 43210`);
  assert.ok(!r.value.includes(aadhaar.slice(4, 8)), r.value);
  assert.match(r.value, /XXXX-XXXX-\d{4}/);
  assert.match(r.value, /\[UPI\]/);
  assert.match(r.value, /\[PAN\]/);
  assert.match(r.value, /\[PHONE\]/);
  // A random 12-digit number that fails Verhoeff is kept.
  const bad = aadhaar.slice(0, 11) + ((Number(aadhaar[11]) + 1) % 10);
  assert.ok(maskString(`id ${bad}`).value.includes(bad));
});

test('email, JWT and Bearer values are masked; emails keep the domain', () => {
  const r = maskString(`mail priya.sharma@gmail.com auth Bearer abcdefghijk123 tok ${SECRETS.jwt}`);
  assert.match(r.value, /pr\*\*\*@gmail\.com/);
  assert.match(r.value, /Bearer \[REDACTED\]/);
  assert.match(r.value, /\[JWT\]/);
});

test('key names are masked whatever the value; numbers under normal keys are kept', () => {
  const r = maskValue({ password: 'x', newPassword: 'y', authToken: 't', cvv: 123, total: 349, user: { email: 'a@b.co', firstName: 'Priya' } });
  assert.equal(r.value.password, '[REDACTED]');
  assert.equal(r.value.newPassword, '[REDACTED]');
  assert.equal(r.value.authToken, '[REDACTED]');
  assert.equal(r.value.cvv, '[REDACTED]');
  assert.equal(r.value.total, 349);
  assert.equal(r.value.user.firstName, '[REDACTED]');
  assert.match(r.value.user.email, /\*\*\*@b\.co/);
  assert.ok(r.count >= 6);
});

test('allow-list mode keeps only named keys', () => {
  const r = maskValue({ sku: 'MON-240', note: 'hello', qty: 2 }, { mode: 'allowlist', keepKeys: ['sku'] });
  assert.deepEqual(r.value, { sku: 'MON-240', note: '[REDACTED]', qty: 2 });
});

test('headers: cookies dropped, auth redacted; URLs: query and path PII masked', () => {
  const h = maskHeaders({ Cookie: 'a=b', Authorization: 'Bearer x', 'Content-Type': 'application/json' });
  assert.deepEqual(h.value, { Authorization: '[REDACTED]', 'Content-Type': 'application/json' });
  const u = maskUrl('https://s.com/api/users/priya.sharma@gmail.com/orders?token=abc&page=2#access_token=xyz');
  assert.ok(!u.value.includes('priya.sharma'));
  assert.match(u.value, /token=\[REDACTED\]/);
  assert.match(u.value, /page=2/);
  assert.ok(!u.value.includes('xyz'));
  assert.equal(maskUrl('/api/x?email=a@b.co').value.startsWith('/api/x?'), true);
});

test('form-urlencoded and plain-text bodies are masked', () => {
  const f = maskBodyText('email=a%40b.co&password=pw&qty=1', 'application/x-www-form-urlencoded');
  assert.equal(f.value.password, '[REDACTED]');
  assert.equal(f.value.qty, '1');
  const t = maskBodyText('call +91 98765 43210', 'text/plain');
  assert.equal(t.value, 'call [PHONE]');
});

// ---------------- fingerprint ----------------

test('route templates and messages ignore ids so the same bug groups together', () => {
  assert.equal(routeTemplate('/api/orders/1231/items/9f8e7d6c-1111-2222-3333-444455556666?x=1'), '/api/orders/:id/items/:uuid');
  assert.equal(routeTemplate('https://a.com/api/files/a1b2c3d4e5f6a7b8c9d0'), '/api/files/:hash');
  assert.equal(normalizeMessage('Order 1231 failed for a@b.co'), normalizeMessage('Order 1232 failed for c@d.io'));
});

test('the same error on different orders has one fingerprint; another error does not', () => {
  const a = describeFailure(parseHar(checkoutHar({ orderId: 1231 })).trace);
  const b = describeFailure(parseHar(checkoutHar({ orderId: 1232 })).trace);
  const c = describeFailure(parseHar(checkoutHar({ host: 'stage.other.example.com' })).trace);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, c.fingerprint);
  assert.equal(a.errorCode, 'PAYMENT_GATEWAY_TIMEOUT');
  assert.equal(a.route, '/api/checkout/:id');
});

// ---------------- HAR import ----------------

test('HAR import keeps API calls, finds the failing call and masks everything', () => {
  const { trace, maskedHar, skippedEntries } = parseHar(checkoutHar());
  assert.equal(trace.environment, 'staging');
  assert.equal(trace.siteDomain, 'shop.example.com');
  assert.equal(skippedEntries, 2); // script + analytics
  const reqs = trace.steps.filter((s) => s.kind === 'request');
  assert.equal(reqs.length, 4);
  const failing = trace.steps[trace.failingIndex];
  assert.equal(failing.method, 'POST');
  assert.equal(failing.status, 500); // the 5xx wins over the later 404
  assert.ok(trace.masking.count >= 10, `masked ${trace.masking.count}`);
  assertNoSecrets(JSON.stringify(trace), 'trace');
  assertNoSecrets(JSON.stringify(maskedHar), 'masked HAR');
  assert.ok(!JSON.stringify(maskedHar).toLowerCase().includes('set-cookie'));
  assert.equal(maskedHar.log.entries.length, 4);
  // Timestamps are not mistaken for cards.
  assert.match(JSON.stringify(trace), /1797448743025/);
});

test('a HAR without API calls gives a clear error', () => {
  const har = checkoutHar();
  har.log.entries = har.log.entries.slice(0, 2);
  assert.throws(() => parseHar(har), /No API calls/);
  assert.throws(() => parseHar({ foo: 1 }), /Not a HAR file/);
});

test('environment and site detection', () => {
  assert.equal(detectEnvironment('pr-412.shop.com'), 'preview');
  assert.equal(detectEnvironment('my-app.vercel.app'), 'preview');
  assert.equal(detectEnvironment('localhost'), 'local');
  assert.equal(detectEnvironment('shop.com'), 'production');
  assert.equal(siteDomainFromHost('staging.shop.com'), 'shop.com');
  assert.equal(hostAllowed('pr-1.shop.com', ['shop.com']), true);
  assert.equal(hostAllowed('evilshop.com', ['shop.com']), false);
});

// ---------------- generators ----------------

test('replay plan: failing call + the write before it, masked values become test data', () => {
  const plan = buildReplayPlan(parseHar(checkoutHar()).trace);
  assert.deepEqual(plan.calls.map((c) => `${c.method} ${c.path} ${c.failing}`), [
    'POST /api/cart/items false',
    'POST /api/checkout/1231 true',
  ]);
  assert.equal(plan.needsAuth, true);
  assert.equal(plan.defaultApiOrigin, 'https://stage.shop.example.com');
  const names = plan.slots.map((s) => s.name);
  for (const n of ['email', 'cardNumber', 'cvv', 'phone', 'password']) assert.ok(names.includes(n), `slot ${n} in ${names}`);
  assert.equal(plan.slots.find((s) => s.name === 'password').fallback, null);
});

test('generated Playwright test, testwhisper case, cURL and Jira text contain no PII', () => {
  const { trace, maskedHar } = parseHar(checkoutHar());
  const spec = playwrightApiTest(trace);
  assert.match(spec, /import \{ test, expect \} from '@playwright\/test'/);
  assert.match(spec, /process\.env\.TF_API_URL/);
  assert.match(spec, /data\.cardNumber/);
  assert.match(spec, /toBeLessThan\(400\)/);
  assert.match(spec, /not\.toContain\('PAYMENT_GATEWAY_TIMEOUT'\)/);
  const md = testwhisperCase(trace);
  assert.match(md, /^# .+ @regression @bug\n1\. Open \/checkout\n/);
  assert.match(md, /Check that "Payment gateway timeout for order 1231" does not appear/);
  const sh = curlScript(trace);
  assert.match(sh, /curl -sS -i -X POST "\$TF_API_URL\/api\/checkout\/1231"/);
  const jira = jiraMarkdown(trace);
  assert.match(jira.summary, /\[shop\.example\.com\] POST \/api\/checkout\/:id returns 500 \(PAYMENT_GATEWAY_TIMEOUT\)/);
  const bundle = buildBugBundle(trace, maskedHar);
  for (const [name, text] of Object.entries(bundle)) assertNoSecrets(text, name);
  assert.ok(bundle['.env.example'].includes('TF_PASSWORD='));
});

test('production recordings never default to the production API', () => {
  const { trace } = parseHar(checkoutHar({ host: 'shop.example.com' }));
  assert.equal(trace.environment, 'production');
  assert.match(playwrightApiTest(trace), /const API = process\.env\.TF_API_URL \?\? undefined;/);
});

// ---------------- verify (real HTTP) ----------------

function fakeApi(mode) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (!req.headers.authorization && mode !== 'no-auth') {
        res.writeHead(401);
        return res.end('{"error":"UNAUTHORIZED"}');
      }
      if (req.url === '/api/cart/items') return res.end('{"cartId":"crt_1"}');
      if (req.url.startsWith('/api/checkout/')) {
        const sent = JSON.parse(body || '{}');
        server.lastCheckout = sent;
        if (mode === 'buggy') {
          res.writeHead(500);
          return res.end('{"error":"PAYMENT_GATEWAY_TIMEOUT","message":"timeout"}');
        }
        return res.end('{"ok":true,"orderId":"ORD-1"}');
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

test('verify: real calls report still-failing, then fixed, with test data filled in', async () => {
  const { trace } = parseHar(checkoutHar());
  const data = { password: 'test-pass' };
  const buggy = await fakeApi('buggy');
  const url1 = `http://127.0.0.1:${buggy.address().port}`;
  const r1 = await verifyTrace(trace, { apiUrl: url1, auth: 'Bearer test', data });
  assert.equal(r1.verdict, 'still-failing', r1.summary);
  assert.equal(buggy.lastCheckout.payment.cardNumber, '4111111111111111');
  assert.equal(buggy.lastCheckout.customer.email, 'qa.tester@example.com');
  assert.equal(buggy.lastCheckout.password, 'test-pass');
  buggy.closeAllConnections(); buggy.close();

  const fixed = await fakeApi('fixed');
  const r2 = await verifyTrace(trace, { apiUrl: `http://127.0.0.1:${fixed.address().port}`, auth: 'Bearer test', data });
  assert.equal(r2.verdict, 'fixed', r2.summary);
  assert.equal(r2.steps.length, 2);

  const r3 = await verifyTrace(trace, { apiUrl: `http://127.0.0.1:${fixed.address().port}`, data });
  assert.equal(r3.verdict, 'blocked');
  assert.match(r3.summary, /TF_AUTH/);
  fixed.closeAllConnections(); fixed.close();
});

test('verify: never sends writes to production, and asks for missing secrets', async () => {
  const { trace } = parseHar(checkoutHar());
  let called = false;
  const fetchImpl = async () => { called = true; return new Response('{}'); };
  const prod = await verifyTrace(trace, { apiUrl: 'https://shop.example.com', environment: 'production', data: { password: 'x' }, fetchImpl });
  assert.equal(prod.verdict, 'blocked');
  assert.equal(called, false);
  const missing = await verifyTrace(trace, { apiUrl: 'https://stage.shop.example.com', fetchImpl });
  assert.equal(missing.verdict, 'blocked');
  assert.match(missing.summary, /TF_PASSWORD/);
});
