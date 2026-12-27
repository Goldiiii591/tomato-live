/**
 * Optional load simulator: creates 200 orders and 100 moving riders against a running server.
 * Usage: BASE_URL=http://localhost:3000 PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test node scripts/simulator.js
 */
const crypto = require('crypto');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || '';
const RIDER_COUNT = Number(process.env.RIDER_COUNT || 100);
const ORDER_COUNT = Number(process.env.ORDER_COUNT || 200);

function sign(rawBody) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${ts}.${rawBody}`).digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function req(path, opts = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  return { status: res.status, body: await res.json() };
}

async function main() {
  if (!WEBHOOK_SECRET) {
    console.error('Set PAYMENT_WEBHOOK_SECRET to sign simulated payments.');
    process.exit(1);
  }

  const near = { lat: 12.9716, lng: 77.5946 };
  console.log(`Seeding ${RIDER_COUNT} riders, 5 restaurants, 20 customers...`);
  const actors = await req('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({ riders: RIDER_COUNT, restaurants: 5, customers: 20, near, rider_capacity: 2 }),
  });
  const { riders, restaurants, customers } = actors.body;

  // Ping initial rider locations
  await Promise.all(
    riders.map((r, i) =>
      req(`/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${r.token}` },
        body: JSON.stringify({
          lat: near.lat + ((i % 10) - 5) * 0.002,
          lng: near.lng + (Math.floor(i / 10) - 5) * 0.002,
        }),
      })
    )
  );

  console.log(`Creating and readying ${ORDER_COUNT} orders...`);
  const created = [];
  for (let i = 0; i < ORDER_COUNT; i++) {
    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const ord = await req('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cust.token}`, 'Idempotency-Key': `sim-${Date.now()}-${i}` },
      body: JSON.stringify({ restaurant_id: rest.id, total: 100 + (i % 5) * 50 }),
    });
    const raw = JSON.stringify({
      id: `sim_evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: ord.body.id, amount: ord.body.total },
    });
    await req('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': sign(raw) },
      body: raw,
    });
    await req(`/api/orders/${ord.body.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
    created.push(ord.body.id);
  }

  console.log('Moving riders and accepting offers for 15 seconds...');
  let accepted = 0;
  for (let tick = 0; tick < 3; tick++) {
    await new Promise((r) => setTimeout(r, 2000));
    await Promise.all(
      riders.map(async (r, i) => {
        await req(`/api/riders/${r.id}/location`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${r.token}` },
          body: JSON.stringify({
            lat: near.lat + ((i % 10) - 5) * 0.002 + tick * 0.0003,
            lng: near.lng + (Math.floor(i / 10) - 5) * 0.002,
          }),
        });
        const offers = await req(`/api/riders/${r.id}/offers`, {
          headers: { Authorization: `Bearer ${r.token}` },
        });
        for (const o of offers.body.offers || []) {
          const res = await req(`/api/riders/${r.id}/offers/${o.offer_id}/accept`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${r.token}` },
          });
          if (res.status === 200) accepted += 1;
        }
      })
    );
  }

  console.log(`Done. Orders created: ${created.length}, Offers accepted: ${accepted}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
