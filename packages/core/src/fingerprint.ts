import { createHash } from 'node:crypto';
import type { FailureInfo, Trace, TraceStep } from './types.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f]{16,}$/i;
const NUM = /^\d+$/;
const MIXED_ID = /^(?=.*\d)[A-Za-z0-9_-]{10,}$/;

/** /api/orders/1234/items/9f8e...-uuid?x=1 -> /api/orders/:id/items/:uuid */
export function routeTemplate(pathOrUrl: string): string {
  let path = pathOrUrl;
  try {
    path = new URL(pathOrUrl, 'http://x.invalid').pathname;
  } catch {
    path = pathOrUrl.split('?')[0];
  }
  return (
    path
      .split('/')
      .map((seg) => {
        if (!seg) return seg;
        if (NUM.test(seg)) return ':id';
        if (UUID.test(seg)) return ':uuid';
        if (HEX.test(seg)) return ':hash';
        if (seg.includes('@') || seg.includes('[')) return ':value';
        if (MIXED_ID.test(seg)) return ':token';
        return seg;
      })
      .join('/')
      .replace(/\/+$/, '') || '/'
  );
}

/** Removes ids, numbers, emails and quotes so "Order 1231 failed" == "Order 1232 failed". */
export function normalizeMessage(message: string): string {
  return message
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '#')
    .replace(/\S+@\S+/g, '#')
    .replace(/\b[0-9a-f]{16,}\b/g, '#')
    .replace(/\d+(\.\d+)?/g, '#')
    .replace(/["'`].*?["'`]/g, '#')
    .replace(/[^a-z#]+/g, ' ')
    .trim()
    .slice(0, 80);
}

const CODE_KEYS = ['code', 'errorCode', 'error_code', 'error', 'type', 'reason'];
const MSG_KEYS = ['message', 'msg', 'detail', 'error_description', 'title', 'description'];

function pick(obj: unknown, keys: string[]): string {
  if (!obj || typeof obj !== 'object') return '';
  const rec = obj as Record<string, unknown>;
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
    if (v && typeof v === 'object') {
      const inner = pick(v, keys);
      if (inner) return inner;
    }
  }
  return '';
}

/** A machine error code like PAYMENT_GATEWAY_TIMEOUT, if the body has one. */
export function extractErrorCode(body: unknown): string {
  const raw = pick(body, CODE_KEYS);
  return /^[A-Za-z][A-Za-z0-9_.-]{2,63}$/.test(raw) && !/\s/.test(raw) ? raw : '';
}

export function extractErrorMessage(body: unknown): string {
  if (typeof body === 'string') return body.slice(0, 300);
  return pick(body, MSG_KEYS) || pick(body, CODE_KEYS);
}

function lastClickBefore(steps: TraceStep[], index: number): TraceStep | undefined {
  for (let i = index - 1; i >= 0; i--) if (steps[i].kind === 'click') return steps[i];
  return undefined;
}

/** Works out what failed in a trace and computes a stable fingerprint for dedup. */
export function describeFailure(trace: Trace): FailureInfo {
  const step = trace.failingIndex >= 0 ? trace.steps[trace.failingIndex] : undefined;
  const method = step?.method ?? (step?.kind === 'error' ? 'JS' : 'GET');
  const route = step?.path ? routeTemplate(step.path) : routeTemplate(new URL(trace.pageUrl, 'http://x.invalid').pathname);
  const status = step?.status ?? 0;
  const errorCode = step?.responseBody !== undefined ? extractErrorCode(step.responseBody) : '';
  const message =
    (step?.responseBody !== undefined ? extractErrorMessage(step.responseBody) : '') ||
    step?.message ||
    (status ? `HTTP ${status}` : 'Unknown error');
  const click = trace.failingIndex >= 0 ? lastClickBefore(trace.steps, trace.failingIndex) : undefined;
  const label = click?.label ?? '';
  // Error code is the most stable signal; fall back to the normalised message.
  const signal = errorCode || normalizeMessage(message);
  const fingerprintKey = `${trace.siteDomain}|${method}|${route}|${status}|${signal}`;
  const fingerprint = createHash('sha1').update(fingerprintKey).digest('hex').slice(0, 16);
  return { method, route, status, errorCode, message, label, fingerprint, fingerprintKey };
}

/** Short ticket title, e.g. "Place order: POST /api/orders returns 500 (PAYMENT_GATEWAY_TIMEOUT)" */
export function failureTitle(f: FailureInfo, siteDomain: string): string {
  const what = f.method === 'JS' ? `script error on ${f.route}` : `${f.method} ${f.route} returns ${f.status || 'no response'}`;
  const why = f.errorCode ? ` (${f.errorCode})` : '';
  const prefix = f.label ? `${f.label}: ` : '';
  return `[${siteDomain}] ${prefix}${what}${why}`.slice(0, 250);
}
