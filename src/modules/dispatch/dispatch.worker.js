const env = require('../../config/env');
const { query, withTransaction } = require('../../config/db');
const {
  dispatchOrder,
  handleOfferTimeout,
  sweepOfflineRiders,
  reclaimStuckJobs,
} = require('./dispatch.service');

async function claimJobs(limit = 10) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `WITH next_jobs AS (
         SELECT id FROM jobs
         WHERE status = 'PENDING' AND run_at <= NOW()
         ORDER BY run_at ASC, id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE jobs j
       SET status = 'RUNNING', attempts = attempts + 1, updated_at = NOW()
       FROM next_jobs
       WHERE j.id = next_jobs.id
       RETURNING j.*`,
      [limit]
    );
    return rows;
  });
}

async function processJob(job) {
  try {
    if (job.type === 'dispatch_order') {
      await dispatchOrder(job.payload.order_id);
    } else if (job.type === 'offer_timeout') {
      await handleOfferTimeout(job.payload.offer_id);
    } else {
      throw new Error(`Unknown job type: ${job.type}`);
    }

    await query(
      `UPDATE jobs SET status = 'DONE', updated_at = NOW() WHERE id = $1`,
      [job.id]
    );
  } catch (err) {
    const fatal = job.attempts >= job.max_attempts;
    const retryDelaySec = Math.min(30, 2 ** job.attempts);
    await query(
      `UPDATE jobs
       SET status = $1,
           last_error = $2,
           run_at = CASE WHEN $1 = 'PENDING' THEN NOW() + make_interval(secs => $3) ELSE run_at END,
           updated_at = NOW()
       WHERE id = $4`,
      [fatal ? 'FAILED' : 'PENDING', err.message, retryDelaySec, job.id]
    );
  }
}

async function runOnce(limit = 10) {
  const jobs = await claimJobs(limit);
  for (const job of jobs) {
    await processJob(job);
  }
  return jobs.length;
}

function startWorker({ pollMs = env.WORKER_POLL_MS, batchSize = 10 } = {}) {
  let stopped = false;
  let timer = null;
  let sweepCounter = 0;

  reclaimStuckJobs().catch((err) => console.error('[worker] reclaim error:', err.message));

  async function tick() {
    if (stopped) return;
    try {
      const processed = await runOnce(batchSize);
      sweepCounter += 1;
      if (sweepCounter >= Math.max(1, Math.round(5000 / pollMs))) {
        sweepCounter = 0;
        await sweepOfflineRiders();
      }
      // If batch was full, immediately drain next batch without waiting full poll interval
      if (processed >= batchSize && !stopped) {
        timer = setTimeout(tick, 10);
        return;
      }
    } catch (err) {
      console.error('[worker] tick error:', err.message);
    }
    if (!stopped) {
      timer = setTimeout(tick, pollMs);
    }
  }

  timer = setTimeout(tick, 50);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}

module.exports = { claimJobs, processJob, runOnce, startWorker };
