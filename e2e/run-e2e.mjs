// End-to-end: real Chrome on a demo shop -> SDK -> collector -> incident -> generated Playwright tests run for real.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { chromium } from '@playwright/test';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const CLI = path.join(ROOT, 'packages/cli/dist/cli.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-e2e-'));
const KEY = 'tfpub_demo_key_123456';
const ADMIN = 'tfadmin_e2e_token_abcdefghijklmnop';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = [];
const log = (...a) => console.log('[e2e]', ...a);

function start(cmd, args, env = {}) {
  const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => process.stdout.write(`  | ${d}`));
  p.stderr.on('data', (d) => process.stdout.write(`  ! ${d}`));
  procs.push(p);
  return p;
}

try {
  fs.writeFileSync(path.join(dir, 'traceforge.config.json'), JSON.stringify({
    port: 4611, publicUrl: 'http://127.0.0.1:4611', adminToken: ADMIN,
    sites: [{ domain: 'localhost', key: KEY }], verify: { staging: 'http://localhost:5051' },
  }));
  start('node', [CLI, 'serve', '--dir', dir]);
  start('node', [path.join(ROOT, 'examples/demo-shop/server.mjs'), '--port', '5051', '--collector', 'http://127.0.0.1:4611', '--key', KEY]);
  await sleep(1200);

  const browser = await chromium.launch({ executablePath: (process.env.CHROME_PATH || undefined) });
  const page = await browser.newPage();
  page.on('console', (m) => m.type() === 'error' && log('browser console:', m.text()));
  await page.goto('http://localhost:5051/cart');
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await page.getByText('Added').waitFor();
  await page.getByRole('link', { name: 'Go to checkout' }).click();
  await page.waitForURL('**/checkout');
  await page.getByRole('button', { name: 'Place order' }).click();
  await page.getByText('Payment failed').waitFor();
  // Same bug again from a new tab (new order id) -> must merge into the same incident.
  const p2 = await browser.newPage();
  await p2.goto('http://localhost:5051/checkout');
  await p2.getByRole('button', { name: 'Place order' }).click();
  await p2.getByText('Payment failed').waitFor();
  await sleep(800);
  await browser.close();

  const H = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
  const list = await (await fetch('http://127.0.0.1:4611/api/incidents', { headers: H })).json();
  log('incidents:', list.incidents.map((i) => `${i.title} x${i.occurrences}`));
  if (list.incidents.length !== 1 || list.incidents[0].occurrences !== 2) throw new Error('expected one incident seen twice');
  const fp = list.incidents[0].fingerprint;
  const detail = await (await fetch(`http://127.0.0.1:4611/api/incidents/${fp}`, { headers: H })).json();
  log('steps:', detail.trace.steps.map((s) => (s.kind === 'click' ? `click "${s.label}"` : s.kind === 'request' ? `${s.method} ${s.path} ${s.status}` : `${s.kind} ${s.pageUrl ?? ''}`)).join(' | '));
  const raw = JSON.stringify(detail);
  for (const leak of ['4485 2757 4230 8327', '4485275742308327', 'priya.sharma@gmail.com', 'demo-user-session-token-123', '"842"']) {
    if (raw.includes(leak)) throw new Error(`LEAK: ${leak}`);
  }
  log('no raw card, email, token or CVV in the stored trace');

  // Pull generated tests and run them with real Playwright.
  const testDir = path.join(dir, 'tests');
  fs.mkdirSync(testDir);
  for (const f of ['api.spec.ts', 'ui.spec.ts']) {
    const text = await (await fetch(`http://127.0.0.1:4611/api/incidents/${fp}/files/${f}`, { headers: H })).text();
    fs.writeFileSync(path.join(testDir, f), text);
  }
  fs.writeFileSync(path.join(dir, 'playwright.config.mjs'), `export default { testDir: './tests', reporter: 'line', use: { launchOptions: { executablePath: (process.env.CHROME_PATH || undefined) } } };`);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  const runPw = () => {
    try {
      execFileSync('npx', ['playwright', 'test', '-c', 'playwright.config.mjs'], { cwd: dir, env: { ...process.env, TF_API_URL: 'http://localhost:5051', BASE_URL: 'http://localhost:5051', TF_AUTH: 'Bearer test-user' }, stdio: 'pipe' });
      return 'passed';
    } catch (e) {
      const out = String(e.stdout);
      return `failed\n${out.split('\n').filter((l) => /✘|passed|failed|Error|expect|Received/.test(l)).slice(0, 12).join('\n')}`;
    }
  };
  const before = runPw();
  log('generated tests while the bug is there ->', before);
  if (!before.startsWith('failed')) throw new Error('tests should fail while the bug is present');

  // Dashboard verify (real HTTP) while broken, then fix and verify again.
  const v1 = await (await fetch(`http://127.0.0.1:4611/api/incidents/${fp}/verify`, { method: 'POST', body: '{"env":"staging"}', headers: H })).json();
  log('verify while broken ->', v1.result.verdict, '-', v1.result.summary);
  await fetch('http://localhost:5051/__fix', { method: 'POST' });
  const after = runPw();
  log('generated tests after the fix ->', after);
  if (after !== 'passed') throw new Error('tests should pass after the fix');
  const v2 = await (await fetch(`http://127.0.0.1:4611/api/incidents/${fp}/verify`, { method: 'POST', body: '{"env":"staging"}', headers: H })).json();
  log('verify after fix ->', v2.result.verdict, '-', v2.result.summary, '- status:', v2.incident.status);
  if (v2.result.verdict !== 'fixed') throw new Error('verify should say fixed');
  log('E2E PASSED');
} catch (e) {
  console.error('[e2e] FAILED:', e.message);
  process.exitCode = 1;
} finally {
  for (const p of procs) p.kill();
}
