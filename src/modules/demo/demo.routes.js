const crypto = require('crypto');
const express = require('express');
const { z } = require('zod');
const env = require('../../config/env');
const { query } = require('../../config/db');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { validate } = require('../../middleware/validate');
const { AppError } = require('../../middleware/error');
const paymentsService = require('../payments/payments.service');

const router = express.Router();

const demoPaySchema = z.object({
  order_id: z.string().uuid(),
});

// Demo-only payment route so the browser never sees PAYMENT_WEBHOOK_SECRET.
// Strictly limited to PLACED orders created by eval/demo customers with a demo-ui- idempotency key.
router.post('/pay', requireAuth, requireRole('customer'), validate(demoPaySchema), async (req, res, next) => {
  try {
    if (!env.ENABLE_EVAL_ACTORS) {
      throw new AppError(404, 'DEMO_DISABLED', 'Demo endpoints are disabled');
    }

    const email = (req.user.email || '').toLowerCase();
    if (!email.startsWith('eval-customer-') || !email.endsWith('@tomato.local')) {
      throw new AppError(403, 'DEMO_ONLY', 'Demo payment is only allowed for demo customer accounts');
    }

    const { rows } = await query(
      `SELECT id, customer_id, idempotency_key, status, payment_status, total
       FROM orders
       WHERE id = $1`,
      [req.body.order_id]
    );
    const order = rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
    }
    if (order.customer_id !== req.user.id) {
      throw new AppError(403, 'FORBIDDEN', 'Order does not belong to this demo customer');
    }
    if (!order.idempotency_key || !order.idempotency_key.startsWith('demo-ui-')) {
      throw new AppError(403, 'DEMO_ONLY', 'Demo payment is limited to orders created from the demo UI');
    }
    if (order.status !== 'PLACED' || order.payment_status !== 'PENDING') {
      throw new AppError(
        409,
        'ORDER_NOT_PAYABLE',
        `Order cannot be paid in status ${order.status} (payment: ${order.payment_status})`
      );
    }

    const event = {
      id: `evt_demo_${order.id}`,
      type: 'payment.succeeded',
      data: {
        order_id: order.id,
        amount: Number(order.total),
      },
    };
    const rawBody = JSON.stringify(event);
    const ts = Math.floor(Date.now() / 1000);
    const sig = crypto
      .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
      .update(`${ts}.${rawBody}`)
      .digest('hex');

    // Run through the exact same webhook signature check and idempotent processor
    paymentsService.verifyWebhookSignature(rawBody, `t=${ts},v1=${sig}`);
    const result = await paymentsService.processPaymentWebhook(event);
    res.json({ ...result, demo: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
