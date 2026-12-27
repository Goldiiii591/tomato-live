const env = require('./config/env');
const { migrate } = require('./config/migrate');
const { pool } = require('./config/db');
const app = require('./app');

async function start() {
  await migrate();
  console.log('[db] Schema ready');

  const server = app.listen(env.PORT, () => {
    console.log(`[server] Listening on port ${env.PORT} (eval=${env.ENABLE_EVAL_ACTORS})`);
  });

  const shutdown = async () => {
    console.log('[server] Shutting down...');
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err) => {
  console.error('[server] Failed to start:', err);
  process.exit(1);
});
