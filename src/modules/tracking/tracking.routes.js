const express = require('express');
const { requireAuth } = require('../../middleware/auth');
const { query } = require('../../config/db');
const { AppError } = require('../../middleware/error');
const { assertOrderAccess } = require('../orders/orders.service');
const {
  subscribe,
  unsubscribe,
  buildTrackingSnapshot,
  sendSse,
} = require('./tracking.hub');

const router = express.Router();

router.get('/:id/track', requireAuth, async (req, res, next) => {
  try {
    const orderId = req.params.id;
    const ordRes = await query(
      `SELECT id, customer_id, restaurant_id, rider_id FROM orders WHERE id = $1`,
      [orderId]
    );
    const order = ordRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    assertOrderAccess(order, req.user);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }

    subscribe(orderId, res);

    // Send immediate initial snapshot
    const snapshot = await buildTrackingSnapshot(orderId);
    if (snapshot) {
      sendSse(res, snapshot);
    }

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch (_err) {
        clearInterval(heartbeat);
      }
    }, 15000);

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe(orderId, res);
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
