// Builds realistic HAR files for tests. Secrets and PII below are fake but valid-looking.
const V_D = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const V_P = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
const V_INV = [0,4,3,2,1,5,6,7,8,9];

/** Appends a Verhoeff check digit so the number is a structurally valid Aadhaar. */
export function withVerhoeff(base11) {
  let c = 0;
  const rev = base11.split('').reverse();
  for (let i = 0; i < rev.length; i++) c = V_D[c][V_P[(i + 1) % 8][Number(rev[i])]];
  return base11 + V_INV[c];
}

export const SECRETS = {
  card: '4485275742308327',
  cvv: '842',
  email: 'priya.sharma@gmail.com',
  phone: '+91 98765 43210',
  aadhaar: withVerhoeff('23456789012'),
  upi: 'priya.s@okhdfcbank',
  pan: 'ABCPS1234K',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVlLWhlcmU',
  cookie: 'sid=s%3Areal-session-cookie-abc123',
  password: 'Sup3rSecret!',
};

const t = (s) => new Date(Date.UTC(2026, 11, 17, 10, 0, s)).toISOString();
const json = (o) => ({ mimeType: 'application/json', text: JSON.stringify(o) });
const hdr = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));

function entry({ s, method = 'GET', url, type, status = 200, reqHeaders = {}, post, res, mime = 'application/json', time = 80 }) {
  return {
    startedDateTime: t(s),
    time,
    _resourceType: type,
    request: { method, url, httpVersion: 'HTTP/2', headers: hdr(reqHeaders), queryString: [], cookies: [], postData: post },
    response: {
      status, statusText: '', httpVersion: 'HTTP/2', headers: hdr({ 'content-type': mime, 'set-cookie': 'sid=abc; HttpOnly' }), cookies: [],
      content: res === undefined ? { size: 0, mimeType: mime } : { size: 10, mimeType: mime, text: typeof res === 'string' ? res : JSON.stringify(res) },
    },
  };
}

export function checkoutHar({ host = 'stage.shop.example.com', orderId = 1231 } = {}) {
  const o = `https://${host}`;
  const auth = { authorization: `Bearer ${SECRETS.jwt}`, cookie: SECRETS.cookie, 'content-type': 'application/json' };
  return {
    log: {
      version: '1.2', creator: { name: 'Chrome', version: '140' },
      pages: [{ id: 'page_1', title: `${o}/checkout`, startedDateTime: t(0) }],
      entries: [
        entry({ s: 0, url: `${o}/checkout`, type: 'document', mime: 'text/html', res: '<html></html>' }),
        entry({ s: 1, url: `${o}/assets/app.3f9a.js`, type: 'script', mime: 'application/javascript', res: 'console.log(1)' }),
        entry({ s: 1, url: 'https://www.google-analytics.com/g/collect?v=2', type: 'xhr', mime: 'text/plain', res: '' }),
        entry({ s: 2, url: `${o}/api/cart?email=${encodeURIComponent(SECRETS.email)}&ts=1797448743025`, type: 'fetch', reqHeaders: auth,
          res: { items: [{ sku: 'MON-240', qty: 1 }], updatedAt: 1797448743025, ref: '1797448743025' } }),
        entry({ s: 3, method: 'POST', url: `${o}/api/cart/items`, type: 'fetch', reqHeaders: auth,
          post: json({ sku: 'MON-240', quantity: 1 }), res: { cartId: 'crt_8841', subtotal: 349 } }),
        entry({ s: 4, method: 'POST', url: `${o}/api/checkout/${orderId}`, type: 'fetch', status: 500, time: 2140, reqHeaders: auth,
          post: json({
            cartId: 'crt_8841',
            customer: { email: SECRETS.email, phone: SECRETS.phone, firstName: 'Priya', aadhaar: SECRETS.aadhaar },
            payment: { cardNumber: SECRETS.card, cvv: SECRETS.cvv, upiId: SECRETS.upi },
            note: `Call me on ${SECRETS.phone}, PAN ${SECRETS.pan}, Aadhaar ${SECRETS.aadhaar.replace(/(\d{4})(\d{4})(\d{4})/, '$1 $2 $3')}`,
            password: SECRETS.password,
          }),
          res: { error: 'PAYMENT_GATEWAY_TIMEOUT', message: `Payment gateway timeout for order ${orderId}` } }),
        entry({ s: 5, url: `${o}/api/recommendations`, type: 'fetch', status: 404, res: { error: 'NOT_FOUND' } }),
      ],
    },
  };
}
