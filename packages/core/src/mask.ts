/**
 * PII and secret masking. Runs before anything is stored or sent.
 *
 * Two layers:
 *  1. By key name: password, token, email, phone, aadhaar ... are masked whatever their value.
 *  2. By value pattern: JWTs, Bearer tokens, emails, UPI IDs, card numbers (Luhn-checked),
 *     Aadhaar numbers (Verhoeff-checked), Indian PAN, SSN and international phone numbers.
 *
 * Allow-list mode keeps only the keys you name and masks every other string.
 */

export interface MaskOptions {
  /** 'denylist' (default) masks what looks sensitive. 'allowlist' masks every string except keepKeys. */
  mode?: 'denylist' | 'allowlist';
  /** Keys whose values are kept as they are (both modes). Compared case- and punctuation-insensitively. */
  keepKeys?: string[];
  /** Extra key names to always redact. */
  extraSecretKeys?: string[];
}

export interface MaskResult<T> {
  value: T;
  count: number;
  fields: string[];
}

export const REDACTED = '[REDACTED]';

const norm = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, '');

const SECRET_KEYS = new Set(
  [
    'password', 'passwd', 'pass', 'pwd', 'secret', 'token', 'accesstoken', 'refreshtoken', 'idtoken',
    'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'apikey', 'xapikey', 'xauthtoken',
    'cvv', 'cvc', 'cvv2', 'pin', 'otp', 'ssn', 'privatekey', 'clientsecret', 'session', 'sessionid',
    'csrf', 'csrftoken', 'xsrf', 'xcsrftoken', 'xxsrftoken', 'pan',
  ].map(norm),
);
const SECRET_SUFFIXES = ['password', 'token', 'secret', 'apikey', 'cvv', 'otp'];

const CARD_KEYS = new Set(['cardnumber', 'cardno', 'creditcard', 'ccnumber', 'ccnum', 'debitcard'].map(norm));

const EMAIL_KEYS = new Set(['email', 'emailaddress', 'mail', 'emails', 'useremail', 'customeremail']);
const PHONE_KEYS = new Set(['phone', 'phonenumber', 'mobile', 'mobilenumber', 'tel', 'telephone', 'contactnumber', 'whatsapp']);
const PII_KEYS = new Set(
  [
    'address', 'street', 'addressline1', 'addressline2', 'homeaddress', 'dob', 'dateofbirth', 'birthdate',
    'firstname', 'lastname', 'fullname', 'customername', 'billingname', 'cardholder', 'cardholdername',
    'aadhaar', 'aadhar', 'aadhaarnumber', 'upi', 'upiid', 'vpa', 'pannumber', 'iban', 'accountnumber',
    'routingnumber', 'bankaccount', 'passport', 'passportnumber', 'nationalid', 'gstin',
  ].map(norm),
);

// ---------- value patterns ----------

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]{8,}=*/gi;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}\b/g;
// UPI handle: name@bank with no dot after the @ part (emails are masked first).
const UPI_RE = /\b[A-Za-z0-9._-]{2,64}@[A-Za-z][A-Za-z0-9]{1,31}\b(?![.@])/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const AADHAAR_RE = /\b[2-9]\d{3}[ -]?\d{4}[ -]?\d{4}\b/g;
const CARD_RE = /\b\d(?:[ -]?\d){12,18}\b/g;
const IN_PAN_RE = /\b[A-Z]{5}\d{4}[A-Z]\b/g;
const INTL_PHONE_RE = /\+\d{1,3}[\s.-]?\(?\d{2,5}\)?[\s.-]?\d{3,5}[\s.-]?\d{3,5}\b/g;
const US_PHONE_RE = /\(\d{3}\)\s?\d{3}[\s.-]\d{4}\b/g;

export function luhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const V_D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5], [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7], [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3], [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const V_P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4], [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7], [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/** Aadhaar numbers carry a Verhoeff check digit. */
export function verhoeffValid(digits: string): boolean {
  if (!/^\d+$/.test(digits)) return false;
  let c = 0;
  const rev = digits.split('').reverse();
  for (let i = 0; i < rev.length; i++) {
    c = V_D[c][V_P[i % 8][Number(rev[i])]];
  }
  return c === 0;
}

/** Digit runs that are really millisecond or second timestamps, not cards. */
function looksLikeTimestamp(digits: string): boolean {
  const n = Number(digits);
  return (digits.length === 13 && n >= 1e12 && n <= 4.2e12) || (digits.length === 10 && n >= 1e9 && n <= 4.2e9);
}

export function maskCard(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 4 ? `****-****-****-${digits.slice(-4)}` : REDACTED;
}

export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '[EMAIL]';
  const local = email.slice(0, at);
  return `${local.slice(0, Math.min(2, local.length - 1) || 1)}***${email.slice(at)}`;
}

