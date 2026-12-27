const express = require('express');
const { z } = require('zod');
const env = require('../../config/env');
const { AppError } = require('../../middleware/error');
const { validate } = require('../../middleware/validate');
const { createEvalActors } = require('./eval.service');

const router = express.Router();

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

router.post('/actors', validate(actorsSchema), async (req, res, next) => {
  try {
    if (!env.ENABLE_EVAL_ACTORS) {
      throw new AppError(404, 'EVAL_DISABLED', 'Eval endpoints are disabled');
    }
    const result = await createEvalActors(req.body);
    res.status(201).json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
