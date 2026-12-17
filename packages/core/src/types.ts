export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';

export type Environment = 'production' | 'staging' | 'preview' | 'local' | 'unknown';

/** One thing that happened in the customer's session, already masked. */
export interface TraceStep {
  kind: 'click' | 'navigation' | 'request' | 'error';
  /** Milliseconds since epoch. */
  ts: number;
  /** Page the step happened on (masked, no query secrets). */
  pageUrl?: string;
  /** Click: the visible label, e.g. "Place order". */
  label?: string;
  /** Click: the best selector we could build, e.g. [data-testid="pay"]. */
  selector?: string;
  /** Click: the element's ARIA role, when known (button, link). */
  role?: string;
  /** Request fields. */
  method?: HttpMethod;
  /** Full masked URL of the request. */
  url?: string;
  /** Path + masked query, e.g. /api/orders?id=42 */
  path?: string;
  status?: number;
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  requestBody?: unknown;
  responseBody?: unknown;
  responseMimeType?: string;
  /** Error: message shown or thrown. */
  message?: string;
}

export interface MaskSummary {
  count: number;
  fields: string[];
}

/** A masked, self-contained record of a failing customer session. */
export interface Trace {
  id: string;
  source: 'har' | 'sdk';
  siteDomain: string;
  /** Origin the trace was captured on, e.g. https://stage.shop.com */
  origin: string;
  environment: Environment;
  pageUrl: string;
  createdAt: string;
  steps: TraceStep[];
  /** Index in steps of the step that failed, or -1. */
  failingIndex: number;
  masking: MaskSummary;
  userAgent?: string;
}

/** The failure a trace is about, used for dedup and titles. */
export interface FailureInfo {
  method: string;
  route: string;
  status: number;
  errorCode: string;
  message: string;
  label: string;
  fingerprint: string;
  fingerprintKey: string;
}