class Collector {
  count = 0;
  fields = new Set<string>();
  hit(path: string, kind: string) {
    this.count += 1;
    this.fields.add(kind ? `${path}[${kind}]` : path);
  }
}

function maskStringWith(input: string, path: string, c: Collector): string {
  let out = input;
  out = out.replace(JWT_RE, () => (c.hit(path, 'jwt'), '[JWT]'));
  out = out.replace(BEARER_RE, (_m, scheme: string) => (c.hit(path, 'token'), `${scheme} ${REDACTED}`));
  out = out.replace(EMAIL_RE, (m) => (c.hit(path, 'email'), maskEmail(m)));
  out = out.replace(UPI_RE, (m) => (m.includes('***') ? m : (c.hit(path, 'upi'), '[UPI]')));
  out = out.replace(SSN_RE, () => (c.hit(path, 'ssn'), '***-**-****'));
  out = out.replace(CARD_RE, (m) => {
    const digits = m.replace(/\D/g, '');
    if (looksLikeTimestamp(digits) || !luhnValid(digits)) return m;
    c.hit(path, 'card');
    return maskCard(digits);
  });
  out = out.replace(AADHAAR_RE, (m) => {
    const digits = m.replace(/\D/g, '');
    if (!verhoeffValid(digits)) return m;
    c.hit(path, 'aadhaar');
    return 'XXXX-XXXX-' + digits.slice(-4);
  });
  out = out.replace(IN_PAN_RE, () => (c.hit(path, 'pan'), '[PAN]'));
  out = out.replace(INTL_PHONE_RE, () => (c.hit(path, 'phone'), '[PHONE]'));
  out = out.replace(US_PHONE_RE, () => (c.hit(path, 'phone'), '[PHONE]'));
  return out;
}

export function maskString(input: string, path = 'value'): MaskResult<string> {
  const c = new Collector();
  const value = maskStringWith(input, path, c);
  return { value, count: c.count, fields: [...c.fields] };
}

function keyKind(key: string, opts: MaskOptions): 'keep' | 'secret' | 'card' | 'email' | 'phone' | 'pii' | 'none' {
  const k = norm(key);
  if (opts.keepKeys?.some((x) => norm(x) === k)) return 'keep';
  if (opts.extraSecretKeys?.some((x) => norm(x) === k)) return 'secret';
  if (SECRET_KEYS.has(k) || SECRET_SUFFIXES.some((s) => k.endsWith(s))) return 'secret';
  if (CARD_KEYS.has(k)) return 'card';
  if (EMAIL_KEYS.has(k)) return 'email';
  if (PHONE_KEYS.has(k)) return 'phone';
  if (PII_KEYS.has(k)) return 'pii';
  return 'none';
}

function maskByKind(kind: string, value: unknown, path: string, c: Collector): unknown {
  if (value === null || value === undefined || value === '') return value;
  c.hit(path, '');
  if (kind === 'card') return maskCard(String(value));
  if (kind === 'email' && typeof value === 'string' && value.includes('@')) return maskEmail(value);
  if (kind === 'phone') return '[PHONE]';
  return REDACTED;
}

/** Deep-mask any JSON-like value. Never mutates the input. */
export function maskValue<T>(input: T, opts: MaskOptions = {}, rootPath = 'body'): MaskResult<T> {
  const c = new Collector();
  const allow = opts.mode === 'allowlist';

  const walk = (value: unknown, path: string, parentKind: string): unknown => {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      if (parentKind === 'keep') return value;
      if (parentKind === 'force') {
        if (value === '') return value;
        c.hit(path, '');
        return REDACTED;
      }
      if (allow) {
        if (value === '') return value;
        c.hit(path, '');
        return REDACTED;
      }
      return maskStringWith(value, path, c);
    }
    if (Array.isArray(value)) return value.map((v, i) => walk(v, `${path}[${i}]`, parentKind));
    if (typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
        const p = `${path}.${key}`;
        const kind = keyKind(key, opts);
        if (kind === 'keep') {
          out[key] = walk(v, p, 'keep');
        } else if (kind !== 'none' && (typeof v !== 'object' || v === null)) {
          out[key] = maskByKind(kind, v, p, c);
        } else if (kind !== 'none') {
          // Sensitive key holding an object/array: mask everything under it.
          out[key] = walk(v, p, 'force');
        } else {
          out[key] = walk(v, p, parentKind);
        }
      }
      return out;
    }
    if (parentKind === 'force' && (typeof value === 'number' || typeof value === 'boolean')) {
      c.hit(path, '');
      return REDACTED;
    }
    return value;
  };

  const value = walk(input, rootPath, 'none') as T;
  return { value, count: c.count, fields: [...c.fields] };
}

