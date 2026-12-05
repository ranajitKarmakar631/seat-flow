# SeatFlow Backend

Backend-only event ticket booking platform built with Node.js, TypeScript, Express 5, PostgreSQL, Redis and Socket.IO. It is designed as a **modular monolith** so a small team can build and operate it without the overhead of distributed microservices.

The project focuses on backend engineering problems that are useful to demonstrate in interviews:

- Race-safe multi-seat reservations using PostgreSQL row locks and conditional state transitions.
- Idempotent hold creation with an `Idempotency-Key` header.
- Temporary seat holds with an expiration timestamp and a separate cleanup worker.
- Payment intent creation, signed Stripe webhook verification, webhook deduplication and late-payment refund handling.
- Socket.IO event rooms for live seat updates, with a Redis adapter for multiple API instances.
- Admin venue/event setup, customer authentication, booking history and digital ticket codes.
- Database migrations, seed data, health checks, API documentation and automated tests.

> This is an educational portfolio project, not a certified ticketing or payment product. Before production use, complete the hardening checklist in `docs/production-checklist.md`, review payment/refund reconciliation, add operational monitoring and perform security testing.

## Architecture

```text
                     Customer / Admin Client
                              |
                              v
                       Express REST API
                              |
             +----------------+----------------+
             |                |                |
           Auth             Events          Bookings
             |                |                |
             +----------------+----------------+
                              |
                         PostgreSQL
                    (source of truth for seats)
                              |
             +----------------+----------------+
             |                                 |
          Payments                         Redis
       (mock or Stripe)              (Socket.IO adapter,
             |                        event cache, pub/sub)
             v                                 |
         Webhooks                               |
             |                                 |
             +---------------+-----------------+
                             |
                      Socket.IO updates
                             |
                    Connected event clients

             Reservation expiration worker
                 (PostgreSQL sweep + Redis
                  cross-process notifications)
```

**Important consistency decision:** Redis is not the authority for seat ownership. PostgreSQL is the final source of truth. Reservation writes lock the selected `event_seats` rows and execute in a transaction. The worker releases expired holds based on the durable `bookings.expires_at` timestamp. A successful payment arriving after the hold has expired is not allowed to reclaim a seat; the system attempts a refund instead.

## Requirements

- Node.js 22 or newer (the Docker image uses `node:22-alpine`). Use a current patched LTS release.
- Docker Desktop / Docker Engine and Docker Compose, or local PostgreSQL 14+ and Redis 6.2+.
- npm.

## Quick start (Docker for PostgreSQL and Redis, Node API on your machine)

1. Copy `.env.example` to `.env`.
2. Review `JWT_SECRET`, the seed admin password and the payment provider settings.
3. Start infrastructure:

   ```bash
   docker compose up -d postgres redis
   ```

4. Install dependencies and run migrations:

   ```bash
   npm install
   npm run migrate
   npm run seed
   ```

5. Start the API in terminal 1:

   ```bash
   npm run dev
   ```

6. Start the reservation worker in terminal 2:

   ```bash
   npm run dev:worker
   ```

API base URL: `http://localhost:4000/api`

Swagger UI: `http://localhost:4000/api/docs`

Readiness: `http://localhost:4000/health/ready`

Liveness: `http://localhost:4000/health/live`

## Full Docker Compose

The compose file builds the API image, starts PostgreSQL and Redis, runs migrations as a one-shot service, then starts the API and worker.

```bash
cp .env.example .env
# Edit .env before starting; at minimum replace JWT_SECRET and SEED_ADMIN_PASSWORD.
docker compose up --build
# In another terminal, seed an admin, demo venue and event:
docker compose --profile tools run --rm seed
```

The API is available at `http://localhost:4000`.

## Seeded demo account

After `npm run seed`:

- Email: value of `SEED_ADMIN_EMAIL` (default `admin@seatflow.local`)
- Password: value of `SEED_ADMIN_PASSWORD` (default `ChangeMe123!`)
- Demo event: `SeatFlow Demo Concert`
- Demo venue: `SeatFlow Demo Arena` with 100 seats

The seed script creates the demo data only once. For an existing admin, it does not overwrite the stored password hash. To change the password, use a proper admin password-management flow or update the account through a controlled script. Never use the sample credentials in a shared deployment.

Register a normal customer through `POST /api/auth/register`.

## API workflow

### 1. Authenticate

```http
POST /api/auth/login
Content-Type: application/json

{
  "email": "admin@seatflow.local",
  "password": "ChangeMe123!"
}
```

Use the returned `accessToken` as `Authorization: Bearer <token>`.

### 2. Create a venue (admin)

```http
POST /api/venues
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "name": "City Arena",
  "address": "1 Stadium Road",
  "city": "Bengaluru",
  "country": "India",
  "seats": [
    { "section": "A", "rowLabel": "1", "seatNumber": "1", "seatType": "PREMIUM" },
    { "section": "A", "rowLabel": "1", "seatNumber": "2", "seatType": "PREMIUM" },
    { "section": "B", "rowLabel": "1", "seatNumber": "1", "seatType": "STANDARD" }
  ]
}
```

### 3. Create an event (admin)

`defaultPriceMinor` is an integer in the currency's minor unit. For INR, `150000` means ₹1,500.00.

```http
POST /api/events
Authorization: Bearer <admin-token>
Content-Type: application/json

{
  "name": "Indie Night",
  "description": "Live music event",
  "category": "MUSIC",
  "performerName": "The Example Band",
  "venueId": "<venue-id>",
  "startsAt": "2027-02-10T18:30:00.000Z",
  "endsAt": "2027-02-10T21:30:00.000Z",
  "currency": "INR",
  "defaultPriceMinor": 150000
}
```

