import { extractErrorCode } from './fingerprint.js';
import { REDACTED } from './mask.js';
import type { Trace, TraceStep } from './types.js';

/**
 * A replay plan is the API part of a trace, made safe to re-run:
 * masked values become test-data slots (filled from env vars or safe test defaults),
 * and the failing call gets "fixed" expectations.
 */
export interface DataSlot {
  /** Variable name in generated code, e.g. email */
  name: string;
  /** Env var that overrides it, e.g. TF_EMAIL */
  env: string;
  /** Safe default for a test system, or null when the user must provide it. */
  fallback: string | null;
  /** Where it came from, e.g. request.customer.email */
  from: string;
}

export interface ReplayCall {
  index: number;
  method: string;
  /** Path + query relative to the API origin. */
  path: string;
  /** Original API origin it was captured on. */
  recordedOrigin: string;
  headers: Record<string, string>;
  /** Body with slot markers "__TF__<name>__" where masked values were. */
  body?: unknown;
  mutating: boolean;
  failing: boolean;
  /** For a passing step: the status it had. For the failing step: the bad status. */
  recordedStatus: number;
  recordedErrorCode: string;
  label?: string;
}

export interface ReplayPlan {
  calls: ReplayCall[];
  slots: DataSlot[];
  needsAuth: boolean;
  hasWrites: boolean;
  recordedEnvironment: string;
  /** Default API origin when the recording was not production. */
  defaultApiOrigin: string | null;
}

export const SLOT = (name: string) => `__TF__${name}__`;
export const SLOT_RE = /"?__TF__([a-zA-Z0-9_]+)__"?/g;

const MASK_TOKENS = /^\[(REDACTED|PHONE|UPI|PAN|JWT|EMAIL)\]$|^\*{4}-\*{4}-\*{4}-\d{4}$|\*\*\*@|^XXXX-XXXX-\d{4}$|^\*\*\*-\*\*-\*\*\*\*$/;

function isMasked(v: unknown): v is string {
  return typeof v === 'string' && MASK_TOKENS.test(v);
}

function slotFor(key: string, value: string): { base: string; fallback: string | null } {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (value.includes('***@') || k.includes('email')) return { base: 'email', fallback: 'qa.tester@example.com' };
  if (/^\*{4}-/.test(value) || k.includes('card')) return { base: 'cardNumber', fallback: '4111111111111111' };
  if (k === 'cvv' || k === 'cvc' || k === 'cvv2') return { base: 'cvv', fallback: '123' };
  if (value === '[PHONE]' || /phone|mobile|tel/.test(k)) return { base: 'phone', fallback: '+919999999999' };
  if (value === '[UPI]' || /upi|vpa/.test(k)) return { base: 'upi', fallback: 'success@razorpay' };
  if (/^XXXX-XXXX-/.test(value) || /aadha/.test(k)) return { base: 'aadhaar', fallback: '999999990019' };
  if (value === '[PAN]' || k === 'pannumber') return { base: 'pan', fallback: 'ABCDE1234F' };
  if (/otp|pin/.test(k)) return { base: k, fallback: null };
  if (/password|passwd|pwd|secret|token|apikey/.test(k)) return { base: k || 'secret', fallback: null };
  if (/name/.test(k)) return { base: k, fallback: 'QA Tester' };
  return { base: k || 'value', fallback: null };
}

function camel(s: string) {
  return s.replace(/[^a-zA-Z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : '')).replace(/^[A-Z]/, (c) => c.toLowerCase()) || 'value';
}

function lastClickLabel(steps: TraceStep[], i: number): string | undefined {
  for (let j = i - 1; j >= 0; j--) {
    if (steps[j].kind === 'click') return steps[j].label;
    if (steps[j].kind === 'navigation') return undefined;
  }
  return undefined;
}

/**
 * Chooses which calls to replay: the failing call plus the writes (POST/PUT/PATCH/DELETE)
 * before it on the same page, at most `maxCalls`. Plain GET page loads are left out.
 */
