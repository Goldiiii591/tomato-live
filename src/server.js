const env = require('./config/env');
const { migrate } = require('./config/migrate');
const { pool } = require('./config/db');
const app = require('./app');
const { startWorker } = require('./modules/dispatch/dispatch.worker');

async function start() {
  await migrate();
  console.log('[db] Schema ready');

  const worker = env.START_WORKER ? startWorker() : null;
  if (worker) {
    console.log(`[worker] Dispatch worker started (poll=${env.WORKER_POLL_MS}ms)`);
  }

  const server = app.listen(env.PORT, () => {
    console.log(`[server] Listening on port ${env.PORT} (eval=${env.ENABLE_EVAL_ACTORS})`);
  });

  const shutdown = async () => {
    console.log('[server] Shutting down...');
    if (worker) worker.stop();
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
