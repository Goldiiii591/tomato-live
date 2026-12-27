# Tomato Live

Real-time food delivery dispatch, live SSE tracking, signed payment webhooks, and DB-grounded AI support.

**Stack:** Node.js, Express, PostgreSQL only (single Render service — no Redis, no BullMQ, no frontend).

## Architecture

- `src/config/` — env config, PostgreSQL pool & transaction helper, auto-migration schema on startup.
- `src/middleware/` — JWT auth (supports `Authorization: Bearer` and `?token=` for SSE), role checks, Zod validation, consistent error shape `{ error: { code, message, details? } }`.
- `src/modules/auth/` — register, login, `/me` (roles: `customer`, `restaurant`, `rider`, `admin`).
- `src/modules/eval/` — `POST /api/eval/actors` gated by `ENABLE_EVAL_ACTORS=true`.
- `src/modules/orders/` — idempotent order creation (`Idempotency-Key` + request hash), state machine (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` + cancellation rules), transactional dispatch job enqueueing.
- `src/modules/payments/` — raw-body HMAC-SHA256 webhook verification, replay tolerance (`WEBHOOK_TOLERANCE_SEC`), event ID deduplication via `payment_events`.
- `src/modules/riders/` — high-frequency GPS ingestion into separate HOT-friendly `rider_locations` table with partial spatial index `(lat, lng) WHERE is_online = TRUE`, active offer listing, atomic offer acceptance/decline.
- `src/modules/dispatch/` — PostgreSQL `jobs` queue claimed with `FOR UPDATE SKIP LOCKED`, nearest-rider bounding-box query, 30s offer timeout jobs, 60s offline rider sweep, stuck-job reclamation.
- `src/modules/tracking/` — SSE endpoint `GET /api/orders/:id/track` pushing real-time status, rider coordinates, and Haversine ETA updates with 15s keep-alive heartbeats.
- `src/modules/support/` — `POST /api/support/ask` grounded strictly in DB tool functions (`getOrderDetails`, `getOrderStatusHistory`, `getRiderLocationAndEta`, `getDispatchOfferStats`, `classifyDelayReason`). Optional OpenAI phrasing if `OPENAI_API_KEY` is set.
- `src/openapi.json` — OpenAPI 3.0 spec served at `/openapi.json` and interactive Swagger UI at `/docs`.

## API Contract

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health` | Health check |
| GET | `/docs` | Swagger UI (OpenAPI 3.0) |
| GET | `/openapi.json` | Raw OpenAPI JSON |
| POST | `/api/auth/register` | Register account |
| POST | `/api/auth/login` | Obtain JWT |
| GET | `/api/auth/me` | Current user |
| POST | `/api/eval/actors` | Seed test actors (env flag) |
| POST | `/api/orders` | Create order (`Idempotency-Key` header required) |
| GET | `/api/orders/:id` | Order details, history, rider location, ETA |
| POST | `/api/orders/:id/status` | State-machine transition |
| GET | `/api/orders/:id/track` | SSE live tracking stream |
| POST | `/api/payments/webhook` | Signed payment webhook (`X-Signature`) |
| POST | `/api/riders/:id/location` | Update rider GPS (marks online) |
| GET | `/api/riders/:id/offers` | Active pending offers (`{ offers: [{ offer_id, order_id, ... }] }`) |
| POST | `/api/riders/:id/offers/:offerId/accept` | Atomic accept with row locks |
| POST | `/api/riders/:id/offers/:offerId/decline` | Decline offer and re-dispatch |
| POST | `/api/support/ask` | Grounded AI support + ops delay classification |

## Walkthrough Notes

- **How double assignment is prevented:** Every dispatch job is claimed via `FOR UPDATE SKIP LOCKED`. Inside the accept transaction, rows are locked in a fixed order (`orders -> riders -> dispatch_offers`) to prevent deadlocks. Defense-in-depth unique partial indexes (`idx_offers_one_pending_per_order` and `idx_offers_one_accepted_per_order`) plus the single `orders.rider_id` column guarantee an order can never have two riders. Capacity is re-checked from live `orders` count under the locked rider row.
- **Late accept after 30s timeout:** `acceptOffer` checks `expires_at <= NOW()` under row lock, commits `status = 'EXPIRED'` and enqueues a fresh `dispatch_order` job for the next rider, then returns `409 OFFER_EXPIRED`.
- **How location writes scale:** High-frequency 5s pings write to a compact `rider_locations` table (separated from `riders`, `fillfactor = 80` for HOT updates) with a partial composite index on `(lat, lng) WHERE is_online = TRUE` and `(updated_at) WHERE is_online = TRUE`. Dispatch queries use a lat/lng bounding box to hit the index before computing exact Haversine distance.

## Environment Variables

See [`.env.example`](.env.example). Never commit `.env` or real secrets.

Key vars for Render:
- `DATABASE_URL` — Render PostgreSQL internal connection string
- `DATABASE_SSL=true`
- `JWT_SECRET` — strong random secret
- `ENABLE_EVAL_ACTORS=true`
- `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
- `START_WORKER=true`

## Render Deploy (One Service)

1. Render Dashboard → **New → Blueprint** → select `Goldiiii591/tomato-live` (uses `render.yaml`).
2. Fill `PAYMENT_WEBHOOK_SECRET` with `whsec_aiopen_r2_test` when prompted.
3. Deploy — schema and indexes are created automatically on startup. Verify `GET /health` and `GET /docs`.

## Running Locally & Tests

```bash
cp .env.example .env
npm install
npm start
```

Run integration + concurrency race tests (requires PostgreSQL reachable at `DATABASE_URL`):

```bash
npm test
npm run test:race
```

Optional load simulator (200 orders, 100 moving riders):

```bash
BASE_URL=http://localhost:3000 PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
```

## Demo Page Images

Saved under `public/images/` for the mobile demo page at `GET /` (no external image requests needed at runtime):
- `public/images/bg-spread.jpg` — warm Indian food spread background
- `public/images/masala-dosa.jpg` — Masala Dosa thumbnail
- `public/images/paneer-tikka.jpg` — Paneer Tikka thumbnail

**Source:** Original AI-generated food photography assets created for this project with Google DeepMind image generation (free to use, no third-party attribution required). External photo downloads from Unsplash/Wikimedia returned HTML/empty responses in the build environment, so local generated JPEGs are bundled instead.