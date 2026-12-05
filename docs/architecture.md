# Architecture notes

## Why a modular monolith

The system is a single deployable Express API with domain modules and a separate worker process. This keeps the project operable for a small team while preserving clear boundaries. Extracting a module into a service later should be driven by independent scaling, team ownership or deployment needs—not by the architecture diagram alone.

## Booking consistency model

- PostgreSQL is the authority for event seat ownership and booking state.
- Hold creation runs in a transaction, locks all requested `event_seats` rows in stable ID order, releases expired selected holds, checks every requested row, creates a booking, then updates all seats.
- If any selected seat is unavailable, the transaction rolls back and no partial hold remains.
- A user-scoped advisory transaction lock serializes retries using the same idempotency key.
- `bookings.expires_at` is durable. The worker uses `FOR UPDATE SKIP LOCKED` and releases only seats whose `booking_id` still matches the expiring booking.
- The payment webhook also locks the booking. If expiry wins, a late success moves the payment to refund handling; it cannot reclaim a seat now owned by another booking.

## Seat state transitions

```mermaid
stateDiagram-v2
  [*] --> AVAILABLE
  AVAILABLE --> HELD: Hold transaction commits
  HELD --> BOOKED: Verified payment success before expiry
  HELD --> AVAILABLE: Hold expires / payment fails
  BOOKED --> [*]
```

A cancellation/refund transition from BOOKED is deliberately not implemented in this first version because the product needs an explicit cancellation policy and refund rules.

## Realtime delivery

- API instances use the Socket.IO Redis adapter so room broadcasts can reach sockets attached to other API instances.
- The standalone expiration worker publishes seat changes to a dedicated Redis channel.
- Every API instance subscribes to that worker channel and emits to its _local_ sockets. The local flag avoids re-broadcasting each worker event through the Redis adapter once per API instance.
- Realtime messages are hints for the UI, not a correctness boundary. Clients re-fetch inventory after reconnecting, and the hold API revalidates everything transactionally.

## Payment lifecycle

1. The customer owns a `PENDING_PAYMENT` booking and requests a payment intent.
2. The server computes the amount from its booking record; client-supplied prices are never accepted.
3. The provider processes the payment independently.
4. The server verifies the provider webhook signature and stores the provider event ID under a unique constraint.
5. A transaction locks payment and booking rows, verifies the hold still belongs to that booking and has not expired, then confirms the booking and issues ticket codes.
6. A late success enters `REFUND_PENDING`; an idempotent refund is attempted. Failed refunds remain visible for operator reconciliation.

## Deliberate scope limits

The first version uses PostgreSQL ILIKE filtering rather than Elasticsearch, a periodic database sweeper rather than a durable job queue, a mock payment provider by default, one default ticket price per event, and simple bearer JWT authentication. These decisions reduce setup cost while leaving clear extension points.
