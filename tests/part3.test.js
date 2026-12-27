const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ENABLE_EVAL_ACTORS = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test_secret_part3';
process.env.START_WORKER = 'false';

const { migrate } = require('../src/config/migrate');
const { pool, query } = require('../src/config/db');
const app = require('../src/app');
const { dispatchOrder, handleOfferTimeout, sweepOfflineRiders } = require('../src/modules/dispatch/dispatch.service');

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

async function createReadyOrder(customer, restaurant, total = 200) {
  const created = await api('/api/orders', {
    method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': `idem-${crypto.randomUUID()}` },
    body: JSON.stringify({ restaurant_id: restaurant.id, total }),
  });
  const orderId = created.body.id;
  const whBody = JSON.stringify({ id: `evt_${crypto.randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: total } });
  await api('/api/payments/webhook', { method: 'POST', headers: { 'X-Signature': signWebhook(whBody) }, body: whBody });
  const ready = await api(`/api/orders/${orderId}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restaurant.token}` },
    body: JSON.stringify({ status: 'READY' }),
  });
  assert.equal(ready.status, 200);
  return orderId;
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

describe('Part 3: Rider Locations, Offline 60s, Dispatch 30s Timeout, Row Locks', () => {
  it('assigns nearest online rider, skips offline riders (>60s), and moves offer after timeout', async () => {
    // Use unique isolated coordinates far from other tests and prior runs
    const rand = Math.random() * 10;
    const near = { lat: 28 + rand, lng: 70 + rand };
    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({ riders: 3, restaurants: 1, customers: 1, near, rider_capacity: 1 }),
    });
    const [rOffline, rNearest, rSecond] = actors.body.riders;
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    // rOffline is closest but silent for 65 seconds
    await api(`/api/riders/${rOffline.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rOffline.token}` },
      body: JSON.stringify({ lat: near.lat, lng: near.lng }),
    });
    await query(`UPDATE rider_locations SET updated_at = NOW() - INTERVAL '65 seconds' WHERE rider_id = $1`, [rOffline.id]);
    await sweepOfflineRiders(60);

    const locCheck = await query(`SELECT is_online FROM rider_locations WHERE rider_id = $1`, [rOffline.id]);
    assert.equal(locCheck.rows[0].is_online, false);

    // rNearest is 0.001 deg away; rSecond is 0.005 deg away
    await api(`/api/riders/${rNearest.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rNearest.token}` },
      body: JSON.stringify({ lat: near.lat + 0.001, lng: near.lng }),
    });
    await api(`/api/riders/${rSecond.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rSecond.token}` },
      body: JSON.stringify({ lat: near.lat + 0.005, lng: near.lng }),
    });

    const orderId = await createReadyOrder(customer, restaurant);

    // Run 3 parallel dispatchOrder calls — only ONE offer must be created, to rNearest
    await Promise.all([dispatchOrder(orderId), dispatchOrder(orderId), dispatchOrder(orderId)]);

    const offersNear = await api(`/api/riders/${rNearest.id}/offers`, {
      headers: { Authorization: `Bearer ${rNearest.token}` },
    });
    assert.equal(offersNear.status, 200);
    assert.equal(offersNear.body.offers.length, 1);
    assert.equal(offersNear.body.offers[0].order_id, orderId);
    const firstOfferId = offersNear.body.offers[0].offer_id;

    // Simulate 30s timeout passing
    await query(`UPDATE dispatch_offers SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [firstOfferId]);

    // Late acceptance must fail with 409 OFFER_EXPIRED
    const lateAccept = await api(`/api/riders/${rNearest.id}/offers/${firstOfferId}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rNearest.token}` },
    });
    assert.equal(lateAccept.status, 409);
    assert.equal(lateAccept.body.error.code, 'OFFER_EXPIRED');

    // Timeout handler is safe/idempotent & next dispatch moves to rSecond
    await handleOfferTimeout(firstOfferId);
    const secondDispatch = await dispatchOrder(orderId);
    assert.equal(secondDispatch.offered, true);
    assert.equal(secondDispatch.offer.rider_id, rSecond.id);

    // rSecond accepts before expiry
    const accept2 = await api(`/api/riders/${rSecond.id}/offers/${secondDispatch.offer.id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rSecond.token}` },
    });
    assert.equal(accept2.status, 200);
    assert.equal(accept2.body.order_id, orderId);
    assert.equal(accept2.body.rider_id, rSecond.id);

    // rSecond is at capacity 1 -> should NOT receive a second order
    const orderId2 = await createReadyOrder(customer, restaurant);
    const d2 = await dispatchOrder(orderId2);
    assert.equal(d2.offered, true);
    assert.equal(d2.offer.rider_id, rNearest.id);

    // rSecond completes pickup & delivery
    const picked = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rSecond.token}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    assert.equal(picked.status, 200);
    const delivered = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rSecond.token}` },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });
    assert.equal(delivered.status, 200);

    const riderRow = await query(`SELECT active_orders FROM riders WHERE id = $1`, [rSecond.id]);
    assert.equal(riderRow.rows[0].active_orders, 0);
  });

  it('prevents over-capacity even if two offers are accepted simultaneously', async () => {
    const rand = Math.random() * 10;
    const near = { lat: 15 + rand, lng: 75 + rand };
    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 }),
    });
    const rider = actors.body.riders[0];
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: near.lat, lng: near.lng }),
    });

    const o1 = await createReadyOrder(customer, restaurant);
    const o2 = await createReadyOrder(customer, restaurant);

    const d1 = await dispatchOrder(o1);
    const d2 = await dispatchOrder(o2);
    assert.equal(d1.offered, true);
    assert.equal(d2.offered, true);

    const [a1, a2] = await Promise.all([
      api(`/api/riders/${rider.id}/offers/${d1.offer.id}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
      }),
      api(`/api/riders/${rider.id}/offers/${d2.offer.id}/accept`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
      }),
    ]);

    const statuses = [a1.status, a2.status].sort();
    assert.deepEqual(statuses, [200, 409]);

    const countRes = await query(
      `SELECT COUNT(*)::int AS cnt FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [rider.id]
    );
    assert.equal(countRes.rows[0].cnt, 1);
  });
});
