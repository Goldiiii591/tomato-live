const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ENABLE_EVAL_ACTORS = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test_secret_part4';
process.env.START_WORKER = 'false';

const { migrate } = require('../src/config/migrate');
const { pool } = require('../src/config/db');
const app = require('../src/app');
const { dispatchOrder } = require('../src/modules/dispatch/dispatch.service');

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

async function waitForEvents(reader, targetCount, timeoutMs = 4000) {
  const events = [];
  let buffer = '';
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;

  while (events.length < targetCount && Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('SSE timeout')), remaining)),
    ]);
    if (result.done) break;
    buffer += decoder.decode(result.value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';
    for (const part of parts) {
      for (const line of part.split('\n')) {
        if (line.startsWith('data: ')) {
          events.push(JSON.parse(line.slice(6)));
        }
      }
    }
  }
  return events;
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
  if (server) {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  await pool.end();
});

describe('Part 4: SSE Live Tracking with ETA', () => {
  it('streams real-time order status, rider location, and decreasing ETA', async () => {
    const near = { lat: 13.0827, lng: 80.2707 };
    const actors = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 2 }),
    });
    const rider = actors.body.riders[0];
    const restaurant = actors.body.restaurants[0];
    const customer = actors.body.customers[0];

    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: near.lat, lng: near.lng }),
    });

    const created = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': `idem-${crypto.randomUUID()}` },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        total: 350,
        delivery_location: { lat: near.lat + 0.03, lng: near.lng },
      }),
    });
    const orderId = created.body.id;

    // Open SSE stream as customer
    const controller = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { Authorization: `Bearer ${customer.token}` },
      signal: controller.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') || '', /text\/event-stream/);
    const reader = sseRes.body.getReader();

    // 1. Initial PLACED snapshot
    const initial = await waitForEvents(reader, 1);
    assert.equal(initial[0].order_id, orderId);
    assert.equal(initial[0].status, 'PLACED');
    assert.ok(initial[0].eta_seconds > 0);

    // Trigger updates while stream is open
    const whBody = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 350 },
    });
    await api('/api/payments/webhook', { method: 'POST', headers: { 'X-Signature': signWebhook(whBody) }, body: whBody });
    await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    const d = await dispatchOrder(orderId);
    await api(`/api/riders/${rider.id}/offers/${d.offer.id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    // Rider moves closer to dropoff
    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: near.lat + 0.015, lng: near.lng }),
    });
    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
      body: JSON.stringify({ lat: near.lat + 0.025, lng: near.lng }),
    });

    const updates = await waitForEvents(reader, 6);
    const pickedEvents = updates.filter((e) => e.status === 'PICKED_UP' && e.rider_location);
    assert.ok(pickedEvents.length >= 2, `Expected >=2 PICKED_UP location events, got ${pickedEvents.length}`);
    const firstEta = pickedEvents[0].eta_seconds;
    const lastEta = pickedEvents[pickedEvents.length - 1].eta_seconds;
    assert.ok(lastEta < firstEta, `Expected ETA to decrease (${firstEta} -> ${lastEta})`);

    await reader.cancel().catch(() => {});
    controller.abort();
  });
});
