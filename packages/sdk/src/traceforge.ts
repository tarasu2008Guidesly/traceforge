/**
 * TraceForge browser recorder.
 *
 * <script src="https://your-collector/sdk.js" data-key="tfpub_..." data-endpoint="https://your-collector/ingest" defer></script>
 *
 * - Keeps the last N minutes of clicks, page changes, fetch/XHR calls and JS errors in sessionStorage
 *   (so a flow across several pages is kept), never sends anything while all is well.
 * - On a failure (5xx, network error, 4xx on a write, or a JS error) it sends the masked buffer once.
 * - Masks secrets and personal data in the browser; the collector masks again.
 */

interface Ev {
  kind: 'click' | 'navigation' | 'request' | 'error';
  ts: number;
  pageUrl?: string;
  label?: string;
  selector?: string;
  role?: string;
  method?: string;
  url?: string;
  status?: number;
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  requestBody?: unknown;
  responseBody?: unknown;
  responseMimeType?: string;
  message?: string;
}

declare global {
  interface Window {
    TraceForge?: { version: string; flush: (reason?: string) => void; buffer: () => Ev[]; stop: () => void };
    __TF_LOADED__?: boolean;
  }
}

(function () {
  if (typeof window === 'undefined' || window.__TF_LOADED__) return;
  window.__TF_LOADED__ = true;

  const script = document.currentScript as HTMLScriptElement | null;
  const attr = (n: string, d = '') => (script && script.getAttribute(`data-${n}`)) || d;
  const KEY = attr('key');
  const scriptOrigin = script && script.src ? new URL(script.src, location.href).origin : location.origin;
  const ENDPOINT = attr('endpoint', `${scriptOrigin}/ingest`);
  const BUFFER_MS = Math.max(1, Number(attr('buffer-minutes', '10'))) * 60_000;
  const MAX_EVENTS = Math.min(200, Math.max(10, Number(attr('max-events', '100'))));
  const SAMPLE = Math.min(1, Math.max(0, Number(attr('sample', '1'))));
  const IGNORE_URLS = attr('ignore-urls').split(',').map((s) => s.trim()).filter(Boolean).map((s) => new RegExp(s));
  const IGNORE_STATUS = new Set(attr('ignore-status').split(',').map((s) => Number(s.trim())).filter(Boolean));
  const BODIES = attr('capture-bodies', 'failures'); // failures | writes | none
  const EXTRA_KEYS = attr('mask-keys').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const MAX_BODY = 8000;
  const STORE_KEY = 'tf_buf_v1';
  const SID_KEY = 'tf_sid_v1';

  if (!KEY || Math.random() >= SAMPLE) return;

  // ---------------- masking (first layer) ----------------
  const norm = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');
  const SECRET = /^(password|passwd|pass|pwd|secret|token|accesstoken|refreshtoken|idtoken|authorization|cookie|setcookie|apikey|xapikey|cvv|cvc|pin|otp|ssn|privatekey|clientsecret|session|sessionid|csrf|xsrf|pan|cardnumber|cardno|creditcard|ccnumber)$|(password|token|secret|apikey)$/;
  const PII = /^(email|emailaddress|phone|phonenumber|mobile|mobilenumber|tel|telephone|address|street|addressline1|addressline2|dob|dateofbirth|firstname|lastname|fullname|customername|cardholder|cardholdername|aadhaar|aadhar|upi|upiid|vpa|pannumber|iban|accountnumber|passport)$/;
  const luhn = (d: string) => {
    let s = 0;
    let dbl = false;
    for (let i = d.length - 1; i >= 0; i--) {
      let n = d.charCodeAt(i) - 48;
      if (dbl && (n *= 2) > 9) n -= 9;
      s += n;
      dbl = !dbl;
    }
    return s % 10 === 0;
  };
  const maskStr = (v: string): string =>
    v
      .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, '[JWT]')
      .replace(/\b(Bearer|Basic)\s+[\w\-.~+/]{8,}=*/gi, '$1 [REDACTED]')
      .replace(/\b([\w.%+-]{1,2})[\w.%+-]*@([\w.-]+\.[a-z]{2,24})\b/gi, '$1***@$2')
      .replace(/\b[\w.-]{2,64}@[a-z][a-z0-9]{1,31}\b(?![.@])/gi, (m) => (m.includes('***') ? m : '[UPI]'))
      .replace(/\b\d(?:[ -]?\d){12,18}\b/g, (m) => {
        const d = m.replace(/\D/g, '');
        const n = Number(d);
        if (d.length === 13 && n > 1e12 && n < 4.2e12) return m;
        return luhn(d) ? `****-****-****-${d.slice(-4)}` : m;
      })
      .replace(/\b[2-9]\d{3}[ -]\d{4}[ -]\d{4}\b/g, '[AADHAAR?]')
      .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[PAN]')
      .replace(/\+\d{1,3}[\s.-]?\(?\d{2,5}\)?[\s.-]?\d{3,5}[\s.-]?\d{3,5}\b/g, '[PHONE]');
  const mask = (v: unknown, depth = 0): unknown => {
    if (depth > 8 || v === null || v === undefined) return v;
    if (typeof v === 'string') return maskStr(v.length > MAX_BODY ? `${v.slice(0, MAX_BODY)}…` : v);
    if (Array.isArray(v)) return v.slice(0, 50).map((x) => mask(x, depth + 1));
    if (typeof v === 'object') {
      const out: Record<string, unknown> = {};
      let i = 0;
      for (const k of Object.keys(v as object)) {
        if (i++ > 80) break;
        const nk = norm(k);
        const val = (v as Record<string, unknown>)[k];
        if (SECRET.test(nk) || EXTRA_KEYS.includes(nk)) out[k] = val == null || val === '' ? val : '[REDACTED]';
        else if (PII.test(nk) && (typeof val === 'string' || typeof val === 'number')) out[k] = nk.includes('mail') && String(val).includes('@') ? maskStr(String(val)) : '[REDACTED]';
        else out[k] = mask(val, depth + 1);
      }
      return out;
    }
    return v;
  };
  const maskUrl = (u: string) => {
    try {
      const url = new URL(u, location.href);
      url.searchParams.forEach((val, k) => {
        const nk = norm(k);
        url.searchParams.set(k, SECRET.test(nk) || PII.test(nk) ? '[REDACTED]' : maskStr(val));
      });
      if (url.hash.includes('=')) url.hash = '';
      url.username = '';
      url.password = '';
      return url.toString().replace(/%5BREDACTED%5D/g, '[REDACTED]');
    } catch {
      return maskStr(u);
    }
  };
  const parseBody = (b: unknown): unknown => {
    if (typeof b !== 'string') {
      if (b instanceof URLSearchParams) return mask(Object.fromEntries(b as unknown as Iterable<[string, string]>));
      return undefined; // FormData, Blob, streams: not captured
    }
    try {
      return mask(JSON.parse(b));
    } catch {
      return mask(b);
    }
  };

  // ---------------- buffer ----------------
  let sid = '';
  try {
    sid = sessionStorage.getItem(SID_KEY) || '';
    if (!sid) {
      sid = `tf_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
      sessionStorage.setItem(SID_KEY, sid);
    }
  } catch {
    sid = `tf_${Math.random().toString(36).slice(2)}`;
  }
  let buf: Ev[] = [];
  try {
    buf = JSON.parse(sessionStorage.getItem(STORE_KEY) || '[]');
  } catch {
    buf = [];
  }
  const save = () => {
    try {
      sessionStorage.setItem(STORE_KEY, JSON.stringify(buf));
    } catch {
      buf = buf.slice(-Math.floor(MAX_EVENTS / 2));
    }
  };
  const prune = () => {
    const cut = Date.now() - BUFFER_MS;
    buf = buf.filter((e) => e.ts >= cut).slice(-MAX_EVENTS);
  };
  const push = (e: Ev) => {
    e.pageUrl = e.pageUrl || maskUrl(location.href);
    buf.push(e);
    prune();
    save();
  };

  // ---------------- sending ----------------
  const sent = new Set<string>();
  const send = (reason: string, dedupKey?: string) => {
    if (dedupKey) {
      if (sent.has(dedupKey)) return;
      sent.add(dedupKey);
    }
    prune();
    const body = JSON.stringify({ sessionId: sid, page: maskUrl(location.href), reason: maskStr(reason).slice(0, 300), userAgent: navigator.userAgent, events: buf.slice(-50) });
    const url = `${ENDPOINT}${ENDPOINT.includes('?') ? '&' : '?'}key=${encodeURIComponent(KEY)}`;
    try {
      if (origFetch) {
        origFetch(url, { method: 'POST', body, keepalive: body.length < 60000, headers: { 'content-type': 'text/plain' }, credentials: 'omit' }).catch(() => undefined);
      } else if (navigator.sendBeacon) {
        navigator.sendBeacon(url, body);
      }
    } catch {
      /* never break the page */
    }
  };
  const isOwn = (u: string) => u.indexOf(ENDPOINT) === 0;
  const ignored = (u: string, status: number) => IGNORE_STATUS.has(status) || IGNORE_URLS.some((r) => r.test(u));
  const isWrite = (m: string) => !/^(GET|HEAD|OPTIONS)$/.test(m);
  const isFailure = (m: string, status: number) => status === 0 || status >= 500 || (status >= 400 && isWrite(m));
  const routeKey = (m: string, u: string, s: number) => {
    let p = u;
    try {
      p = new URL(u, location.href).pathname.replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[0-9a-f-]{16,}(?=\/|$)/gi, '/:id');
    } catch {
      /* keep */
    }
    return `${m} ${p} ${s}`;
  };

  const recordRequest = (method: string, rawUrl: string, status: number, start: number, reqBody: unknown, resText: string | undefined, mime: string, ctype: string | undefined, err?: string) => {
    if (isOwn(rawUrl)) return;
    const failed = isFailure(method, status);
    const keepBodies = BODIES !== 'none' && (failed || (BODIES === 'writes' && isWrite(method)));
    const ev: Ev = { kind: 'request', ts: start, method, url: maskUrl(rawUrl), status, durationMs: Date.now() - start };
    if (ctype) ev.requestHeaders = { 'content-type': ctype };
    if (keepBodies) {
      ev.requestBody = parseBody(reqBody);
      if (resText !== undefined) ev.responseBody = parseBody(resText);
      ev.responseMimeType = mime;
    } else if (isWrite(method) && reqBody !== undefined) {
      // Keep the write's body so a later failure can be replayed with its setup calls.
      ev.requestBody = parseBody(reqBody);
    }
    if (err) ev.message = maskStr(err);
    push(ev);
    if (failed && !ignored(rawUrl, status)) send(`${method} ${maskUrl(rawUrl)} -> ${status || 'network error'}`, routeKey(method, rawUrl, status));
  };

  // fetch
  const origFetch: typeof fetch | null = window.fetch ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const method = ((init && init.method) || (input instanceof Request ? input.method : 'GET') || 'GET').toUpperCase();
      const start = Date.now();
      const body = init && init.body;
      let ctype: string | undefined;
      try {
        ctype = new Headers((init && init.headers) || (input instanceof Request ? input.headers : undefined)).get('content-type') || undefined;
      } catch {
        ctype = undefined;
      }
      if (isOwn(url)) return origFetch(input, init);
      return origFetch(input, init).then(
        (res) => {
          const failed = isFailure(method, res.status);
          const mime = res.headers.get('content-type') || '';
          if (failed && /json|text|problem/.test(mime)) {
            res.clone().text().then(
              (t) => recordRequest(method, url, res.status, start, body, t.slice(0, MAX_BODY), mime, ctype),
              () => recordRequest(method, url, res.status, start, body, undefined, mime, ctype),
            );
          } else recordRequest(method, url, res.status, start, body, undefined, mime, ctype);
          return res;
        },
        (err: Error) => {
          if (!(err && err.name === 'AbortError')) recordRequest(method, url, 0, start, body, undefined, '', ctype, String((err && err.message) || err));
          throw err;
        },
      );
    } as typeof fetch;
  }

  // XHR
  const XO = XMLHttpRequest.prototype.open;
  const XS = XMLHttpRequest.prototype.send;
  const XH = XMLHttpRequest.prototype.setRequestHeader;
  type X = XMLHttpRequest & { __tf?: { m: string; u: string; ct?: string } };
  XMLHttpRequest.prototype.open = function (this: X, method: string, url: string | URL, ...rest: unknown[]) {
    this.__tf = { m: String(method).toUpperCase(), u: String(url) };
    return (XO as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.setRequestHeader = function (this: X, name: string, value: string) {
    if (this.__tf && name.toLowerCase() === 'content-type') this.__tf.ct = value;
    return XH.call(this, name, value);
  };
  XMLHttpRequest.prototype.send = function (this: X, body?: Document | XMLHttpRequestBodyInit | null) {
    const meta = this.__tf;
    if (meta && !isOwn(meta.u)) {
      const start = Date.now();
      this.addEventListener('loadend', () => {
        let text: string | undefined;
        const mime = this.getResponseHeader('content-type') || '';
        try {
          if (isFailure(meta.m, this.status) && (this.responseType === '' || this.responseType === 'text')) text = String(this.responseText).slice(0, MAX_BODY);
        } catch {
          text = undefined;
        }
        recordRequest(meta.m, new URL(meta.u, location.href).href, this.status, start, body, text, mime, meta.ct);
      });
    }
    return XS.call(this, body as XMLHttpRequestBodyInit);
  };

  // clicks
  const labelOf = (el: Element) => {
    const a = el.getAttribute('aria-label') || el.getAttribute('title') || (el as HTMLInputElement).value || el.textContent || '';
    return maskStr(a.replace(/\s+/g, ' ').trim()).slice(0, 80);
  };
  const selectorOf = (el: Element) => {
    for (const a of ['data-testid', 'data-test-id', 'data-test', 'data-qa', 'data-cy']) {
      const v = el.getAttribute(a);
      if (v) return `[${a}="${v}"]`;
    }
    if (el.id && !/\d{3,}/.test(el.id)) return `#${el.id}`;
    const name = el.getAttribute('name');
    if (name) return `${el.tagName.toLowerCase()}[name="${name}"]`;
    return el.tagName.toLowerCase();
  };
  const roleOf = (el: Element) => {
    const r = el.getAttribute('role');
    if (r) return r;
    const t = el.tagName;
    if (t === 'A') return 'link';
    if (t === 'BUTTON' || (t === 'INPUT' && /^(submit|button)$/i.test((el as HTMLInputElement).type))) return 'button';
    return undefined;
  };
  document.addEventListener(
    'click',
    (e) => {
      const t = e.target as Element | null;
      const el = t && t.closest ? t.closest('button,a,[role="button"],[role="link"],[role="tab"],[role="menuitem"],input[type="submit"],input[type="button"],input[type="checkbox"],input[type="radio"],label,summary,select') : null;
      if (!el) return;
      push({ kind: 'click', ts: Date.now(), label: labelOf(el), selector: selectorOf(el), role: roleOf(el) });
    },
    true,
  );

  // page changes (full loads and SPA routes)
  let lastHref = '';
  const nav = () => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    push({ kind: 'navigation', ts: Date.now() });
  };
  for (const m of ['pushState', 'replaceState'] as const) {
    const orig = history[m];
    history[m] = function (this: History, ...args: Parameters<History['pushState']>) {
      const r = orig.apply(this, args);
      setTimeout(nav, 0);
      return r;
    } as History['pushState'];
  }
  window.addEventListener('popstate', nav);
  nav();

  // JS errors
  const onError = (msg: string) => {
    const m = maskStr(msg || 'Script error').slice(0, 300);
    if (/^Script error\.?$/.test(m) || /ResizeObserver loop/.test(m)) return; // cross-origin noise
    push({ kind: 'error', ts: Date.now(), message: m });
    send(m, `err ${m}`);
  };
  window.addEventListener('error', (e) => onError(e.message));
  window.addEventListener('unhandledrejection', (e) => {
    const r = (e as PromiseRejectionEvent).reason;
    onError(r && r.message ? r.message : String(r));
  });

  window.TraceForge = {
    version: '0.1.0',
    flush: (reason = 'manual') => send(reason),
    buffer: () => buf.slice(),
    stop: () => {
      if (origFetch) window.fetch = origFetch;
      XMLHttpRequest.prototype.open = XO;
      XMLHttpRequest.prototype.send = XS;
      XMLHttpRequest.prototype.setRequestHeader = XH;
    },
  };
})();

export {};
