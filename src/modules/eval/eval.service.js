const crypto = require('crypto');
const { withTransaction } = require('../../config/db');
const { signToken } = require('../../middleware/auth');

function jitter(base, scale = 0.004) {
  return base + (Math.random() - 0.5) * scale;
}

async function createEvalActors({
  riders = 0,
  restaurants = 0,
  customers = 0,
  near = { lat: 12.9716, lng: 77.5946 },
  rider_capacity = 2,
}) {
  const batchId = crypto.randomBytes(6).toString('hex');
  // Dummy hash for eval accounts (they authenticate with returned JWT tokens)
  const dummyHash = '$2a$10$evalaccountsdontloginviaemailpasswordhashplaceholder';

  return withTransaction(async (client) => {
    const createdRiders = [];
    const createdRestaurants = [];
    const createdCustomers = [];

    for (let i = 0; i < riders; i++) {
      const id = crypto.randomUUID();
      const email = `eval-rider-${batchId}-${i}@tomato.local`;
      const name = `Eval Rider ${i + 1}`;
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, 'rider')`,
        [id, email, dummyHash, name]
      );
      await client.query(
        `INSERT INTO riders (id, user_id, name, capacity) VALUES ($1, $1, $2, $3)`,
        [id, name, rider_capacity]
      );
      await client.query(
        `INSERT INTO rider_locations (rider_id, lat, lng, is_online, updated_at)
         VALUES ($1, $2, $3, TRUE, NOW())`,
        [id, jitter(near.lat), jitter(near.lng)]
      );
      createdRiders.push({
        id,
        token: signToken({ id, role: 'rider', email }),
        capacity: rider_capacity,
      });
    }

    for (let i = 0; i < restaurants; i++) {
      const id = crypto.randomUUID();
      const email = `eval-restaurant-${batchId}-${i}@tomato.local`;
      const name = `Eval Restaurant ${i + 1}`;
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, 'restaurant')`,
        [id, email, dummyHash, name]
      );
      await client.query(
        `INSERT INTO restaurants (id, owner_user_id, name, lat, lng) VALUES ($1, $1, $2, $3, $4)`,
        [id, name, near.lat, near.lng]
      );
      createdRestaurants.push({
        id,
        token: signToken({ id, role: 'restaurant', email }),
      });
    }

    for (let i = 0; i < customers; i++) {
      const id = crypto.randomUUID();
      const email = `eval-customer-${batchId}-${i}@tomato.local`;
      const name = `Eval Customer ${i + 1}`;
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, $3, $4, 'customer')`,
        [id, email, dummyHash, name]
      );
      createdCustomers.push({
        id,
        token: signToken({ id, role: 'customer', email }),
      });
    }

    return {
      riders: createdRiders,
      restaurants: createdRestaurants,
      customers: createdCustomers,
    };
  });
}

module.exports = { createEvalActors };
