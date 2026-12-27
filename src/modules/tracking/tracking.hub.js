const { query } = require('../../config/db');
const { computeEta } = require('./eta');

// Map<orderId, Set<ServerResponse>>
const subscribers = new Map();

function subscribe(orderId, res) {
  let set = subscribers.get(orderId);
  if (!set) {
    set = new Set();
    subscribers.set(orderId, set);
  }
  set.add(res);
}

function unsubscribe(orderId, res) {
  const set = subscribers.get(orderId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) {
    subscribers.delete(orderId);
  }
}

async function buildTrackingSnapshot(orderId) {
  const ordRes = await query(
    `SELECT id, status, rider_id, payment_status,
            pickup_lat, pickup_lng, delivery_lat, delivery_lng,
            accepted_at, ready_at, assigned_at, picked_up_at, delivered_at, updated_at
     FROM orders WHERE id = $1`,
    [orderId]
  );
  const order = ordRes.rows[0];
  if (!order) return null;

  let riderLocation = null;
  if (order.rider_id) {
    const locRes = await query(
      `SELECT lat, lng, heading, speed_mps, is_online, updated_at
       FROM rider_locations WHERE rider_id = $1`,
      [order.rider_id]
    );
    riderLocation = locRes.rows[0] || null;
  }

  const eta = computeEta(order, riderLocation);
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    rider_location: riderLocation,
    eta_seconds: eta.eta_seconds,
    eta_minutes: eta.eta_minutes,
    distance_km: eta.distance_km,
    timestamp: new Date().toISOString(),
  };
}

function sendSse(res, payload) {
  try {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch (_err) {
    // Client disconnected; cleanup handled on 'close'
  }
}

async function publishOrderUpdate(orderId) {
  const set = subscribers.get(orderId);
  if (!set || set.size === 0) return;

  try {
    const snapshot = await buildTrackingSnapshot(orderId);
    if (!snapshot) return;
    for (const res of set) {
      sendSse(res, snapshot);
    }
  } catch (err) {
    console.error('[tracking] publish error:', err.message);
  }
}

module.exports = {
  subscribe,
  unsubscribe,
  buildTrackingSnapshot,
  sendSse,
  publishOrderUpdate,
};
