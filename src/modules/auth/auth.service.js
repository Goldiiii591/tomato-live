const bcrypt = require('bcryptjs');
const { withTransaction, query } = require('../../config/db');
const { signToken } = require('../../middleware/auth');
const { AppError } = require('../../middleware/error');

async function register({ email, password, name, role, lat, lng, capacity }) {
  const passwordHash = await bcrypt.hash(password, 10);
  const normalizedEmail = email.toLowerCase().trim();

  try {
    const user = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, role, created_at`,
        [normalizedEmail, passwordHash, name, role]
      );
      const created = rows[0];

      if (role === 'restaurant') {
        await client.query(
          `INSERT INTO restaurants (id, owner_user_id, name, lat, lng)
           VALUES ($1, $1, $2, $3, $4)`,
          [created.id, name, lat ?? 12.9716, lng ?? 77.5946]
        );
      } else if (role === 'rider') {
        await client.query(
          `INSERT INTO riders (id, user_id, name, capacity)
           VALUES ($1, $1, $2, $3)`,
          [created.id, name, capacity ?? 2]
        );
        if (lat !== undefined && lng !== undefined) {
          await client.query(
            `INSERT INTO rider_locations (rider_id, lat, lng, is_online, updated_at)
             VALUES ($1, $2, $3, TRUE, NOW())`,
            [created.id, lat, lng]
          );
        }
      }

      return created;
    });

    const token = signToken(user);
    return { user, token };
  } catch (err) {
    if (err.code === '23505') {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

async function login({ email, password }) {
  const normalizedEmail = email.toLowerCase().trim();
  const { rows } = await query(
    `SELECT id, email, name, role, password_hash, created_at
     FROM users WHERE email = $1`,
    [normalizedEmail]
  );
  const row = rows[0];
  if (!row) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }
  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }
  const user = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    created_at: row.created_at,
  };
  const token = signToken(user);
  return { user, token };
}

async function getMe(userId) {
  const { rows } = await query(
    `SELECT id, email, name, role, created_at FROM users WHERE id = $1`,
    [userId]
  );
  if (!rows[0]) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found');
  }
  return rows[0];
}

module.exports = { register, login, getMe };
