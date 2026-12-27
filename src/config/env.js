require('dotenv').config();

function toInt(val, fallback) {
  const n = Number.parseInt(val, 10);
  return Number.isFinite(n) ? n : fallback;
}

function toFloat(val, fallback) {
  const n = Number.parseFloat(val);
  return Number.isFinite(n) ? n : fallback;
}

const env = {
  PORT: toInt(process.env.PORT, 3000),
  NODE_ENV: process.env.NODE_ENV || 'development',
  DATABASE_URL: process.env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  DATABASE_SSL: process.env.DATABASE_SSL === 'true',
  JWT_SECRET: process.env.JWT_SECRET || 'dev-only-change-me-in-production',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '7d',
  ENABLE_EVAL_ACTORS: process.env.ENABLE_EVAL_ACTORS === 'true',
  PAYMENT_WEBHOOK_SECRET: process.env.PAYMENT_WEBHOOK_SECRET || '',
  WEBHOOK_TOLERANCE_SEC: toInt(process.env.WEBHOOK_TOLERANCE_SEC, 300),
  DISPATCH_RADIUS_KM: toFloat(process.env.DISPATCH_RADIUS_KM, 10),
  OFFER_TIMEOUT_SEC: toInt(process.env.OFFER_TIMEOUT_SEC, 30),
  RIDER_OFFLINE_SEC: toInt(process.env.RIDER_OFFLINE_SEC, 60),
  AVG_SPEED_KMH: toFloat(process.env.AVG_SPEED_KMH, 25),
  WORKER_POLL_MS: toInt(process.env.WORKER_POLL_MS, 250),
  START_WORKER: process.env.START_WORKER !== 'false',
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || '',
  OPENAI_MODEL: process.env.OPENAI_MODEL || 'gpt-4o-mini',
};

module.exports = env;
