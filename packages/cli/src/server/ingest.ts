import { randomUUID } from 'node:crypto';
import {
  detectEnvironment, maskHeaders, maskUrl, maskValue, mergeMasks, siteDomainFromHost,
  type HttpMethod, type MaskOptions, type Trace, type TraceStep,
} from '@traceforge/core';

/** What the browser SDK sends. Everything is re-masked here; the browser masking is only the first layer. */
export interface SdkPayload {
  sessionId?: string;
  page?: string;
  reason?: string;
  userAgent?: string;
  events?: Array<Record<string, unknown>>;
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
const KINDS = new Set(['click', 'navigation', 'request', 'error']);
const MAX_EVENTS = 60;

const s = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function isFailure(e: TraceStep) {
  if (e.kind === 'error') return true;
  if (e.kind !== 'request') return false;
  return e.status === 0 || (e.status ?? 0) >= 500 || ((e.status ?? 0) >= 400 && e.method !== 'GET');
}

/** Validates and converts an SDK payload into a masked Trace. Throws on bad input. */
export function payloadToTrace(body: SdkPayload, originHost: string, origin: string, mask: MaskOptions): Trace {
  if (!body || !Array.isArray(body.events) || body.events.length === 0) throw new Error('events[] is required');
  const masks: Array<{ count: number; fields: string[] }> = [];
  const steps: TraceStep[] = [];
  for (const raw of body.events.slice(-MAX_EVENTS)) {
    const kind = s(raw.kind, 20);
    if (!kind || !KINDS.has(kind)) continue;
    const step: TraceStep = { kind: kind as TraceStep['kind'], ts: n(raw.ts) ?? Date.now() };
    const page = s(raw.pageUrl, 2000);
    if (page) {
      const m = maskUrl(page, mask);
      masks.push(m);
      step.pageUrl = m.value;
    }
    if (kind === 'click') {
      const label = maskValue(s(raw.label, 120) ?? '', mask, 'label');
      masks.push(label);
      step.label = label.value || undefined;
      step.selector = s(raw.selector, 200);
      step.role = s(raw.role, 30);
    }
    if (kind === 'request') {
      const method = (s(raw.method, 10) ?? 'GET').toUpperCase();
      step.method = (METHODS.has(method) ? method : 'GET') as HttpMethod;
      const u = maskUrl(s(raw.url, 4000) ?? '/', mask);
      masks.push(u);
      const abs = new URL(u.value, origin);
      step.url = abs.toString();
      step.path = abs.pathname + abs.search;
      step.status = n(raw.status) ?? 0;
      step.durationMs = n(raw.durationMs);
      if (raw.requestHeaders && typeof raw.requestHeaders === 'object') {
        const h = maskHeaders(raw.requestHeaders as Record<string, string>, mask);
        masks.push(h);
        step.requestHeaders = h.value;
      }
      for (const key of ['requestBody', 'responseBody'] as const) {
        if (raw[key] === undefined) continue;
        let v = raw[key];
        if (typeof v === 'string') {
          try {
            v = JSON.parse(v);
          } catch {
            /* keep text */
          }
        }
        const m = maskValue(v, mask, key === 'requestBody' ? 'request' : 'response');
        masks.push(m);
        step[key] = m.value;
      }
      step.responseMimeType = s(raw.responseMimeType, 100);
    }
    if (kind === 'error') {
      const m = maskValue(s(raw.message, 500) ?? 'Script error', mask, 'error');
      masks.push(m);
      step.message = m.value;
    }
    if (kind === 'request' && raw.message) step.message = maskValue(s(raw.message, 300) ?? '', mask, 'error').value;
    steps.push(step);
  }
  if (!steps.length) throw new Error('no valid events');
  let failingIndex = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (isFailure(steps[i])) {
      failingIndex = i;
      break;
    }
  }
  const pageMask = maskUrl(s(body.page, 2000) ?? origin, mask);
  masks.push(pageMask);
  return {
    id: randomUUID(),
    source: 'sdk',
    siteDomain: siteDomainFromHost(originHost),
    origin,
    environment: detectEnvironment(originHost),
    pageUrl: new URL(pageMask.value, origin).toString(),
    createdAt: new Date().toISOString(),
    steps,
    failingIndex,
    masking: mergeMasks(...masks),
    userAgent: s(body.userAgent, 300),
  };
}

/** Simple fixed-window rate limiter. */
export class RateLimiter {
  private hits = new Map<string, { windowStart: number; count: number }>();
  constructor(private perMinute: number) {}
  allow(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key);
    if (!h || now - h.windowStart >= 60_000) {
      this.hits.set(key, { windowStart: now, count: 1 });
      if (this.hits.size > 10_000) this.hits.clear();
      return true;
    }
    h.count += 1;
    return h.count <= this.perMinute;
  }
}
