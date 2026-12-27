const crypto = require('crypto');
const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../middleware/error');
const { canTransition, canRoleTransition } = require('./orderState');
const { enqueueJob } = require('../dispatch/jobs');

function formatOrder(row, extras = {}) {
  if (!row) return null;
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    items: row.items || [],
    total: Number(row.total),
    pickup_lat: row.pickup_lat,
    pickup_lng: row.pickup_lng,
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    cancel_reason: row.cancel_reason || null,
    placed_at: row.placed_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    assigned_at: row.assigned_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    ...extras,
  };
}

function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function resolveTotal(items, explicitTotal) {
  if (typeof explicitTotal === 'number' && Number.isFinite(explicitTotal)) {
    return Number(explicitTotal.toFixed(2));
  }
  let sum = 0;
  for (const item of items || []) {
    const price = Number(item.price ?? 0);
    const qty = Number(item.qty ?? item.quantity ?? 1);
    sum += price * qty;
  }
  return Number(sum.toFixed(2));
}

function resolveCoords(body, restLat, restLng) {
  const dropObj = body.delivery_location || body.delivery || body.dropoff || null;
  const lat = body.delivery_lat ?? dropObj?.lat ?? restLat + 0.01;
  const lng = body.delivery_lng ?? dropObj?.lng ?? restLng + 0.01;
  return { lat: Number(lat), lng: Number(lng) };
}

// Optional event hook wired by tracking module in Part 4
let onOrderChanged = () => {};
function setOrderChangeListener(fn) {
  onOrderChanged = typeof fn === 'function' ? fn : () => {};
}

async function createOrder({ customerId, idempotencyKey, body }) {
  const items = body.items || [];
  const total = resolveTotal(items, body.total ?? body.amount);
  const requestHash = hashPayload({
    restaurant_id: body.restaurant_id,
    items,
    total,
    delivery_lat: body.delivery_lat ?? body.delivery_location?.lat ?? body.delivery?.lat ?? body.dropoff?.lat ?? null,
    delivery_lng: body.delivery_lng ?? body.delivery_location?.lng ?? body.delivery?.lng ?? body.dropoff?.lng ?? null,
  });

  const result = await withTransaction(async (client) => {
    const restRes = await client.query(
      `SELECT id, lat, lng FROM restaurants WHERE id = $1`,
      [body.restaurant_id]
    );
    const restaurant = restRes.rows[0];
    if (!restaurant) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
    }

    // Fast path: check existing order with same idempotency key
    const existingRes = await client.query(
      `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
      [customerId, idempotencyKey]
    );
    if (existingRes.rows[0]) {
      const existing = existingRes.rows[0];
      if (existing.request_hash && existing.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      return { order: formatOrder(existing), replayed: true };
    }

    const delivery = resolveCoords(body, restaurant.lat, restaurant.lng);
    const pickupLat = body.pickup_lat ?? restaurant.lat;
    const pickupLng = body.pickup_lng ?? restaurant.lng;

    // Atomic insert guarded by unique (customer_id, idempotency_key) index
    const insertRes = await client.query(
      `INSERT INTO orders (
         customer_id, restaurant_id, idempotency_key, request_hash,
         status, payment_status, items, total,
         pickup_lat, pickup_lng, delivery_lat, delivery_lng
       )
       VALUES ($1, $2, $3, $4, 'PLACED', 'PENDING', $5::jsonb, $6, $7, $8, $9, $10)
       ON CONFLICT (customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL
       DO NOTHING
       RETURNING *`,
      [
        customerId,
        restaurant.id,
        idempotencyKey,
        requestHash,
        JSON.stringify(items),
        total,
        pickupLat,
        pickupLng,
        delivery.lat,
        delivery.lng,
      ]
    );

    if (!insertRes.rows[0]) {
      // Concurrent duplicate won the insert race — return it safely
      const winnerRes = await client.query(
        `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
        [customerId, idempotencyKey]
      );
      const winner = winnerRes.rows[0];
      if (winner.request_hash && winner.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      return { order: formatOrder(winner), replayed: true };
    }

    const order = insertRes.rows[0];
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, NULL, 'PLACED', $2, 'customer', 'order_created')`,
      [order.id, customerId]
    );

    return { order: formatOrder(order), replayed: false };
  });

  if (!result.replayed) {
    onOrderChanged(result.order.id);
  }
  return result;
}

function assertOrderAccess(order, user) {
  if (user.role === 'admin') return;
  if (user.role === 'customer' && order.customer_id === user.id) return;
  if (user.role === 'restaurant' && order.restaurant_id === user.id) return;
  if (user.role === 'rider' && order.rider_id === user.id) return;
  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

async function getOrderById(orderId, user) {
  const { rows } = await query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const row = rows[0];
  if (!row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  assertOrderAccess(row, user);

  const histRes = await query(
    `SELECT from_status, to_status, actor_id, actor_role, reason, created_at
     FROM order_status_history
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [orderId]
  );

  let riderLocation = null;
  if (row.rider_id) {
    const locRes = await query(
      `SELECT lat, lng, is_online, updated_at FROM rider_locations WHERE rider_id = $1`,
      [row.rider_id]
    );
    riderLocation = locRes.rows[0] || null;
  }

  const { computeEta } = require('../tracking/eta');
  const eta = computeEta(row, riderLocation);

  return formatOrder(row, {
    status_history: histRes.rows,
    rider_location: riderLocation,
    eta_seconds: eta.eta_seconds,
    eta_minutes: eta.eta_minutes,
    distance_km: eta.distance_km,
  });
}

