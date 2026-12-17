# TraceForge

**Customer bug to regression test.** TraceForge takes what happened in a customer's browser (the clicks and API calls before an error), masks the personal data, and gives QA a Jira-ready bug, a Playwright test that fails until the bug is fixed, a testwhisper test case, and a one-command check that the fix really works.

Free, open source and self-hosted: your customers' data never leaves your machine or server.

```
 HAR file ─┐                            ┌─ bug.md        (Jira-ready report)
           ├─► mask ─► trace ─► dedup ──┼─ api.spec.ts   (Playwright, fails until fixed)
 SDK on    │   (PII,    (one     (one   ├─ ui.spec.ts    (repeats the clicks)
 your site ┘   secrets)  flow)   bug)   ├─ case.md       (testwhisper case)
                                        ├─ repro.sh      (cURL)
                                        └─ verify ─► FIXED / STILL FAILING (+ Jira comment)
```

## Two ways to use it

### 1. HAR mode: no setup

Ask the customer or support to save a HAR (Chrome DevTools > Network > right-click > *Save all as HAR with content*), then:

```bash
npx traceforge from-har bug.har
# → traceforge-bugs/2026-12-17-shop.example.com-4673c5cf/
#    bug.md  api.spec.ts  case.md  repro.sh  mock.har  trace.json  README.md  .env.example

npx traceforge verify traceforge-bugs/2026-12-17-shop.example.com-4673c5cf --api https://stage.shop.example.com
#   PASS  POST   /api/cart/items      200  OK 200.
#   FAIL  POST   /api/checkout/1231   500  Still returns PAYMENT_GATEWAY_TIMEOUT (status 500).
# STILL FAILING: Still failing on staging: ...
```

`verify` sends the real calls with `fetch` (no browser needed) and exits `0` fixed, `1` still failing, `2` blocked. Use it in CI.

### 2. Live mode: the collector catches bugs for you

```bash
npx traceforge init --dir traceforge-data     # writes traceforge.config.json with an admin token and a site key
# edit "sites": [{ "domain": "shop.example.com", "key": "tfpub_..." }]
npx traceforge serve --dir traceforge-data    # http://localhost:4600
```

Add one line to your site (Stage and Preview first):

```html
<script src="https://traceforge.your-company.com/sdk.js" data-key="tfpub_..." defer></script>
```

The 8 KB script keeps the last 10 minutes of clicks, page changes, `fetch`/XHR calls and JS errors **in the visitor's tab** (`sessionStorage`, so flows across pages work). It sends nothing while all is well. On a 5xx, a network failure, a 4xx on a write, or a JS error, it sends the masked buffer once. The dashboard then shows one bug per fingerprint with a count, the generated tests, **Create Jira bug** and **Verify on staging / preview**.

## What makes the output trustworthy

- **Masking in two layers.** The browser masks first; the collector and the HAR importer mask again before anything is written. Keys (`password`, `token`, `cvv`, `email`, `phone`, `aadhaar`, `upi`, `firstName` …) and values (JWT, Bearer, emails, Luhn-valid cards, Verhoeff-valid Aadhaar, UPI IDs, PAN, phone numbers, SSN). Timestamps and order IDs are not mistaken for cards. Allow-list mode (`--allowlist sku,qty`) masks everything except the keys you name.
- **Real dedup.** Fingerprint = site + method + route template (`/api/orders/:id`) + status + error code (or the message with numbers and IDs removed). The same bug on a thousand orders is one incident. A fixed bug that comes back is marked *regressed*.
- **Real verification.** Masked values become test data (`TF_EMAIL`, `TF_CARD_NUMBER`… with safe test defaults like `4111111111111111`; secrets such as `TF_PASSWORD` must be given). Writes are **never** sent to production.
- **Jira that doesn't spam.** One ticket per bug (Jira Cloud REST v3, tests attached), a comment at the 2nd, 10th, 100th… occurrence, a comment with the verify result, and an optional transition after a passing verify.

## Configuration (`traceforge.config.json`)

| Key | What it does |
| --- | --- |
| `sites[]` | `{ domain, key, extraHosts?, jiraProjectKey? }`. Traces are accepted only from `domain` and its subdomains (`stage.`, `preview.`, `pr-12.`), checked against the browser's `Origin` |
| `adminToken` | Dashboard and admin API login. Better: set `TF_ADMIN_TOKEN` |
| `verify` | `{ staging, preview }` API base URLs for Verify, `auth` (or `TF_VERIFY_AUTH`) for a test user |
| `jira` | `{ baseUrl, email, projectKey, issueType?, autoCreate?, verifiedTransition?, labels? }` + `JIRA_API_TOKEN` env var |
| `masking` | `{ mode: "denylist" \| "allowlist", keepKeys: [] }` |
| `retentionDays` | Traces older than this are deleted (each bug keeps one sample). Default 30 |
| `rateLimitPerMinute` | Per site key and IP. Default 30 |

Script options: `data-buffer-minutes`, `data-ignore-urls="/health,/metrics"`, `data-ignore-status="404"`, `data-capture-bodies="failures|writes|none"`, `data-mask-keys="customField"`, `data-sample="0.5"`.

## Security model

- Admin API and dashboard need the admin token (Bearer header, or an HttpOnly SameSite=Strict cookie plus an `X-TF-Admin` header for writes). The dashboard has a strict CSP and inserts all trace text as plain text.
- The site key in the script tag is public by design: it only allows *sending* traces, only from the site's own domains, with a rate limit and a 256 KB body limit.
- No endpoint returns the admin token or decrypts anything; data on disk is already masked. Run the collector behind HTTPS (any reverse proxy) when sites send to it over the internet.

## Development

```bash
npm install
npm test          # builds core, SDK and CLI, then runs the unit and integration tests
npm run e2e       # real Chrome: demo shop → SDK → collector → generated tests fail, fix, pass (needs Chrome; set CHROME_PATH)
node examples/demo-shop/server.mjs --port 5050 --collector http://127.0.0.1:4600 --key <site key>
```

Packages: `@traceforge/core` (masking, fingerprints, HAR, generators, verify), `@traceforge/sdk` (browser script), `traceforge` (CLI, collector, dashboard). Node 20+, no runtime dependencies besides core.

Works well with [testwhisper](https://www.npmjs.com/package/testwhisper) (run `case.md` with no code) and GhostCoder for VS Code.

MIT licence.
