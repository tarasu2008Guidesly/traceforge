#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  buildBugBundle, describeFailure, failureTitle, parseHar, verifyTrace,
  type Environment, type Trace, type VerifyResult,
} from '@traceforge/core';
import { loadDotEnv, writeBundle, writeFileAtomic } from './files.js';

const VERSION = '0.1.0';

const HELP = `TraceForge ${VERSION}: turn a customer bug into a regression test.

Usage
  traceforge from-har <file.har> [options]   Make a bug report and tests from a HAR file
  traceforge verify <bug-folder> --api <url>  Re-run the failing call for real and say if it is fixed
  traceforge init [--dir <data>]              Create a config for the live collector
  traceforge serve [--dir <data>]             Run the collector + dashboard (self-hosted)

from-har options
  --out <dir>          Where to write the bug folder (default ./traceforge-bugs)
  --site <domain>      Site name to use (default: from the HAR)
  --env <name>         production | staging | preview | local (default: from the host name)
  --all                Keep every request, not only API calls
  --keep <a,b>         Keys never masked (e.g. sku,quantity)
  --allowlist <a,b>    Mask every value except these keys

verify options
  --api <url>          Stage or Preview API to run against (or TF_API_URL)
  --env <name>         staging (default) | preview | production (writes are never sent to production)
  --auth <value>       Authorization header for a test user (or TF_AUTH)

Test data for masked values is read from TF_* env vars or <bug-folder>/.env.
Docs: https://github.com/tarasu2008Guidesly/traceforge`;

export function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split('=', 2);
      if (inline !== undefined) flags[k] = inline;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else if (a === '-h') flags.help = true;
    else if (a === '-v') flags.version = true;
    else positional.push(a);
  }
  return { positional, flags };
}

const str = (v: string | boolean | undefined) => (typeof v === 'string' ? v : undefined);
const list = (v: string | boolean | undefined) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

function fail(msg: string, code = 2): never {
  process.stderr.write(`traceforge: ${msg}\n`);
  process.exit(code);
}

export function cmdFromHar(file: string, flags: Record<string, string | boolean>, log = console.log) {
  if (!file) fail('give a HAR file: traceforge from-har bug.har');
  if (!fs.existsSync(file)) fail(`file not found: ${file}`);
  const keep = list(flags.keep);
  const allow = list(flags.allowlist);
  const { trace, maskedHar, skippedEntries } = parseHar(fs.readFileSync(file, 'utf8'), {
    apiOnly: !flags.all,
    siteDomain: str(flags.site),
    environment: str(flags.env) as Environment | undefined,
    keepKeys: allow ?? keep,
    mode: allow ? 'allowlist' : 'denylist',
  });
  const f = describeFailure(trace);
  const outRoot = str(flags.out) ?? 'traceforge-bugs';
  const folder = path.join(outRoot, `${trace.createdAt.slice(0, 10)}-${trace.siteDomain.replace(/[^a-z0-9.-]/gi, '_')}-${f.fingerprint.slice(0, 8)}`);
  const files = buildBugBundle(trace, maskedHar);
  writeBundle(folder, files);
  const reqCount = trace.steps.filter((s) => s.kind === 'request').length;
  log(`\n${failureTitle(f, trace.siteDomain)}`);
  log(`  ${reqCount} API call(s) kept, ${skippedEntries} other request(s) skipped, ${trace.masking.count} personal value(s) masked`);
  if (trace.failingIndex < 0) log('  No failing call found (no status 400 or above). The tests check that the flow keeps working.');
  log(`\nWrote ${folder}${path.sep}`);
  for (const name of Object.keys(files)) log(`  ${name}`);
  log(`\nNext: traceforge verify ${folder} --api https://stage.${trace.siteDomain}`);
  return { folder, trace };
}

function readTrace(target: string): { trace: Trace; dir: string } {
  const file = fs.existsSync(target) && fs.statSync(target).isDirectory() ? path.join(target, 'trace.json') : target;
  if (!fs.existsSync(file)) fail(`no trace.json in ${target}. Run "traceforge from-har" first.`);
  return { trace: JSON.parse(fs.readFileSync(file, 'utf8')) as Trace, dir: path.dirname(file) };
}

export async function cmdVerify(target: string, flags: Record<string, string | boolean>, log = console.log): Promise<VerifyResult> {
  if (!target) fail('give a bug folder: traceforge verify ./traceforge-bugs/<folder> --api https://stage.example.com');
  const { trace, dir } = readTrace(target);
  const dotenv = loadDotEnv(path.join(dir, '.env'));
  const env = { ...dotenv, ...process.env } as Record<string, string | undefined>;
  const apiUrl = str(flags.api) ?? env.TF_API_URL;
  if (!apiUrl) fail('set --api (or TF_API_URL) to your Stage or Preview API.');
  const environment = str(flags.env) ?? env.TF_ENV ?? 'staging';
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (k.startsWith('TF_') && v) data[k] = v;
  const { buildReplayPlan } = await import('@traceforge/core');
  const plan = buildReplayPlan(trace);
  const slotData: Record<string, string> = {};
  for (const s of plan.slots) if (data[s.env]) slotData[s.name] = data[s.env];

  const result = await verifyTrace(trace, { apiUrl, environment, auth: str(flags.auth) ?? env.TF_AUTH, data: slotData });
  log(`\nVerify on ${result.environment}: ${result.apiUrl}`);
  for (const s of result.steps) {
    const mark = s.skipped ? 'SKIP' : s.passed ? 'PASS' : 'FAIL';
    log(`  ${mark}  ${s.method.padEnd(6)} ${s.path}  ${s.status || '-'}  ${s.durationMs} ms  ${s.note}`);
  }
  const word = { fixed: 'FIXED', 'still-failing': 'STILL FAILING', blocked: 'BLOCKED', error: 'ERROR' }[result.verdict];
  log(`\n${word}: ${result.summary}`);
  writeFileAtomic(path.join(dir, `verify-${result.startedAt.replace(/[:.]/g, '-')}.json`), JSON.stringify(result, null, 2));
  return result;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  if (!cmd || cmd === 'help' || flags.help || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
    return;
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    console.log(VERSION);
    return;
  }
  try {
    switch (cmd) {
      case 'from-har':
        cmdFromHar(positional[0], flags);
        return;
      case 'verify': {
        const r = await cmdVerify(positional[0], flags);
        process.exitCode = r.verdict === 'fixed' ? 0 : r.verdict === 'still-failing' ? 1 : 2;
        return;
      }
      case 'init': {
        const { initConfig } = await import('./server/config.js');
        initConfig(str(flags.dir) ?? 'traceforge-data');
        return;
      }
      case 'serve': {
        const { startServer } = await import('./server/server.js');
        await startServer({ dir: str(flags.dir) ?? 'traceforge-data', port: flags.port ? Number(flags.port) : undefined });
        return;
      }
      default:
        fail(`unknown command "${cmd}". Run traceforge --help`);
    }
  } catch (err) {
    fail((err as Error).message);
  }
}

const isMain = process.argv[1] && /traceforge(\.js)?$|cli\.js$/.test(process.argv[1]);
if (isMain) void main();
