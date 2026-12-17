import { randomUUID } from 'node:crypto';
import { maskBodyText, maskHeaders, maskUrl, mergeMasks, type MaskOptions } from './mask.js';
import { detectEnvironment, siteDomainFromHost } from './site.js';
import type { Environment, HttpMethod, Trace, TraceStep } from './types.js';

/** Minimal HAR 1.2 shapes (what browsers export). */
export interface HarNameValue {
  name: string;
  value: string;
}
export interface HarEntry {
  startedDateTime: string;
  time: number;
  request: {
    method: string;
    url: string;
    httpVersion?: string;
    headers: HarNameValue[];
    queryString?: HarNameValue[];
    cookies?: unknown[];
    headersSize?: number;
    bodySize?: number;
    postData?: { mimeType?: string; text?: string; params?: HarNameValue[] };
  };
  response: {
    status: number;
    statusText?: string;
    httpVersion?: string;
    headers: HarNameValue[];
    cookies?: unknown[];
    content: { size?: number; mimeType?: string; text?: string; encoding?: string };
    redirectURL?: string;
    headersSize?: number;
    bodySize?: number;
    _error?: string;
  };
  cache?: unknown;
  timings?: Record<string, number>;
  _resourceType?: string;
  pageref?: string;
}
export interface Har {
  log: {
    version: string;
    creator: { name: string; version: string };
    pages?: Array<{ id: string; title: string; startedDateTime: string }>;
    entries: HarEntry[];
  };
}

export interface HarImportOptions extends MaskOptions {
  /** Keep only API calls (fetch/XHR/JSON). Default true. */
  apiOnly?: boolean;
  /** Extra filter: only keep request URLs matching this regex. */
  include?: RegExp;
  /** Override detected environment. */
  environment?: Environment;
  /** Override detected site domain. */
  siteDomain?: string;
  /** Max characters of a body kept in the trace (the masked HAR keeps full bodies). Default 20000. */
  maxBodyChars?: number;
}

export interface HarImportResult {
  trace: Trace;
  /** The same API calls, masked, ready for Playwright routeFromHAR. */
  maskedHar: Har;
  skippedEntries: number;
}

const STATIC_EXT = /\.(?:js|mjs|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|map|mp4|webm|mp3|wav|pdf|txt)(?:\?|$)/i;
const SKIP_HOSTS = /(google-analytics|googletagmanager|doubleclick|facebook\.net|hotjar|clarity\.ms|segment\.(io|com)|sentry\.io|intercom|newrelic|nr-data|datadoghq|fullstory|mixpanel|amplitude)/i;

function headerMap(list: HarNameValue[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of list ?? []) {
    if (h.name.startsWith(':')) continue; // HTTP/2 pseudo headers
    out[h.name.toLowerCase()] = h.value;
  }
  return out;
}

function isApiEntry(e: HarEntry): boolean {
  const url = e.request.url;
  if (!/^https?:/i.test(url)) return false;
  if (SKIP_HOSTS.test(url)) return false;
  const type = (e._resourceType ?? '').toLowerCase();
  if (type === 'xhr' || type === 'fetch') return true;
  if (type && type !== 'other') return false;
  if (STATIC_EXT.test(url)) return false;
  const mime = (e.response.content?.mimeType ?? '').toLowerCase();
  if (mime.includes('json') || mime.includes('graphql')) return true;
  return /\/(api|graphql|rest|v\d+)\//i.test(new URL(url).pathname);
}

function isDocument(e: HarEntry): boolean {
  const type = (e._resourceType ?? '').toLowerCase();
  if (type === 'document') return true;
  return !type && (e.response.content?.mimeType ?? '').includes('text/html') && e.request.method === 'GET';
}

function decodeContent(content: HarEntry['response']['content']): string | undefined {
  if (content?.text === undefined) return undefined;
  if (content.encoding === 'base64') {
    const mime = (content.mimeType ?? '').toLowerCase();
    if (!/json|text|xml|javascript|graphql|x-www-form-urlencoded/.test(mime)) return undefined;
    return Buffer.from(content.text, 'base64').toString('utf8');
  }
  return content.text;
}

function clip(value: unknown, max: number): unknown {
  if (value === undefined) return value;
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  if (s.length <= max) return value;
  return `${s.slice(0, max)}… [truncated ${s.length - max} chars]`;
}

function pickFailingIndex(steps: TraceStep[]): number {
  const reqs = steps.map((s, i) => ({ s, i })).filter(({ s }) => s.kind === 'request');
  const firstServer = reqs.find(({ s }) => (s.status ?? 0) >= 500);
  if (firstServer) return firstServer.i;
  const client = reqs.filter(({ s }) => (s.status ?? 0) >= 400);
  if (client.length) return client[client.length - 1].i;
  const noResponse = reqs.find(({ s }) => s.status === 0);
  if (noResponse) return noResponse.i;
  const err = steps.findIndex((s) => s.kind === 'error');
  return err;
}

