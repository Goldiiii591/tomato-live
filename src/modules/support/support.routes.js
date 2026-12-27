const express = require('express');
const { z } = require('zod');
const { requireAuth } = require('../../middleware/auth');
const { validate } = require('../../middleware/validate');
const { askSupport } = require('./support.service');

const router = express.Router();

const askSchema = z.object({
  order_id: z.string().uuid().optional(),
  orderId: z.string().uuid().optional(),
  question: z.string().min(1).max(1000),
});

router.post('/ask', requireAuth, validate(askSchema), async (req, res, next) => {
  try {
    const result = await askSupport({ body: req.body, user: req.user });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
