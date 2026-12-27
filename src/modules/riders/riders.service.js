const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../middleware/error');
const { enqueueJob } = require('../dispatch/jobs');

let onRiderLocationChanged = () => {};
let onOrderAssigned = () => {};

function setRiderLocationListener(fn) {
  onRiderLocationChanged = typeof fn === 'function' ? fn : () => {};
}

function setOrderAssignedListener(fn) {
  onOrderAssigned = typeof fn === 'function' ? fn : () => {};
}

function assertRiderAccess(riderId, user) {
  if (user.role === 'admin') return;
  if (user.role === 'rider' && user.id === riderId) return;
  throw new AppError(403, 'FORBIDDEN', 'You can only access your own rider account');
}

async function updateRiderLocation({ riderId, lat, lng, heading = null, speed_mps = null, user }) {
  assertRiderAccess(riderId, user);

  const riderCheck = await query(`SELECT id FROM riders WHERE id = $1`, [riderId]);
  if (!riderCheck.rows[0]) {
    throw new AppError(404, 'RIDER_NOT_FOUND', 'Rider not found');
  }

  const { rows } = await query(
    `INSERT INTO rider_locations (rider_id, lat, lng, heading, speed_mps, is_online, updated_at)
     VALUES ($1, $2, $3, $4, $5, TRUE, NOW())
     ON CONFLICT (rider_id) DO UPDATE
     SET lat = EXCLUDED.lat,
         lng = EXCLUDED.lng,
         heading = EXCLUDED.heading,
         speed_mps = EXCLUDED.speed_mps,
         is_online = TRUE,
         updated_at = NOW()
     RETURNING rider_id, lat, lng, heading, speed_mps, is_online, updated_at`,
    [riderId, lat, lng, heading, speed_mps]
  );

  // Notify tracking subscribers for active orders assigned to this rider
  const activeOrders = await query(
    `SELECT id FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
    [riderId]
  );
  for (const ord of activeOrders.rows) {
    onRiderLocationChanged(ord.id);
  }

  return rows[0];
}

async function getRiderOffers({ riderId, user }) {
  assertRiderAccess(riderId, user);

  const { rows } = await query(
    `SELECT id AS offer_id, order_id, status, distance_km, expires_at
     FROM dispatch_offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId]
  );

  return { offers: rows };
}

async function acceptOffer({ riderId, offerId, user }) {
  assertRiderAccess(riderId, user);

  // Consistent lock order (orders -> riders -> dispatch_offers) prevents deadlocks under concurrency.
  const outcome = await withTransaction(async (client) => {
    const peekRes = await client.query(
      `SELECT id, order_id, rider_id FROM dispatch_offers WHERE id = $1`,
      [offerId]
    );
    const peek = peekRes.rows[0];
    if (!peek || peek.rider_id !== riderId) {
      return { error: new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found for this rider') };
    }

    // 1. Lock order
    const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [peek.order_id]);
    const order = orderRes.rows[0];

    // 2. Lock rider
    const riderRes = await client.query(`SELECT * FROM riders WHERE id = $1 FOR UPDATE`, [riderId]);
    const rider = riderRes.rows[0];

    // 3. Lock offer
    const offerRes = await client.query(`SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE`, [offerId]);
    const offer = offerRes.rows[0];

    if (!offer || !rider || !order) {
      return { error: new AppError(404, 'OFFER_NOT_FOUND', 'Offer, order, or rider not found') };
    }

    if (offer.status !== 'PENDING') {
      return { error: new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${offer.status}`) };
    }

    // Commit expiry status even when rejecting acceptance after timeout
    if (new Date(offer.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      if (order.status === 'READY' && !order.rider_id) {
        await enqueueJob(
          'dispatch_order',
          { order_id: order.id },
          { dedupeKey: `dispatch_after_late_accept:${offerId}` },
          client
        );
      }
      return { error: new AppError(409, 'OFFER_EXPIRED', 'Offer expired before acceptance') };
    }

    if (order.status !== 'READY' || order.rider_id) {
      await client.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      return { error: new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order is no longer available for assignment') };
    }

    // Authoritative capacity check using live count under rider lock
    const loadRes = await client.query(
      `SELECT COUNT(*)::int AS active_count
       FROM orders
       WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [riderId]
    );
    const activeCount = loadRes.rows[0].active_count;
    if (activeCount >= rider.capacity) {
      await client.query(
        `UPDATE dispatch_offers SET status = 'DECLINED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      await enqueueJob(
        'dispatch_order',
        { order_id: order.id },
        { dedupeKey: `dispatch_after_cap:${offerId}` },
        client
      );
      return { error: new AppError(409, 'RIDER_AT_CAPACITY', `Rider is already at max capacity (${rider.capacity})`) };
    }

    // Assign order atomically
    await client.query(
      `UPDATE orders SET rider_id = $1, assigned_at = NOW(), updated_at = NOW() WHERE id = $2`,
      [riderId, order.id]
    );
    await client.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'CANCELLED', responded_at = NOW()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [order.id, offerId]
    );
    await client.query(
      `UPDATE riders SET active_orders = $1 WHERE id = $2`,
      [activeCount + 1, riderId]
    );
    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, 'READY', 'READY', $2, 'rider', $3)`,
      [order.id, riderId, `rider_assigned:${riderId}`]
    );

    return {
      assigned: true,
      order_id: order.id,
      offer_id: offer.id,
      rider_id: riderId,
      active_orders: activeCount + 1,
      capacity: rider.capacity,
    };
  });

  if (outcome.error) {
    throw outcome.error;
  }

  onOrderAssigned(outcome.order_id);
  return outcome;
}

async function declineOffer({ riderId, offerId, user }) {
  assertRiderAccess(riderId, user);

  return withTransaction(async (client) => {
    const res = await client.query(
      `UPDATE dispatch_offers
       SET status = 'DECLINED', responded_at = NOW()
       WHERE id = $1 AND rider_id = $2 AND status = 'PENDING'
       RETURNING id, order_id, status`,
      [offerId, riderId]
    );
    const offer = res.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', 'Pending offer not found for this rider');
    }

    const ordRes = await client.query(`SELECT status, rider_id FROM orders WHERE id = $1`, [offer.order_id]);
    if (ordRes.rows[0] && ordRes.rows[0].status === 'READY' && !ordRes.rows[0].rider_id) {
      await enqueueJob(
        'dispatch_order',
        { order_id: offer.order_id },
        { dedupeKey: `dispatch_after_decline:${offerId}` },
        client
      );
    }

    return { declined: true, offer_id: offer.id, order_id: offer.order_id };
  });
}

module.exports = {
  updateRiderLocation,
  getRiderOffers,
  acceptOffer,
  declineOffer,
  setRiderLocationListener,
  setOrderAssignedListener,
};
