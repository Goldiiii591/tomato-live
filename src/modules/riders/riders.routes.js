const express = require('express');
const { z } = require('zod');
const { requireAuth, requireRole } = require('../../middleware/auth');
const { validate } = require('../../middleware/validate');
const ridersService = require('./riders.service');

const router = express.Router();

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_mps: z.number().min(0).max(100).optional(),
});

router.post(
  '/:id/location',
  requireAuth,
  requireRole('rider', 'admin'),
  validate(locationSchema),
  async (req, res, next) => {
    try {
      const location = await ridersService.updateRiderLocation({
        riderId: req.params.id,
        ...req.body,
        user: req.user,
      });
      res.json(location);
    } catch (err) {
      next(err);
    }
  }
);

router.get('/:id/offers', requireAuth, requireRole('rider', 'admin'), async (req, res, next) => {
  try {
    const result = await ridersService.getRiderOffers({
      riderId: req.params.id,
      user: req.user,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post(
  '/:id/offers/:offerId/accept',
  requireAuth,
  requireRole('rider', 'admin'),
  async (req, res, next) => {
    try {
      const result = await ridersService.acceptOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
        user: req.user,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

router.post(
  '/:id/offers/:offerId/decline',
  requireAuth,
  requireRole('rider', 'admin'),
  async (req, res, next) => {
    try {
      const result = await ridersService.declineOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
        user: req.user,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