export function buildReplayPlan(trace: Trace, maxCalls = 6): ReplayPlan {
  const slots = new Map<string, DataSlot>();
  const calls: ReplayCall[] = [];
  let needsAuth = false;
  const fi = trace.failingIndex;
  const candidates: number[] = [];
  if (fi >= 0 && trace.steps[fi].kind === 'request') {
    for (let i = fi - 1; i >= 0 && candidates.length < maxCalls - 1; i--) {
      const s = trace.steps[i];
      if (s.kind === 'navigation') break;
      if (s.kind === 'request' && s.method && s.method !== 'GET' && s.method !== 'HEAD' && s.method !== 'OPTIONS' && (s.status ?? 0) < 400) {
        candidates.unshift(i);
      }
    }
    candidates.push(fi);
  }

  const useSlot = (key: string, value: string, from: string): string => {
    const { base, fallback } = slotFor(key, value);
    let name = camel(base);
    const existing = slots.get(name);
    if (existing && existing.fallback !== fallback) name = `${name}${slots.size + 1}`;
    if (!slots.has(name)) {
      slots.set(name, { name, env: `TF_${name.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}`, fallback, from });
    }
    return SLOT(name);
  };

  const fill = (value: unknown, path: string, key: string): unknown => {
    if (isMasked(value)) return useSlot(key, value, path);
    if (Array.isArray(value)) return value.map((v, i) => fill(v, `${path}[${i}]`, key));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = fill(v, `${path}.${k}`, k);
      return out;
    }
    return value;
  };

  for (const i of candidates) {
    const s = trace.steps[i];
    const u = new URL(s.url ?? s.path ?? '/', trace.origin);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.requestHeaders ?? {})) {
      if (v === REDACTED) {
        if (k === 'authorization' || k === 'cookie') needsAuth = true;
        continue;
      }
      headers[k] = v;
    }
    let body = s.requestBody;
    if (typeof body === 'string' && body.endsWith(']') && body.includes('truncated')) body = undefined;
    body = body === undefined ? undefined : fill(body, 'request', 'body');
    calls.push({
      index: i,
      method: s.method ?? 'GET',
      path: u.pathname + u.search,
      recordedOrigin: u.origin,
      headers,
      body,
      mutating: !['GET', 'HEAD', 'OPTIONS'].includes(s.method ?? 'GET'),
      failing: i === fi,
      recordedStatus: s.status ?? 0,
      recordedErrorCode: s.responseBody !== undefined ? extractErrorCode(s.responseBody) : '',
      label: lastClickLabel(trace.steps, i),
    });
  }

  const apiOrigin = calls.find((c) => c.failing)?.recordedOrigin ?? trace.origin;
  return {
    calls,
    slots: [...slots.values()],
    needsAuth,
    hasWrites: calls.some((c) => c.mutating),
    recordedEnvironment: trace.environment,
    defaultApiOrigin: trace.environment === 'production' ? null : apiOrigin,
  };
}

/** Fills slot markers with real values. Used by the verify runner. */
export function resolveSlots(body: unknown, values: Record<string, string>): unknown {
  if (body === undefined) return undefined;
  const text = JSON.stringify(body).replace(/"__TF__([a-zA-Z0-9_]+)__"/g, (_m, name: string) =>
    JSON.stringify(values[name] ?? ''),
  );
  return JSON.parse(text);
}

/** Reads slot values from env vars, falling back to safe test defaults. Lists the ones still missing. */
export function slotValuesFromEnv(plan: ReplayPlan, env: Record<string, string | undefined> = process.env) {
  const values: Record<string, string> = {};
  const missing: DataSlot[] = [];
  for (const s of plan.slots) {
    const v = env[s.env] ?? s.fallback;
    if (v === null || v === undefined) missing.push(s);
    else values[s.name] = v;
  }
  return { values, missing };
}