The event is published when created and the system copies venue seats into `event_seats` for that event.

### 4. Browse events and seats

```http
GET /api/events?q=indie&city=Bengaluru&page=1&limit=20
GET /api/events/<event-id>
GET /api/events/<event-id>/seats
```

### 5. Hold seats

```http
POST /api/bookings/holds
Authorization: Bearer <customer-token>
Idempotency-Key: 7edb9ee7-unique-client-operation
Content-Type: application/json

{
  "eventId": "<event-id>",
  "seatIds": ["<event-seat-id-1>", "<event-seat-id-2>"]
}
```

The response contains the booking ID and `expires_at`. The default hold period is five minutes; configure `HOLD_DURATION_SECONDS` to change it (60–1800 seconds).

A seat conflict returns HTTP `409`. For a retry of the same logical request, send the same `Idempotency-Key`. Use a new key for a new selection attempt.

### 6. Create payment intent

```http
POST /api/bookings/<booking-id>/payment-intent
Authorization: Bearer <customer-token>
```

With `PAYMENT_PROVIDER=mock`, this returns a deterministic mock payment intent. With `PAYMENT_PROVIDER=stripe`, set `STRIPE_SECRET_KEY` and use Stripe's client SDK in your future frontend.

### 7. Complete a mock payment (development only)

```http
POST /api/payments/mock/complete
Authorization: Bearer <customer-token>
Content-Type: application/json

{
  "paymentIntentId": "mock_pi_<booking-id>",
  "outcome": "succeeded"
}
```

`outcome` can be `succeeded` or `failed`. This route is disabled in `NODE_ENV=production` and is not a replacement for a real payment provider.

### 8. Check booking and issued ticket

```http
GET /api/bookings/<booking-id>
GET /api/bookings/mine
```

When payment succeeds before the reservation expires, the booking becomes `CONFIRMED` and a ticket code is issued for every booking item.

## Socket.IO events

Connect to the API origin using Socket.IO. Public event seat updates do not require authentication. Supply `auth: { token }` to join a private user room for booking notifications.

Client -> server:

- `event:join` `{ eventId }` — joins `event:<eventId>` after checking that the event is published.
- `event:leave` `{ eventId }` — leaves the event room.

Server -> client:

- `seats:updated` `{ eventId, seats: [{ seatId, status }], occurredAt }`
- `booking:confirmed` `{ bookingId }` (authenticated user room)

Seat updates are informational. The hold API must always re-check availability transactionally; never trust a client-side seat map as proof that a seat is available. On socket reconnect, fetch the seat inventory again because updates may have been missed while disconnected.

## Payment configuration

### Mock provider (default)

No external credentials required. It is intended for local development and automated demos. The `mock/complete` endpoint simulates the provider webhook path.

### Stripe

Set:

```env
PAYMENT_PROVIDER=stripe
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
```

Configure Stripe to send `payment_intent.succeeded` and `payment_intent.payment_failed` to:

`POST /api/payments/webhook/stripe`

The endpoint verifies the signature against the exact raw body and rejects timestamps outside a five-minute tolerance. The webhook event ID is stored with a unique constraint to make duplicate deliveries idempotent.

## Development commands

```bash
npm run dev             # API with reload
npm run dev:worker      # expiration worker with reload
npm run migrate         # apply SQL migrations
npm run seed            # seed admin, demo venue and demo event
npm run typecheck       # TypeScript checks
npm test                # unit tests + skipped integration test if no TEST_DATABASE_URL
npm run test:integration
npm run build           # compile to dist/
```

For the concurrency integration test, point `TEST_DATABASE_URL` at a separate disposable database that has the migration applied:

```bash
TEST_DATABASE_URL=postgres://... npm run test:integration
```

Do not point integration tests at a database containing real user or booking data. The test creates and deletes fixture rows.

## Project structure

```text
src/
  config/       environment validation and logger
  db/           PostgreSQL pool and transaction helper
  middleware/   JWT auth and role authorization
  modules/
    auth/       register and login
    venues/     venue and physical seat setup
    events/     event catalog and event seat inventory
    bookings/   reservation transactions and booking reads
    payments/   mock/Stripe provider, webhooks and refunds
  realtime/     Socket.IO rooms and Redis adapter
  redis/        Redis connection
  workers/      expired reservation cleanup
  app.ts        Express application and routes
  server.ts     API entry point
  worker.ts     worker entry point
migrations/     SQL schema migrations
scripts/        migrate and seed commands
tests/          unit and database integration tests
docs/           architecture, sequence flows and hardening notes
```

## Important engineering choices

1. **PostgreSQL protects booking correctness.** Rows are locked in stable ID order, expired holds are reset inside the transaction, and all requested seats are held or none are.
2. **Idempotency is explicit.** A user-scoped advisory transaction lock serializes retries using the same idempotency key. The database also has a unique `(user_id, idempotency_key)` constraint.
3. **Redis is not the booking database.** Redis can be restarted without making a held seat available prematurely because the hold expiry is durable in PostgreSQL.
4. **Payment is asynchronous.** The booking remains `PENDING_PAYMENT` until the provider webhook is validated and processed.
5. **Late payment does not steal a seat.** If a payment succeeds after expiry or after a newer hold, the booking enters `REFUND_PENDING` and a refund is attempted.
6. **Search starts simple.** PostgreSQL filters are sufficient for the initial project. Add Elasticsearch only after profiling demonstrates a need.
7. **Modular monolith first.** The code is separated by domain module, but runs as one API process and one worker process. Extract services only when there is a concrete scaling or ownership reason.

## Next improvements

See `docs/production-checklist.md` for the hardening work that should be completed before treating this as a production service.
