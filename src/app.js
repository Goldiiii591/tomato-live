const path = require('path');
const express = require('express');
const cors = require('cors');
const swaggerUi = require('swagger-ui-express');
const openapiSpec = require('./openapi.json');
const { query } = require('./config/db');
const { notFoundHandler, errorHandler } = require('./middleware/error');
const authRoutes = require('./modules/auth/auth.routes');
const evalRoutes = require('./modules/eval/eval.routes');
const demoRoutes = require('./modules/demo/demo.routes');
const ordersRoutes = require('./modules/orders/orders.routes');
const paymentsRoutes = require('./modules/payments/payments.routes');
const ridersRoutes = require('./modules/riders/riders.routes');
const trackingRoutes = require('./modules/tracking/tracking.routes');
const supportRoutes = require('./modules/support/support.routes');
const { publishOrderUpdate } = require('./modules/tracking/tracking.hub');
const { setOrderChangeListener } = require('./modules/orders/orders.service');
const { setPaymentChangeListener } = require('./modules/payments/payments.service');
const {
  setRiderLocationListener,
  setOrderAssignedListener,
} = require('./modules/riders/riders.service');

// Wire live SSE broadcasts without circular imports
setOrderChangeListener(publishOrderUpdate);
setPaymentChangeListener(publishOrderUpdate);
setRiderLocationListener(publishOrderUpdate);
setOrderAssignedListener(publishOrderUpdate);

const app = express();

app.use(cors());
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf.toString('utf8');
    },
  })
);

app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/health', async (_req, res) => {
  try {
    await query('SELECT 1');
    res.json({ status: 'ok', service: 'tomato-live' });
  } catch (err) {
    res.status(503).json({ status: 'error', message: err.message });
  }
});

app.get('/openapi.json', (_req, res) => res.json(openapiSpec));
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapiSpec));

app.use('/api/auth', authRoutes);
app.use('/api/eval', evalRoutes);
app.use('/api/demo', demoRoutes);
app.use('/api/orders', trackingRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/payments', paymentsRoutes);
app.use('/api/riders', ridersRoutes);
app.use('/api/support', supportRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
