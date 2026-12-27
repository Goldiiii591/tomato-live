const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

process.env.ENABLE_EVAL_ACTORS = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test_secret_demo';
process.env.START_WORKER = 'false';

const { migrate } = require('../src/config/migrate');
const { pool } = require('../src/config/db');
const app = require('../src/app');

let server;
let baseUrl;

async function api(urlPath, opts = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await res.json();
  return { status: res.status, body };
}

before(async () => {
  await migrate();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await pool.end();
});

describe('Demo UI and demo-only payment route', () => {
  it('serves the mobile demo page at GET / without exposing any webhook secret', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    const html = await htmlRes.text();
    assert.match(html, /Tomato Live/);
    assert.match(html, /Create Order/);

    const jsRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);
    const js = await jsRes.text();

    const publicDir = path.join(__dirname, '..', 'public');
    for (const file of fs.readdirSync(publicDir)) {
      const fullPath = path.join(publicDir, file);
      if (!fs.statSync(fullPath).isFile()) continue;
      const content = fs.readFileSync(fullPath, 'utf8');
      assert.equal(content.includes('whsec_'), false, `${file} must not contain webhook secret`);
      assert.equal(content.includes('PAYMENT_WEBHOOK_SECRET'), false, `${file} must not mention webhook secret env`);
    }
    for (const img of ['/images/bg-spread.jpg', '/images/masala-dosa.jpg', '/images/paneer-tikka.jpg']) {
      const imgRes = await fetch(`${baseUrl}${img}`);
      assert.equal(imgRes.status, 200, `${img} should be served`);
      assert.match(imgRes.headers.get('content-type') || '', /image\/jpeg/);
    }
    assert.ok(js.includes('/api/demo/pay'));
  });

  it('allows POST /api/demo/pay only for demo-ui orders owned by eval customers', async () => {
    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 2, near: { lat: 12.9, lng: 77.6 } }),
    });
    const [demoCust, otherDemoCust] = actors.body.customers;
    const restaurant = actors.body.restaurants[0];

    // Real registered customer
    const realReg = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: `real-${crypto.randomUUID()}@example.com`,
        password: 'password123',
        name: 'Real User',
        role: 'customer',
      }),
    });
    const realOrder = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${realReg.body.token}`, 'Idempotency-Key': `demo-ui-${crypto.randomUUID()}` },
      body: JSON.stringify({ restaurant_id: restaurant.id, total: 200 }),
    });
    const realPay = await api('/api/demo/pay', {
      method: 'POST',
      headers: { Authorization: `Bearer ${realReg.body.token}` },
      body: JSON.stringify({ order_id: realOrder.body.id }),
    });
    assert.equal(realPay.status, 403);
    assert.equal(realPay.body.error.code, 'DEMO_ONLY');

    // Eval customer order without demo-ui- key
    const nonDemoOrder = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${demoCust.token}`, 'Idempotency-Key': `normal-${crypto.randomUUID()}` },
      body: JSON.stringify({ restaurant_id: restaurant.id, total: 200 }),
    });
    const nonDemoPay = await api('/api/demo/pay', {
      method: 'POST',
      headers: { Authorization: `Bearer ${demoCust.token}` },
      body: JSON.stringify({ order_id: nonDemoOrder.body.id }),
    });
    assert.equal(nonDemoPay.status, 403);
    assert.equal(nonDemoPay.body.error.code, 'DEMO_ONLY');

    // Valid demo UI order
    const demoOrder = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${demoCust.token}`, 'Idempotency-Key': `demo-ui-${crypto.randomUUID()}` },
      body: JSON.stringify({ restaurant_id: restaurant.id, total: 480 }),
    });
    assert.equal(demoOrder.status, 201);

    // Another demo customer cannot pay it
    const otherPay = await api('/api/demo/pay', {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherDemoCust.token}` },
      body: JSON.stringify({ order_id: demoOrder.body.id }),
    });
    assert.equal(otherPay.status, 403);

    // Owner demo customer pays cleanly
    const okPay = await api('/api/demo/pay', {
      method: 'POST',
      headers: { Authorization: `Bearer ${demoCust.token}` },
      body: JSON.stringify({ order_id: demoOrder.body.id }),
    });
    assert.equal(okPay.status, 200);
    assert.equal(okPay.body.status, 'ACCEPTED');
    assert.equal(okPay.body.demo, true);

    // Second pay rejected
    const replayPay = await api('/api/demo/pay', {
      method: 'POST',
      headers: { Authorization: `Bearer ${demoCust.token}` },
      body: JSON.stringify({ order_id: demoOrder.body.id }),
    });
    assert.equal(replayPay.status, 409);
  });
});
