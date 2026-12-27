const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ENABLE_EVAL_ACTORS = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test_secret_race';
process.env.START_WORKER = 'false';

const { migrate } = require('../src/config/migrate');
const { pool, query } = require('../src/config/db');
const app = require('../src/app');
const { runOnce } = require('../src/modules/dispatch/dispatch.worker');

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

describe('Race Test: Concurrent Dispatch, Zero Double Assignment, Zero Over-Capacity', () => {
  it('serves OpenAPI spec at /openapi.json and Swagger UI at /docs', async () => {
    const specRes = await fetch(`${baseUrl}/openapi.json`);
    assert.equal(specRes.status, 200);
    const spec = await specRes.json();
    assert.ok(spec.paths['/api/orders']);
    assert.ok(spec.paths['/api/payments/webhook']);
    assert.ok(spec.paths['/api/orders/{id}/track']);
    assert.ok(spec.paths['/api/support/ask']);

    const docsRes = await fetch(`${baseUrl}/docs/`);
    assert.equal(docsRes.status, 200);
    const html = await docsRes.text();
    assert.match(html, /swagger/i);
  });

  it('handles 4 concurrent workers dispatching 30 orders to 15 riders (cap 2) with zero violations', async () => {
    // Use isolated region far from other tests
    const rand = Math.random() * 10;
    const near = { lat: -10 - rand, lng: -40 - rand };
    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 15,
        restaurants: 2,
        customers: 10,
        near,
        rider_capacity: 2,
      }),
    });
    const { riders, restaurants, customers } = actors.body;

    // Ping all riders around the restaurants
    await Promise.all(
      riders.map((r, idx) =>
        api(`/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({
            lat: near.lat + (idx - 7) * 0.0005,
            lng: near.lng + (idx % 3 - 1) * 0.0005,
          }),
        })
      )
    );

    // Create, pay, and mark READY 30 orders concurrently
    const orderIds = await Promise.all(
      Array.from({ length: 30 }, async (_, idx) => {
        const cust = customers[idx % customers.length];
        const rest = restaurants[idx % restaurants.length];
        const ord = await api('/api/orders', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${cust.token}`,
            'Idempotency-Key': `race-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({ restaurant_id: rest.id, total: 150 + idx }),
        });
        const orderId = ord.body.id;
        const whBody = JSON.stringify({
          id: `evt_${crypto.randomUUID()}`,
          type: 'payment.succeeded',
          data: { order_id: orderId, amount: 150 + idx },
        });
        await api('/api/payments/webhook', {
          method: 'POST',
          headers: { 'X-Signature': signWebhook(whBody) },
          body: whBody,
        });
        await api(`/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${rest.token}` },
          body: JSON.stringify({ status: 'READY' }),
        });
        return orderId;
      })
    );

    // Drain queue using 4 concurrent workers simulating parallel dispatchers
    for (let round = 0; round < 6; round++) {
      await Promise.all([runOnce(10), runOnce(10), runOnce(10), runOnce(10)]);
    }

    // Check zero double PENDING offers per order
    const dupPending = await query(
      `SELECT order_id, COUNT(*)::int AS cnt
       FROM dispatch_offers
       WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'
       GROUP BY order_id
       HAVING COUNT(*) > 1`,
      [orderIds]
    );
    assert.equal(dupPending.rows.length, 0, 'Found order with multiple pending offers');

    // Have all riders race to accept every offer they see (including duplicate concurrent accepts!)
    const acceptPromises = [];
    for (const r of riders) {
      const offersRes = await api(`/api/riders/${r.id}/offers`, {
        headers: { Authorization: `Bearer ${r.token}` },
      });
      for (const offer of offersRes.body.offers) {
        // Fire 2 simultaneous accepts for the same offer to hammer row locks
        acceptPromises.push(
          api(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
          }),
          api(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
          })
        );
      }
    }
    await Promise.all(acceptPromises);

    // Verify zero double accepted offers per order
    const dupAccepted = await query(
      `SELECT order_id, COUNT(*)::int AS cnt
       FROM dispatch_offers
       WHERE order_id = ANY($1::uuid[]) AND status = 'ACCEPTED'
       GROUP BY order_id
       HAVING COUNT(*) > 1`,
      [orderIds]
    );
    assert.equal(dupAccepted.rows.length, 0, 'Found order assigned to multiple riders!');

    // Verify zero riders over capacity
    const riderIds = riders.map((r) => r.id);
    const overCap = await query(
      `SELECT r.id, r.capacity, COUNT(o.id)::int AS active
       FROM riders r
       LEFT JOIN orders o ON o.rider_id = r.id AND o.status IN ('READY', 'PICKED_UP')
       WHERE r.id = ANY($1::uuid[])
       GROUP BY r.id, r.capacity
       HAVING COUNT(o.id) > r.capacity`,
      [riderIds]
    );
    assert.equal(overCap.rows.length, 0, 'Found rider exceeding capacity!');

    // Verify assigned orders all have exactly one rider
    const assignedRes = await query(
      `SELECT COUNT(*)::int AS cnt FROM orders WHERE id = ANY($1::uuid[]) AND rider_id IS NOT NULL`,
      [orderIds]
    );
    assert.ok(assignedRes.rows[0].cnt > 0, 'Expected orders to be assigned');
  });
});