const DROP_HEADERS = new Set(['cookie', 'setcookie']);

/** Masks a header map. Cookie headers are dropped entirely; auth headers redacted. */
export function maskHeaders(
  headers: Record<string, string> | undefined,
  opts: MaskOptions = {},
): MaskResult<Record<string, string>> {
  const c = new Collector();
  const out: Record<string, string> = {};
  for (const [name, val] of Object.entries(headers ?? {})) {
    const k = norm(name);
    if (DROP_HEADERS.has(k)) {
      c.hit(`headers.${name}`, '');
      continue;
    }
    const kind = keyKind(name, opts);
    if (kind === 'keep') out[name] = val;
    else if (kind !== 'none') {
      c.hit(`headers.${name}`, '');
      out[name] = REDACTED;
    } else out[name] = maskStringWith(String(val), `headers.${name}`, c);
  }
  return { value: out, count: c.count, fields: [...c.fields] };
}

function maskParams(params: URLSearchParams, prefix: string, opts: MaskOptions, c: Collector) {
  for (const [key, val] of [...params.entries()]) {
    const kind = keyKind(key, opts);
    let next = val;
    if (kind === 'keep') continue;
    if (kind !== 'none') next = String(maskByKind(kind, val, `${prefix}.${key}`, c));
    else if (opts.mode === 'allowlist' && val) {
      c.hit(`${prefix}.${key}`, '');
      next = REDACTED;
    } else next = maskStringWith(val, `${prefix}.${key}`, c);
    if (next !== val) params.set(key, next);
  }
}

/** Masks query string, hash params and PII inside path segments. Works with absolute or relative URLs. */
export function maskUrl(url: string, opts: MaskOptions = {}): MaskResult<string> {
  const c = new Collector();
  let parsed: URL;
  const relative = !/^[a-z][a-z0-9+.-]*:/i.test(url);
  try {
    parsed = new URL(url, 'http://relative.invalid');
  } catch {
    const r = maskString(url, 'url');
    return r;
  }
  parsed.username = '';
  parsed.password = '';
  const decodedPath = safeDecode(parsed.pathname);
  const maskedPath = maskStringWith(decodedPath, 'url.path', c);
  if (maskedPath !== decodedPath) {
    parsed.pathname = maskedPath.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  }
  maskParams(parsed.searchParams, 'query', opts, c);
  if (parsed.hash.includes('=')) {
    const hp = new URLSearchParams(parsed.hash.slice(1));
    maskParams(hp, 'hash', opts, c);
    parsed.hash = hp.toString();
  }
  let value = parsed.toString().replace(/%5BREDACTED%5D/g, '[REDACTED]');
  if (relative) value = value.replace(/^http:\/\/relative\.invalid/, '');
  return { value, count: c.count, fields: [...c.fields] };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Masks a raw HTTP body using its MIME type: JSON, form-urlencoded or plain text. */
export function maskBodyText(
  text: string | undefined,
  mimeType = '',
  opts: MaskOptions = {},
  rootPath = 'body',
): MaskResult<unknown> {
  if (text === undefined || text === '') return { value: text, count: 0, fields: [] };
  const mime = mimeType.toLowerCase();
  const trimmed = text.trim();
  if (mime.includes('json') || /^[[{]/.test(trimmed)) {
    try {
      return maskValue(JSON.parse(trimmed), opts, rootPath);
    } catch {
      /* not JSON after all */
    }
  }
  if (mime.includes('x-www-form-urlencoded')) {
    const c = new Collector();
    const params = new URLSearchParams(text);
    maskParams(params, rootPath, opts, c);
    return { value: Object.fromEntries(params.entries()), count: c.count, fields: [...c.fields] };
  }
  if (opts.mode === 'allowlist') return { value: REDACTED, count: 1, fields: [rootPath] };
  return maskString(text, rootPath);
}

export function mergeMasks(...parts: Array<{ count: number; fields: string[] }>) {
  return {
    count: parts.reduce((n, p) => n + p.count, 0),
    fields: [...new Set(parts.flatMap((p) => p.fields))],
  };
}