async function transitionOrderStatus({ orderId, toStatus, reason = null, actor }) {
  const updated = await withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const order = rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }

    // Ownership checks for non-admins
    if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'Order does not belong to this restaurant');
    }
    if (actor.role === 'customer' && order.customer_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'Order does not belong to this customer');
    }
    if (actor.role === 'rider' && order.rider_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'Order is not assigned to this rider');
    }

    // Allow idempotent restaurant/admin ACCEPT if the payment webhook already moved PLACED -> ACCEPTED
    if (
      order.status === 'ACCEPTED' &&
      toStatus === 'ACCEPTED' &&
      order.payment_status === 'SUCCEEDED' &&
      (actor.role === 'restaurant' || actor.role === 'admin')
    ) {
      return formatOrder(order);
    }

    if (!canTransition(order.status, toStatus)) {
      throw new AppError(
        409,
        'ILLEGAL_TRANSITION',
        `Cannot transition order from ${order.status} to ${toStatus}`
      );
    }

    if (!canRoleTransition(actor.role, order.status, toStatus)) {
      throw new AppError(
        403,
        'FORBIDDEN_TRANSITION',
        `Role ${actor.role} cannot transition order from ${order.status} to ${toStatus}`
      );
    }

    // M6: only accept order after payment succeeds
    if (toStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
      throw new AppError(
        409,
        'PAYMENT_REQUIRED',
        'Order cannot be accepted until payment succeeds'
      );
    }

    const timestampCol = {
      ACCEPTED: 'accepted_at',
      READY: 'ready_at',
      PICKED_UP: 'picked_up_at',
      DELIVERED: 'delivered_at',
      CANCELLED: 'cancelled_at',
    }[toStatus];

    const cancelReasonVal = toStatus === 'CANCELLED' ? reason || 'cancelled_by_' + actor.role : order.cancel_reason;
    const nextPaymentStatus =
      toStatus === 'CANCELLED' && order.payment_status === 'SUCCEEDED' ? 'REFUNDED' : order.payment_status;

    const updRes = await client.query(
      `UPDATE orders
       SET status = $1,
           ${timestampCol} = NOW(),
           cancel_reason = $2,
           payment_status = $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [toStatus, cancelReasonVal, nextPaymentStatus, orderId]
    );
    const nextOrder = updRes.rows[0];

    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orderId, order.status, toStatus, actor.id, actor.role, reason || null]
    );

    // Enqueue async dispatch job when food is READY (never run dispatch inside HTTP request)
    if (toStatus === 'READY' && !nextOrder.rider_id) {
      await enqueueJob(
        'dispatch_order',
        { order_id: orderId },
        { dedupeKey: `dispatch_order:${orderId}` },
        client
      );
    }

    // Release rider capacity and cancel pending offers on DELIVERED or CANCELLED
    if (toStatus === 'CANCELLED') {
      await client.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId]
      );
    }

    if ((toStatus === 'DELIVERED' || toStatus === 'CANCELLED') && nextOrder.rider_id) {
      await client.query(
        `UPDATE riders
         SET active_orders = (
           SELECT COUNT(*)::int FROM orders
           WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')
         )
         WHERE id = $1`,
        [nextOrder.rider_id]
      );
    }

    return formatOrder(nextOrder);
  });

  onOrderChanged(updated.id);
  return updated;
}

module.exports = {
  formatOrder,
  createOrder,
  getOrderById,
  assertOrderAccess,
  transitionOrderStatus,
  setOrderChangeListener,
};
