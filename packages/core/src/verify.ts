import { buildReplayPlan, resolveSlots, slotValuesFromEnv, type ReplayPlan } from './replay.js';
import type { Trace } from './types.js';

export interface VerifyOptions {
  /** API origin to run against, e.g. https://stage.shop.com */
  apiUrl: string;
  /** 'staging' | 'preview' | 'production'. Writes are never sent when this is production. */
  environment?: string;
  /** Authorization header value for a test user, e.g. "Bearer abc". */
  auth?: string;
  /** Slot values; defaults come from env vars TF_* and safe test defaults. */
  data?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface VerifyStepResult {
  method: string;
  path: string;
  url: string;
  failing: boolean;
  status: number;
  passed: boolean;
  skipped?: string;
  durationMs: number;
  note: string;
}

export interface VerifyResult {
  verdict: 'fixed' | 'still-failing' | 'blocked' | 'error';
  apiUrl: string;
  environment: string;
  startedAt: string;
  steps: VerifyStepResult[];
  summary: string;
}

const PROD = /^prod(uction)?$/i;

/** Runs the replay plan for real with fetch. No browser and no Playwright needed. */
export async function verifyTrace(trace: Trace, opts: VerifyOptions): Promise<VerifyResult> {
  const plan: ReplayPlan = buildReplayPlan(trace);
  const env = opts.environment ?? 'staging';
  const doFetch = opts.fetchImpl ?? fetch;
  const startedAt = new Date().toISOString();
  const apiUrl = opts.apiUrl.replace(/\/+$/, '');
  const result = (verdict: VerifyResult['verdict'], steps: VerifyStepResult[], summary: string): VerifyResult => ({
    verdict, apiUrl, environment: env, startedAt, steps, summary,
  });

  if (!plan.calls.length) return result('error', [], 'This trace has no failing API call to replay.');
  if (!/^https?:\/\//.test(apiUrl)) return result('error', [], `Not an http(s) URL: ${opts.apiUrl}`);

  const fromEnv = slotValuesFromEnv(plan);
  const values = { ...fromEnv.values, ...(opts.data ?? {}) };
  const missing = fromEnv.missing.filter((s) => !(s.name in values));
  if (missing.length) {
    return result('blocked', [], `Missing test data: ${missing.map((m) => `${m.env} (masked ${m.from})`).join(', ')}.`);
  }

  const steps: VerifyStepResult[] = [];
  for (const c of plan.calls) {
    const url = `${apiUrl}${c.path}`;
    if (PROD.test(env) && c.mutating) {
      steps.push({
        method: c.method, path: c.path, url, failing: c.failing, status: 0, passed: false, durationMs: 0,
        skipped: 'production', note: 'Not sent: writes are never replayed on production.',
      });
      return result('blocked', steps, 'The repro needs a write call, so it can only be verified on Stage or Preview.');
    }
    const headers: Record<string, string> = { ...c.headers };
    if (opts.auth) headers.authorization = opts.auth;
    let body: string | undefined;
    if (c.body !== undefined) {
      const filled = resolveSlots(c.body, values);
      body = typeof filled === 'string' ? filled : JSON.stringify(filled);
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    }
    const t0 = Date.now();
    let status = 0;
    let text = '';
    let note = '';
    try {
      const res = await doFetch(url, {
        method: c.method, headers, body, redirect: 'manual',
        signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
      });
      status = res.status;
      text = (await res.text()).slice(0, 4000);
    } catch (err) {
      note = `Request failed: ${(err as Error).message}`;
    }
    const durationMs = Date.now() - t0;
    const codeStillThere = c.failing && c.recordedErrorCode && text.includes(c.recordedErrorCode);
    const passed = status > 0 && status < 400 && !codeStillThere;
    if (!note) {
      note = passed
        ? c.failing ? `Now ${status}; was ${c.recordedStatus || 'no response'}.` : `OK ${status}.`
        : codeStillThere ? `Still returns ${c.recordedErrorCode} (status ${status}).` : `Returned ${status}.`;
    }
    steps.push({ method: c.method, path: c.path, url, failing: c.failing, status, passed, durationMs, note });
    if (!passed && !c.failing) {
      if (status === 401 || status === 403) {
        return result('blocked', steps, `A setup call needs a login (${status}). Set TF_AUTH to a test user's token and run again.`);
      }
      return result('blocked', steps, `A setup call failed (${status || 'no response'}), so the bug could not be checked.`);
    }
  }
  const last = steps[steps.length - 1];
  if (last.passed) return result('fixed', steps, `Fixed on ${env}: ${last.method} ${last.path} now returns ${last.status}.`);
  if (last.status === 401 || last.status === 403) {
    return result('blocked', steps, `Got ${last.status}. Set TF_AUTH to a test user's token and run again.`);
  }
  return result('still-failing', steps, `Still failing on ${env}: ${last.note}`);
}