export function parseHar(input: string | Har, opts: HarImportOptions = {}): HarImportResult {
  const har: Har = typeof input === 'string' ? JSON.parse(input.replace(/^\uFEFF/, '')) : input;
  if (!har?.log?.entries || !Array.isArray(har.log.entries)) {
    throw new Error('Not a HAR file: log.entries is missing. Save it from DevTools > Network > "Save all as HAR".');
  }
  const apiOnly = opts.apiOnly ?? true;
  const maxBody = opts.maxBodyChars ?? 20000;
  const entries = [...har.log.entries].sort(
    (a, b) => Date.parse(a.startedDateTime) - Date.parse(b.startedDateTime),
  );

  const doc = entries.find(isDocument);
  const firstUrl = doc?.request.url ?? har.log.pages?.[0]?.title ?? entries[0]?.request.url ?? 'http://unknown.invalid/';
  let pageUrl = /^https?:/i.test(firstUrl) ? firstUrl : entries[0]?.request.url ?? 'http://unknown.invalid/';
  const pageMask = maskUrl(pageUrl, opts);
  pageUrl = pageMask.value;
  const host = new URL(pageUrl).hostname;
  const origin = new URL(pageUrl).origin;

  const steps: TraceStep[] = [];
  const kept: HarEntry[] = [];
  const masks: Array<{ count: number; fields: string[] }> = [pageMask];
  let skipped = 0;

  for (const e of entries) {
    if (isDocument(e)) {
      const u = maskUrl(e.request.url, opts);
      masks.push(u);
      steps.push({ kind: 'navigation', ts: Date.parse(e.startedDateTime), pageUrl: u.value, status: e.response.status });
      continue;
    }
    const keep = (!apiOnly || isApiEntry(e)) && (!opts.include || opts.include.test(e.request.url));
    if (!keep) {
      skipped++;
      continue;
    }
    const u = maskUrl(e.request.url, opts);
    const h = maskHeaders(headerMap(e.request.headers), opts);
    const reqBody = maskBodyText(e.request.postData?.text, e.request.postData?.mimeType, opts, 'request');
    const resText = decodeContent(e.response.content);
    const resBody = maskBodyText(resText, e.response.content?.mimeType, opts, 'response');
    masks.push(u, h, reqBody, resBody);
    const parsed = new URL(u.value);
    const step: TraceStep = {
      kind: 'request',
      ts: Date.parse(e.startedDateTime),
      method: e.request.method.toUpperCase() as HttpMethod,
      url: u.value,
      path: parsed.pathname + parsed.search,
      status: e.response.status,
      durationMs: Math.round(e.time ?? 0),
      requestHeaders: pickUsefulHeaders(h.value),
      requestBody: clip(reqBody.value, maxBody),
      responseBody: clip(resBody.value, maxBody),
      responseMimeType: e.response.content?.mimeType,
    };
    if (e.response.status === 0 && e.response._error) step.message = e.response._error;
    steps.push(step);
    kept.push(maskEntry(e, u.value, h.value, reqBody.value, resBody.value));
  }

  if (!steps.some((s) => s.kind === 'request')) {
    throw new Error('No API calls found in this HAR. Re-record with the Network tab open before reproducing the bug, or use --all.');
  }

  const failingIndex = pickFailingIndex(steps);
  const mask = mergeMasks(...masks);
  const trace: Trace = {
    id: randomUUID(),
    source: 'har',
    siteDomain: opts.siteDomain ?? siteDomainFromHost(host),
    origin,
    environment: opts.environment ?? detectEnvironment(host),
    pageUrl,
    createdAt: new Date().toISOString(),
    steps,
    failingIndex,
    masking: mask,
  };
  const maskedHar: Har = {
    log: { version: '1.2', creator: { name: 'TraceForge', version: '0.1.0' }, entries: kept },
  };
  return { trace, maskedHar, skippedEntries: skipped };
}

const USEFUL_HEADERS = ['content-type', 'accept', 'x-requested-with', 'x-api-version', 'accept-language'];
function pickUsefulHeaders(h: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of USEFUL_HEADERS) if (h[k]) out[k] = h[k];
  for (const [k, v] of Object.entries(h)) if (v === '[REDACTED]') out[k] = v; // show that auth was present
  return out;
}

function toNameValues(map: Record<string, string>): HarNameValue[] {
  return Object.entries(map).map(([name, value]) => ({ name, value }));
}

function bodyToText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function maskEntry(
  e: HarEntry,
  url: string,
  headers: Record<string, string>,
  reqBody: unknown,
  resBody: unknown,
): HarEntry {
  const u = new URL(url);
  const resHeaders = maskHeaders(headerMap(e.response.headers)).value;
  const resText = bodyToText(resBody);
  return {
    startedDateTime: e.startedDateTime,
    time: e.time,
    request: {
      method: e.request.method,
      url,
      httpVersion: e.request.httpVersion ?? 'HTTP/1.1',
      headers: toNameValues(headers),
      queryString: [...u.searchParams.entries()].map(([name, value]) => ({ name, value })),
      cookies: [],
      headersSize: -1,
      bodySize: -1,
      ...(e.request.postData
        ? { postData: { mimeType: e.request.postData.mimeType ?? 'application/json', text: bodyToText(reqBody) ?? '' } }
        : {}),
    },
    response: {
      status: e.response.status,
      statusText: e.response.statusText ?? '',
      httpVersion: e.response.httpVersion ?? 'HTTP/1.1',
      headers: toNameValues(resHeaders).filter((h) => !/^content-(length|encoding)$/i.test(h.name)),
      cookies: [],
      content: {
        size: resText?.length ?? 0,
        mimeType: e.response.content?.mimeType ?? 'application/octet-stream',
        ...(resText !== undefined ? { text: resText } : {}),
      },
      redirectURL: e.response.redirectURL ?? '',
      headersSize: -1,
      bodySize: -1,
    },
    cache: {},
    timings: { send: 0, wait: Math.round(e.time ?? 0), receive: 0 },
  };
}
