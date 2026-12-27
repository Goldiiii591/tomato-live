const env = require('../../config/env');
const { query } = require('../../config/db');
const { AppError } = require('../../middleware/error');
const { assertOrderAccess } = require('../orders/orders.service');
const { computeEta } = require('../tracking/eta');

function minutesSince(ts) {
  if (!ts) return 0;
  return Math.max(0, (Date.now() - new Date(ts).getTime()) / 60000);
}

function secondsSince(ts) {
  if (!ts) return null;
  return Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
}

async function getOrderDetails(orderId, user) {
  const { rows } = await query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  const order = rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  assertOrderAccess(order, user);
  return {
    id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: Number(order.total),
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    pickup_lat: order.pickup_lat,
    pickup_lng: order.pickup_lng,
    delivery_lat: order.delivery_lat,
    delivery_lng: order.delivery_lng,
    placed_at: order.placed_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    assigned_at: order.assigned_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    cancel_reason: order.cancel_reason,
  };
}

async function getOrderStatusHistory(orderId) {
  const { rows } = await query(
    `SELECT from_status, to_status, actor_role, reason, created_at
     FROM order_status_history
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [orderId]
  );
  return rows;
}

async function getRiderLocationAndEta(order) {
  let riderLocation = null;
  if (order.rider_id) {
    const locRes = await query(
      `SELECT lat, lng, is_online, updated_at FROM rider_locations WHERE rider_id = $1`,
      [order.rider_id]
    );
    const loc = locRes.rows[0];
    if (loc) {
      const ageSec = secondsSince(loc.updated_at);
      riderLocation = {
        lat: loc.lat,
        lng: loc.lng,
        is_online: loc.is_online && ageSec <= env.RIDER_OFFLINE_SEC,
        last_seen_seconds_ago: ageSec,
        updated_at: loc.updated_at,
      };
    }
  }
  const eta = computeEta(order, riderLocation);
  return { rider_location: riderLocation, ...eta };
}

async function getDispatchOfferStats(orderId) {
  const { rows } = await query(
    `SELECT status, COUNT(*)::int AS count
     FROM dispatch_offers
     WHERE order_id = $1
     GROUP BY status`,
    [orderId]
  );
  const stats = { PENDING: 0, ACCEPTED: 0, DECLINED: 0, EXPIRED: 0, CANCELLED: 0 };
  for (const r of rows) {
    stats[r.status] = r.count;
  }
  return stats;
}

function classifyDelayReason({ order, riderLocation, offerStats }) {
  if (order.status === 'DELIVERED') {
    return { code: 'DELIVERED', delayed: false, summary: 'Order has been delivered.' };
  }
  if (order.status === 'CANCELLED') {
    return {
      code: 'CANCELLED',
      delayed: false,
      summary: order.cancel_reason ? `Order was cancelled (${order.cancel_reason}).` : 'Order was cancelled.',
    };
  }
  if (order.status === 'PLACED' && order.payment_status !== 'SUCCEEDED') {
    const mins = Math.round(minutesSince(order.placed_at));
    if (mins >= 2) {
      return {
        code: 'PAYMENT_PENDING',
        delayed: true,
        summary: `Waiting for payment confirmation for ${mins} minutes.`,
      };
    }
    return { code: 'ON_TRACK', delayed: false, summary: 'Waiting for payment confirmation.' };
  }
  if (order.status === 'ACCEPTED') {
    const mins = Math.round(minutesSince(order.accepted_at));
    if (mins >= 15) {
      return {
        code: 'RESTAURANT_PREP_DELAY',
        delayed: true,
        summary: `Restaurant has been preparing this order for ${mins} minutes (threshold: 15 min).`,
      };
    }
    return { code: 'ON_TRACK', delayed: false, summary: `Restaurant is preparing your order (${mins} min elapsed).` };
  }
  if (order.status === 'READY' && !order.rider_id) {
    const mins = Math.round(minutesSince(order.ready_at));
    if (offerStats.EXPIRED >= 1 || offerStats.DECLINED >= 1) {
      return {
        code: 'OFFER_TIMEOUTS',
        delayed: true,
        summary: `No rider accepted yet (${offerStats.EXPIRED} expired, ${offerStats.DECLINED} declined offers). Searching for next rider.`,
      };
    }
    if (mins >= 2) {
      return {
        code: 'NO_RIDER_AVAILABLE',
        delayed: true,
        summary: `Order has been ready for ${mins} minutes while searching for an available rider.`,
      };
    }
    return { code: 'ON_TRACK', delayed: false, summary: 'Order is ready and being matched to the nearest rider.' };
  }
  if (order.rider_id && riderLocation && !riderLocation.is_online) {
    return {
      code: 'RIDER_OFFLINE',
      delayed: true,
      summary: `Assigned rider has not sent a location ping for ${riderLocation.last_seen_seconds_ago} seconds.`,
    };
  }
  if (order.status === 'READY' && order.rider_id) {
    const mins = Math.round(minutesSince(order.assigned_at));
    if (mins >= 10) {
      return {
        code: 'RIDER_PICKUP_DELAY',
        delayed: true,
        summary: `Assigned rider has not picked up the order after ${mins} minutes.`,
      };
    }
    return { code: 'ON_TRACK', delayed: false, summary: 'Rider is assigned and heading to the restaurant for pickup.' };
  }
  if (order.status === 'PICKED_UP') {
    const mins = Math.round(minutesSince(order.picked_up_at));
    if (mins >= 20) {
      return {
        code: 'RIDER_EN_ROUTE_DELAY',
        delayed: true,
        summary: `Rider has been en route for ${mins} minutes (threshold: 20 min).`,
      };
    }
    return { code: 'ON_TRACK', delayed: false, summary: 'Rider has picked up your order and is on the way.' };
  }

  return { code: 'ON_TRACK', delayed: false, summary: 'Order is progressing normally.' };
}

module.exports = {
  getOrderDetails,
  getOrderStatusHistory,
  getRiderLocationAndEta,
  getDispatchOfferStats,
  classifyDelayReason,
};
