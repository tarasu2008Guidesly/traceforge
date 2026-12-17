// A tiny shop with a checkout bug, for trying TraceForge locally.
//   node examples/demo-shop/server.mjs --port 5050 --collector http://127.0.0.1:4600 --key <site key>
// POST /__fix turns the bug off, POST /__break turns it on again.
import http from 'node:http';

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((a) => a.trim().split(/\s+/)));
const PORT = Number(args.port ?? 5050);
const COLLECTOR = args.collector ?? 'http://127.0.0.1:4600';
const KEY = args.key ?? 'tfpub_demo_key_123456';
let fixed = process.env.FIXED === '1';

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<script src="${COLLECTOR}/sdk.js" data-key="${KEY}" data-endpoint="${COLLECTOR}/ingest"></script></head>
<body style="font-family:system-ui;max-width:520px;margin:40px auto">${body}</body></html>`;

const cart = page('Cart', `<h1>Your cart</h1>
<p>Studio Reference Monitor · ₹29,000</p>
<button data-testid="add-to-cart" id="add">Add to cart</button>
<p id="msg"></p>
<a href="/checkout">Go to checkout</a>
<script>
document.getElementById('add').onclick = async () => {
  const r = await fetch('/api/cart/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sku: 'MON-240', quantity: 1 }) });
  document.getElementById('msg').textContent = r.ok ? 'Added' : 'Could not add';
};
</script>`);

const checkout = page('Checkout', `<h1>Checkout</h1>
<label>Email <input id="email" value="priya.sharma@gmail.com"></label><br><br>
<label>Card <input id="card" value="4485 2757 4230 8327"></label><br><br>
<button id="pay">Place order</button>
<p id="result"></p>
<script>
document.getElementById('pay').onclick = () => {
  const x = new XMLHttpRequest();
  x.open('POST', '/api/checkout/' + (1000 + Math.floor(Math.random() * 999)));
  x.setRequestHeader('content-type', 'application/json');
  x.setRequestHeader('authorization', 'Bearer demo-user-session-token-123');
  x.onload = () => {
    const b = JSON.parse(x.responseText);
    document.getElementById('result').textContent = x.status < 400 ? 'Order placed' : 'Payment failed: ' + b.message;
  };
  x.send(JSON.stringify({ email: document.getElementById('email').value, cardNumber: document.getElementById('card').value, cvv: '842', shipping: 'express' }));
};
</script>`);

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method === 'POST' && req.url === '/__fix') { fixed = true; return json(200, { fixed }); }
    if (req.method === 'POST' && req.url === '/__break') { fixed = false; return json(200, { fixed }); }
    if (req.url === '/' || req.url === '/cart') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(cart); }
    if (req.url === '/checkout') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(checkout); }
    if (req.method === 'POST' && req.url === '/api/cart/items') return json(200, { cartId: 'crt_8841', subtotal: 29000 });
    if (req.method === 'POST' && req.url.startsWith('/api/checkout/')) {
      if (!fixed) return json(500, { error: 'PAYMENT_GATEWAY_TIMEOUT', message: 'Payment gateway timeout after express shipping tax recalculation' });
      return json(200, { ok: true, orderId: 'ORD-' + Date.now().toString().slice(-6) });
    }
    json(404, { error: 'NOT_FOUND' });
  });
});
server.listen(PORT, '127.0.0.1', () => console.log(`Demo shop on http://localhost:${PORT} (bug ${fixed ? 'fixed' : 'present'})`));
