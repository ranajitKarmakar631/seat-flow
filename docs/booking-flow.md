# Booking and payment sequence

```mermaid
sequenceDiagram
  autonumber
  actor Customer
  participant API as Booking API
  participant DB as PostgreSQL
  participant Provider as Payment Provider
  participant Worker as Expiration Worker
  participant Socket as Socket.IO

  Customer->>API: POST /bookings/holds + Idempotency-Key
  API->>DB: BEGIN + lock requested event_seats rows
  API->>DB: Release expired selected holds
  API->>DB: Verify all requested seats AVAILABLE
  API->>DB: Create PENDING_PAYMENT booking + booking_items
  API->>DB: Update all event_seats to HELD with expires_at
  API->>DB: COMMIT
  API->>Socket: Publish seats:updated(HELD)
  API-->>Customer: bookingId + expiresAt

  Customer->>API: POST /bookings/:id/payment-intent
  API->>Provider: Create payment intent (idempotency key)
  Provider-->>API: payment intent + client secret
  API-->>Customer: payment details
  Customer->>Provider: Complete payment
  Provider->>API: Signed payment webhook
  API->>DB: Insert unique webhook event
  API->>DB: Lock payment + booking + held seat rows
  alt Booking hold still valid
    API->>DB: Mark seats BOOKED, booking CONFIRMED, issue ticket codes
    API->>DB: COMMIT
    API->>Socket: Publish seats:updated(BOOKED)
    API->>Socket: booking:confirmed to customer room
  else Hold expired or seats no longer belong to booking
    API->>DB: Mark booking/payment REFUND_PENDING
    API->>Provider: Create idempotent refund
    Provider-->>API: Refund ID
    API->>DB: Mark booking/payment REFUNDED
  end

  loop Periodic expiry sweep
    Worker->>DB: Lock due PENDING_PAYMENT bookings with SKIP LOCKED
    Worker->>DB: Mark EXPIRED and release only seats held by that booking
    Worker->>Socket: Publish seat availability through Redis bridge
  end
```

The expiration worker and payment webhook both serialize on the booking row. Whichever transition wins determines the next state. A late successful payment is refunded rather than allowed to reclaim an expired seat.
