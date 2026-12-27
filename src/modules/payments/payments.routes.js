const express = require('express');
const { z } = require('zod');
const { validate } = require('../../middleware/validate');
const paymentsService = require('./payments.service');

const router = express.Router();

const webhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().min(0).optional(),
  }),
});

router.post('/webhook', (req, _res, next) => {
  try {
    paymentsService.verifyWebhookSignature(req.rawBody || '', req.get('X-Signature'));
    next();
  } catch (err) {
    next(err);
  }
}, validate(webhookSchema), async (req, res, next) => {
  try {
    const result = await paymentsService.processPaymentWebhook(req.body);
    res.status(200).json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
