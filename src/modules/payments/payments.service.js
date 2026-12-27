const crypto = require('crypto');
const env = require('../../config/env');
const { withTransaction } = require('../../config/db');
const { AppError } = require('../../middleware/error');

function parseSignatureHeader(header) {
  if (!header || typeof header !== 'string') return null;
  const parts = {};
  for (const segment of header.split(',')) {
    const idx = segment.indexOf('=');
    if (idx === -1) continue;
    const k = segment.slice(0, idx).trim();
    const v = segment.slice(idx + 1).trim();
    parts[k] = v;
  }
  if (!parts.t || !parts.v1 || !/^\d+$/.test(parts.t) || !/^[0-9a-fA-F]{64}$/.test(parts.v1)) {
    return null;
  }
  return { timestamp: Number(parts.t), signature: parts.v1.toLowerCase() };
}

function verifyWebhookSignature(rawBody, signatureHeader) {
  const secret = env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    throw new AppError(500, 'WEBHOOK_NOT_CONFIGURED', 'Payment webhook secret is not configured');
  }
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature header');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - parsed.timestamp) > env.WEBHOOK_TOLERANCE_SEC) {
    throw new AppError(401, 'SIGNATURE_EXPIRED', 'Webhook timestamp is outside allowed tolerance');
  }

  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${parsed.timestamp}.${rawBody}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'hex');
  const providedBuf = Buffer.from(parsed.signature, 'hex');
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed');
  }
}

let onPaymentChanged = () => {};
function setPaymentChangeListener(fn) {
  onPaymentChanged = typeof fn === 'function' ? fn : () => {};
}

async function processPaymentWebhook(event) {
  const eventId = event.id;
  const eventType = event.type;
  const orderId = event.data?.order_id;
  const amount = event.data?.amount;

  const result = await withTransaction(async (client) => {
    // Idempotency guard via primary key on payment_events
    const dupRes = await client.query(
      `SELECT event_id FROM payment_events WHERE event_id = $1`,
      [eventId]
    );
    if (dupRes.rows[0]) {
      return { received: true, duplicate: true, order_id: orderId || null };
    }

    if (eventType !== 'payment.succeeded') {
      await client.query(
        `INSERT INTO payment_events (event_id, order_id, type, amount, payload)
         VALUES ($1, $2, $3, $4, $5::jsonb)
         ON CONFLICT (event_id) DO NOTHING`,
        [eventId, orderId || null, eventType, amount ?? null, JSON.stringify(event)]
      );
      if (eventType === 'payment.failed' && orderId) {
        await client.query(
          `UPDATE orders SET payment_status = 'FAILED', updated_at = NOW()
           WHERE id = $1 AND status = 'PLACED'`,
          [orderId]
        );
      }
      return { received: true, duplicate: false, order_id: orderId || null, ignored: eventType !== 'payment.failed' };
    }

    const orderRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order referenced in webhook not found');
    }

    if (amount !== undefined && amount !== null) {
      if (Math.abs(Number(amount) - Number(order.total)) > 0.01) {
        throw new AppError(
          422,
          'AMOUNT_MISMATCH',
          `Payment amount ${amount} does not match order total ${order.total}`
        );
      }
    }

    const insRes = await client.query(
      `INSERT INTO payment_events (event_id, order_id, type, amount, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [eventId, orderId, eventType, amount ?? order.total, JSON.stringify(event)]
    );
    if (!insRes.rows[0]) {
      return { received: true, duplicate: true, order_id: orderId };
    }

    let newStatus = order.status;
    if (order.status === 'PLACED') {
      newStatus = 'ACCEPTED';
      await client.query(
        `UPDATE orders
         SET payment_status = 'SUCCEEDED',
             status = 'ACCEPTED',
             accepted_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [orderId]
      );
      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
         VALUES ($1, 'PLACED', 'ACCEPTED', NULL, 'payment_webhook', $2)`,
        [orderId, `payment_event:${eventId}`]
      );
    } else if (order.payment_status !== 'SUCCEEDED') {
      await client.query(
        `UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = NOW() WHERE id = $1`,
        [orderId]
      );
    }

    return { received: true, duplicate: false, order_id: orderId, status: newStatus };
  });

  if (result.order_id && !result.duplicate) {
    onPaymentChanged(result.order_id);
  }
  return result;
}

module.exports = {
  parseSignatureHeader,
  verifyWebhookSignature,
  processPaymentWebhook,
  setPaymentChangeListener,
};
