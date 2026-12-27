const { query } = require('../../config/db');

/**
 * Enqueues a job in PostgreSQL `jobs` table.
 * Accepts an optional transaction client so callers can enqueue atomically with state changes.
 */
async function enqueueJob(type, payload, { runAt = null, dedupeKey = null, maxAttempts = 5 } = {}, client = null) {
  const exec = client ? client.query.bind(client) : query;
  const sql = `
    INSERT INTO jobs (type, payload, run_at, dedupe_key, max_attempts)
    VALUES ($1, $2::jsonb, COALESCE($3::timestamptz, NOW()), $4, $5)
    ON CONFLICT (dedupe_key) WHERE status IN ('PENDING', 'RUNNING') AND dedupe_key IS NOT NULL
    DO NOTHING
    RETURNING *
  `;
  const { rows } = await exec(sql, [type, JSON.stringify(payload), runAt, dedupeKey, maxAttempts]);
  return rows[0] || null;
}

module.exports = { enqueueJob };
