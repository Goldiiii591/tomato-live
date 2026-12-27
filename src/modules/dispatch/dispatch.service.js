const env = require('../../config/env');
const { query, withTransaction } = require('../../config/db');
const { haversineKm, boundingBox } = require('./geo');
const { enqueueJob } = require('./jobs');

async function dispatchOrder(orderId, { radiusKm = env.DISPATCH_RADIUS_KM, timeoutSec = env.OFFER_TIMEOUT_SEC, offlineSec = env.RIDER_OFFLINE_SEC } = {}) {
  return withTransaction(async (client) => {
    const orderRes = await client.query(
      `SELECT id, status, rider_id, pickup_lat, pickup_lng FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );
    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.rider_id) {
      return { offered: false, reason: 'order_not_dispatchable' };
    }

    // Expire any stale pending offer on this order first
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= NOW()`,
      [orderId]
    );

    // Ensure no active pending offer already exists
    const pendingRes = await client.query(
      `SELECT id FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
      [orderId]
    );
    if (pendingRes.rows[0]) {
      return { offered: false, reason: 'offer_already_pending', offer_id: pendingRes.rows[0].id };
    }

    const box = boundingBox(order.pickup_lat, order.pickup_lng, radiusKm);

    // Uses composite partial B-tree index idx_rider_locations_online_coords (lat, lng) WHERE is_online = TRUE
    // FOR UPDATE OF r SKIP LOCKED ensures concurrent dispatchers never double-pick the same rider row
    const candidatesRes = await client.query(
      `SELECT r.id, r.capacity, rl.lat, rl.lng
       FROM rider_locations rl
       JOIN riders r ON r.id = rl.rider_id
       WHERE rl.is_online = TRUE
         AND rl.updated_at >= NOW() - make_interval(secs => $1)
         AND rl.lat BETWEEN $2 AND $3
         AND rl.lng BETWEEN $4 AND $5
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers o
           WHERE o.order_id = $6 AND o.rider_id = r.id
             AND o.status IN ('PENDING', 'EXPIRED', 'DECLINED')
         )
         AND (
           SELECT COUNT(*)::int FROM orders ord
           WHERE ord.rider_id = r.id AND ord.status IN ('READY', 'PICKED_UP')
         ) < r.capacity
       ORDER BY (
         (rl.lat - $7) * (rl.lat - $7) + (rl.lng - $8) * (rl.lng - $8)
       ) ASC
       LIMIT 20`,
      [offlineSec, box.minLat, box.maxLat, box.minLng, box.maxLng, orderId, order.pickup_lat, order.pickup_lng]
    );

    // Sort candidates by exact Haversine distance within radiusKm
    const sorted = candidatesRes.rows
      .map((c) => ({
        ...c,
        distance_km: haversineKm(order.pickup_lat, order.pickup_lng, c.lat, c.lng),
      }))
      .filter((c) => c.distance_km <= radiusKm)
      .sort((a, b) => a.distance_km - b.distance_km);

    let chosen = null;
    for (const candidate of sorted) {
      // Lock rider row without blocking other workers; re-verify live capacity inside lock
      const lockRes = await client.query(
        `SELECT id, capacity FROM riders WHERE id = $1 FOR UPDATE SKIP LOCKED`,
        [candidate.id]
      );
      if (!lockRes.rows[0]) continue;

      const loadRes = await client.query(
        `SELECT COUNT(*)::int AS active_count
         FROM orders
         WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
        [candidate.id]
      );
      if (loadRes.rows[0].active_count < lockRes.rows[0].capacity) {
        chosen = candidate;
        break;
      }
    }

    if (!chosen) {
      // Retry shortly so newly free or newly online riders pick it up
      const retryAt = new Date(Date.now() + 2000).toISOString();
      await enqueueJob(
        'dispatch_order',
        { order_id: orderId },
        { runAt: retryAt, dedupeKey: `dispatch_retry:${orderId}:${Math.floor(Date.now() / 2000)}` },
        client
      );
      return { offered: false, reason: 'no_rider_available' };
    }

    const offerRes = await client.query(
      `INSERT INTO dispatch_offers (order_id, rider_id, status, distance_km, expires_at)
       VALUES ($1, $2, 'PENDING', $3, NOW() + make_interval(secs => $4))
       ON CONFLICT (order_id) WHERE status = 'PENDING'
       DO NOTHING
       RETURNING id, order_id, rider_id, status, distance_km, expires_at`,
      [orderId, chosen.id, Number(chosen.distance_km.toFixed(3)), timeoutSec]
    );

    const offer = offerRes.rows[0];
    if (!offer) {
      return { offered: false, reason: 'offer_race_lost' };
    }

    await enqueueJob(
      'offer_timeout',
      { offer_id: offer.id, order_id: orderId },
      { runAt: offer.expires_at, dedupeKey: `offer_timeout:${offer.id}` },
      client
    );

    return { offered: true, offer };
  });
}

