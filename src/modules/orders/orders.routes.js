const express = require('express');
const { z } = require('zod');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { validate } = require('../../middleware/validate');
const { AppError } = require('../../middleware/error');
const ordersService = require('./orders.service');

const router = express.Router();

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const itemSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  price: z.number().min(0).optional(),
  qty: z.number().int().min(1).max(100).optional(),
  quantity: z.number().int().min(1).max(100).optional(),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(itemSchema).optional(),
  total: z.number().min(0).optional(),
  amount: z.number().min(0).optional(),
  pickup_lat: z.number().min(-90).max(90).optional(),
  pickup_lng: z.number().min(-180).max(180).optional(),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  delivery_location: latLngSchema.optional(),
  delivery: latLngSchema.optional(),
  dropoff: latLngSchema.optional(),
});

const statusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

router.post('/', requireAuth, requireRole('customer', 'admin'), validate(createOrderSchema), async (req, res, next) => {
  try {
    const idempotencyKey = (req.get('Idempotency-Key') || '').trim();
    if (!idempotencyKey) {
      throw new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');
    }
    const { order, replayed } = await ordersService.createOrder({
      customerId: req.user.id,
      idempotencyKey,
      body: req.body,
    });
    res.status(replayed ? 200 : 201).json(order);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', requireAuth, async (req, res, next) => {
  try {
    const order = await ordersService.getOrderById(req.params.id, req.user);
    res.json(order);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/status', requireAuth, validate(statusSchema), async (req, res, next) => {
  try {
    const order = await ordersService.transitionOrderStatus({
      orderId: req.params.id,
      toStatus: req.body.status,
      reason: req.body.reason,
      actor: req.user,
    });
    res.json(order);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
