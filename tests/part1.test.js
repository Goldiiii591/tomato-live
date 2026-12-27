const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

process.env.ENABLE_EVAL_ACTORS = 'true';
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.START_WORKER = 'false';

const { migrate } = require('../src/config/migrate');
const { pool } = require('../src/config/db');
const app = require('../src/app');

let server;
let baseUrl;

before(async () => {
  await migrate();
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  await pool.end();
});

async function api(path, opts = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const body = await res.json();
  return { status: res.status, body };
}

describe('Part 1: Setup, DB, Auth, Roles, Errors, Eval Actors', () => {
  it('GET /health returns ok', async () => {
    const res = await api('/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
  });

  it('registers, logs in, and fetches /me', async () => {
    const email = `user-${crypto.randomUUID()}@test.local`;
    const reg = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password: 'password123', name: 'Test User', role: 'customer' }),
    });
    assert.equal(reg.status, 201);
    assert.ok(reg.body.token);
    assert.equal(reg.body.user.role, 'customer');

    const dup = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password: 'password123', name: 'Test User', role: 'customer' }),
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'EMAIL_EXISTS');

    const login = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password: 'password123' }),
    });
    assert.equal(login.status, 200);
    assert.ok(login.body.token);

    const me = await api('/api/auth/me', {
      headers: { Authorization: `Bearer ${login.body.token}` },
    });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.email, email);
  });

  it('returns consistent error format for validation, auth, and 404', async () => {
    const bad = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'not-an-email', password: '123' }),
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(bad.body.error.details));

    const unauth = await api('/api/auth/me');
    assert.equal(unauth.status, 401);
    assert.equal(unauth.body.error.code, 'UNAUTHORIZED');

    const missing = await api('/api/does-not-exist');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'NOT_FOUND');
  });

  it('POST /api/eval/actors returns exact contract shape', async () => {
    const res = await api('/api/eval/actors', {
      method: 'POST',
      body: JSON.stringify({
        riders: 3,
        restaurants: 1,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      }),
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.riders.length, 3);
    assert.equal(res.body.restaurants.length, 1);
    assert.equal(res.body.customers.length, 2);

    for (const r of res.body.riders) {
      assert.ok(r.id);
      assert.ok(r.token);
      assert.equal(r.capacity, 2);
    }
    for (const rest of res.body.restaurants) {
      assert.ok(rest.id);
      assert.ok(rest.token);
    }
    for (const c of res.body.customers) {
      assert.ok(c.id);
      assert.ok(c.token);
    }
  });
});