async function handleOfferTimeout(offerId) {
  return withTransaction(async (client) => {
    const res = await client.query(
      `SELECT id, order_id, rider_id, status, expires_at
       FROM dispatch_offers
       WHERE id = $1 FOR UPDATE`,
      [offerId]
    );
    const offer = res.rows[0];
    if (!offer || offer.status !== 'PENDING') {
      return { expired: false };
    }
    if (new Date(offer.expires_at).getTime() > Date.now()) {
      // Not due yet; re-enqueue for exact expiry
      await enqueueJob(
        'offer_timeout',
        { offer_id: offer.id, order_id: offer.order_id },
        { runAt: offer.expires_at, dedupeKey: `offer_timeout:${offer.id}:resched` },
        client
      );
      return { expired: false, rescheduled: true };
    }

    await client.query(
      `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );

    const orderRes = await client.query(`SELECT status, rider_id FROM orders WHERE id = $1`, [offer.order_id]);
    const order = orderRes.rows[0];
    if (order && order.status === 'READY' && !order.rider_id) {
      await enqueueJob(
        'dispatch_order',
        { order_id: offer.order_id },
        { dedupeKey: `dispatch_after_timeout:${offerId}` },
        client
      );
    }

    return { expired: true, order_id: offer.order_id };
  });
}

async function sweepOfflineRiders(offlineSec = env.RIDER_OFFLINE_SEC) {
  return withTransaction(async (client) => {
    const offRes = await client.query(
      `UPDATE rider_locations
       SET is_online = FALSE
       WHERE is_online = TRUE
         AND updated_at < NOW() - make_interval(secs => $1)
       RETURNING rider_id`,
      [offlineSec]
    );

    const offlineRiderIds = offRes.rows.map((r) => r.rider_id);
    if (offlineRiderIds.length > 0) {
      const expRes = await client.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE status = 'PENDING' AND rider_id = ANY($1::uuid[])
         RETURNING id, order_id`,
        [offlineRiderIds]
      );
      for (const row of expRes.rows) {
        await enqueueJob(
          'dispatch_order',
          { order_id: row.order_id },
          { dedupeKey: `dispatch_after_offline:${row.id}` },
          client
        );
      }
    }

    // Also sweep any expired pending offers whose timeout job may have slipped
    const staleRes = await client.query(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE status = 'PENDING' AND expires_at <= NOW()
       RETURNING id, order_id`
    );
    for (const row of staleRes.rows) {
      await enqueueJob(
        'dispatch_order',
        { order_id: row.order_id },
        { dedupeKey: `dispatch_after_stale:${row.id}` },
        client
      );
    }

    return { marked_offline: offlineRiderIds.length, expired_offers: staleRes.rows.length };
  });
}

async function reclaimStuckJobs(stuckAfterSec = 60) {
  const res = await query(
    `UPDATE jobs
     SET status = 'PENDING', updated_at = NOW()
     WHERE status = 'RUNNING'
       AND updated_at < NOW() - make_interval(secs => $1)
     RETURNING id`,
    [stuckAfterSec]
  );
  return res.rowCount;
}

module.exports = {
  dispatchOrder,
  handleOfferTimeout,
  sweepOfflineRiders,
  reclaimStuckJobs,
};
