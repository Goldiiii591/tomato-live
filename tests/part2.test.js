const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ENABLE_EVAL_ACTORS = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.PAYMENT_WEBHOOK_SECRET = 'whsec_test_secret_part2';
process.env.START_WORKER = 'false';

const { migrate } = require('../src/config/migrate');
const { pool, query } = require('../src/config/db');
const app = require('../src/app');

let server;
let baseUrl;
let customer;
let restaurant;
let rider;

function signWebhook(rawBody, secret = process.env.PAYMENT_WEBHOOK_SECRET, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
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
  const actors = await api('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({ riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 } }),
  });
  customer = actors.body.customers[0];
  restaurant = actors.body.restaurants[0];
  rider = actors.body.riders[0];
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await pool.end();
});

describe('Part 2: Orders, Idempotency, State Machine, Payment Webhook', () => {
  it('requires Idempotency-Key and deduplicates concurrent identical requests', async () => {
    const payload = JSON.stringify({
      restaurant_id: restaurant.id,
      items: [{ name: 'Margherita', price: 250, qty: 2 }],
      delivery_location: { lat: 12.98, lng: 77.60 },
    });

    const missing = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}` },
      body: payload,
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, 'MISSING_IDEMPOTENCY_KEY');

    const key = `idem-${crypto.randomUUID()}`;
    const [r1, r2, r3] = await Promise.all([
      api('/api/orders', { method: 'POST', headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key }, body: payload }),
      api('/api/orders', { method: 'POST', headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key }, body: payload }),
      api('/api/orders', { method: 'POST', headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key }, body: payload }),
    ]);

    assert.equal(r1.body.id, r2.body.id);
    assert.equal(r2.body.id, r3.body.id);
    assert.equal(r1.body.status, 'PLACED');
    assert.equal(r1.body.total, 500);

    const conflict = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ name: 'Pepperoni', price: 999, qty: 1 }],
      }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  });

  it('enforces state machine and payment webhook verification/idempotency', async () => {
    const key = `idem-${crypto.randomUUID()}`;
    const created = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ name: 'Biryani', price: 300, qty: 1 }],
      }),
    });
    assert.equal(created.status, 201);
    const orderId = created.body.id;

    // Cannot accept before payment succeeds
    const acceptBeforePay = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    assert.equal(acceptBeforePay.status, 409);
    assert.equal(acceptBeforePay.body.error.code, 'PAYMENT_REQUIRED');

    // Cannot jump PLACED -> READY
    const jump = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    assert.equal(jump.status, 409);
    assert.equal(jump.body.error.code, 'ILLEGAL_TRANSITION');

    // Forged signature rejected
    const eventId = `evt_${crypto.randomUUID()}`;
    const rawWebhook = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 300 },
    });
    const forged = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(rawWebhook, 'wrong_secret') },
      body: rawWebhook,
    });
    assert.equal(forged.status, 401);
    assert.equal(forged.body.error.code, 'INVALID_SIGNATURE');

    // Expired timestamp rejected
    const oldTs = Math.floor(Date.now() / 1000) - 600;
    const expired = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(rawWebhook, process.env.PAYMENT_WEBHOOK_SECRET, oldTs) },
      body: rawWebhook,
    });
    assert.equal(expired.status, 401);
    assert.equal(expired.body.error.code, 'SIGNATURE_EXPIRED');

    // Mismatched amount rejected
    const badAmtRaw = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 1 },
    });
    const badAmt = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(badAmtRaw) },
      body: badAmtRaw,
    });
    assert.equal(badAmt.status, 422);
    assert.equal(badAmt.body.error.code, 'AMOUNT_MISMATCH');

    // Valid webhook accepts order
    const ok = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(rawWebhook) },
      body: rawWebhook,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.duplicate, false);
    assert.equal(ok.body.status, 'ACCEPTED');

    // Replay same webhook event id -> idempotent duplicate
    const replay = await api('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(rawWebhook) },
      body: rawWebhook,
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);

    // Restaurant confirming ACCEPTED after payment webhook succeeds idempotently
    const restAccept = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    assert.equal(restAccept.status, 200);
    assert.equal(restAccept.body.status, 'ACCEPTED');

    // Restaurant marks READY -> enqueues dispatch job in DB
    const ready = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    assert.equal(ready.status, 200);
    assert.equal(ready.body.status, 'READY');

    const jobRes = await query(
      `SELECT * FROM jobs WHERE type = 'dispatch_order' AND payload->>'order_id' = $1`,
      [orderId]
    );
    assert.equal(jobRes.rows.length, 1);

    // Customer cannot cancel once READY
    const custCancel = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}` },
      body: JSON.stringify({ status: 'CANCELLED' }),
    });
    assert.equal(custCancel.status, 403);

    // Unassigned rider cannot inspect order
    const riderView = await api(`/api/orders/${orderId}`, {
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    assert.equal(riderView.status, 403);

    // Customer can inspect order with history
    const custView = await api(`/api/orders/${orderId}`, {
      headers: { Authorization: `Bearer ${customer.token}` },
    });
    assert.equal(custView.status, 200);
    assert.equal(custView.body.id, orderId);
    assert.equal(custView.body.status, 'READY');
    assert.equal(custView.body.total, 300);
    assert.equal(custView.body.status_history.length, 3);
  });

  it('allows customer to cancel PLACED order and rejects later transitions', async () => {
    const created = await api('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': `idem-${crypto.randomUUID()}` },
      body: JSON.stringify({ restaurant_id: restaurant.id, total: 120 }),
    });
    const orderId = created.body.id;

    const cancelled = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${customer.token}` },
      body: JSON.stringify({ status: 'CANCELLED', reason: 'changed mind' }),
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, 'CANCELLED');

    const afterCancel = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    assert.equal(afterCancel.status, 409);
    assert.equal(afterCancel.body.error.code, 'ILLEGAL_TRANSITION');
  });
});
