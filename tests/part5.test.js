const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ENABLE_EVAL_ACTORS = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test_secret_part5';
process.env.START_WORKER = 'false';

const { migrate } = require('../src/config/migrate');
const { pool, query } = require('../src/config/db');
const app = require('../src/app');

let server;
let baseUrl;

function signWebhook(rawBody) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.PAYMENT_WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function api(path, opts = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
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

describe('Part 5: Grounded AI Support (DB Tools Only)', () => {
  it('answers status & classifies delay reasons strictly from DB tools', async () => {
    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 2, near: { lat: 12.9, lng: 77.6 } }),
    });
    const [customer, otherCustomer] = actors.body.customers;
    const restaurant = actors.body.restaurants[0];
    const rider = actors.body.riders[0];

    const created = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': `idem-${crypto.randomUUID()}` },
      body: JSON.stringify({ restaurant_id: restaurant.id, total: 420 }),
    });
    const orderId = created.body.id;

    // 1. Real status when PLACED
    const q1 = await api('/api/support/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}` },
      body: JSON.stringify({ order_id: orderId, question: 'Where is my order?' }),
    });
    assert.equal(q1.status, 200);
    assert.equal(q1.body.status, 'PLACED');
    assert.equal(q1.body.grounded, true);
    assert.ok(q1.body.answer.includes('PLACED'));
    assert.ok(q1.body.tool_calls.some((t) => t.tool === 'getOrderDetails'));
    assert.ok(q1.body.tool_calls.some((t) => t.tool === 'classifyDelayReason'));

    // 2. Unauthorized customer blocked
    const forbidden = await api('/api/support/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherCustomer.token}` },
      body: JSON.stringify({ order_id: orderId, question: 'Where is my order?' }),
    });
    assert.equal(forbidden.status, 403);

    // 3. Non-existent order returns 404 (never invents status)
    const missing = await api('/api/support/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}` },
      body: JSON.stringify({ order_id: crypto.randomUUID(), question: 'Where is my order?' }),
    });
    assert.equal(missing.status, 404);

    // 4. Pay order -> simulate 20 min prep delay
    const whBody = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 420 } });
    await api('/api/payments/webhook', { method: 'POST', headers: { 'X-Signature': signWebhook(whBody) }, body: whBody });
    await query(`UPDATE orders SET accepted_at = NOW() - INTERVAL '20 minutes' WHERE id = $1`, [orderId]);

    const qPrep = await api('/api/support/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}` },
      body: JSON.stringify({ question: `Why is order ${orderId} late?` }),
    });
    assert.equal(qPrep.status, 200);
    assert.equal(qPrep.body.delay_reason, 'RESTAURANT_PREP_DELAY');
    assert.ok(qPrep.body.answer.includes('RESTAURANT_PREP_DELAY'));

    // 5. Mark READY + insert expired offer -> OFFER_TIMEOUTS
    await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    await query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'EXPIRED', NOW() - INTERVAL '30 seconds')`,
      [orderId, rider.id]
    );
    const qTimeout = await api('/api/support/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}` },
      body: JSON.stringify({ order_id: orderId, question: 'Why is it late?' }),
    });
    assert.equal(qTimeout.status, 200);
    assert.equal(qTimeout.body.delay_reason, 'OFFER_TIMEOUTS');

    // 6. Assign offline rider -> RIDER_OFFLINE
    await query(`UPDATE orders SET rider_id = $1, assigned_at = NOW() WHERE id = $2`, [rider.id, orderId]);
    await query(`UPDATE rider_locations SET updated_at = NOW() - INTERVAL '90 seconds' WHERE rider_id = $1`, [rider.id]);
    const qOffline = await api('/api/support/ask', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}` },
      body: JSON.stringify({ order_id: orderId, question: 'Why is it late?' }),
    });
    assert.equal(qOffline.status, 200);
    assert.equal(qOffline.body.delay_reason, 'RIDER_OFFLINE');
  });
});
