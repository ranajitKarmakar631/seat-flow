# Relational Schema Diagram

Generated from [001_initial_schema.sql](../migrations/001_initial_schema.sql).

## Entity-Relationship Diagram

```mermaid
erDiagram
    users {
        uuid id PK
        varchar name
        varchar email UK
        text password_hash
        user_role role
        timestamptz created_at
        timestamptz updated_at
    }

    venues {
        uuid id PK
        varchar name
        text address
        varchar city
        varchar country
        uuid created_by FK
        timestamptz created_at
    }

    venue_seats {
        uuid id PK
        uuid venue_id FK
        varchar section
        varchar row_label
        varchar seat_number
        varchar seat_type
        timestamptz created_at
    }

    events {
        uuid id PK
        varchar name
        text description
        varchar category
        varchar performer_name
        uuid venue_id FK
        timestamptz starts_at
        timestamptz ends_at
        char currency
        event_status status
        uuid created_by FK
        timestamptz created_at
        timestamptz updated_at
    }

    bookings {
        uuid id PK
        uuid user_id FK
        uuid event_id FK
        booking_status status
        bigint total_amount_minor
        char currency
        varchar idempotency_key
        timestamptz expires_at
        timestamptz confirmed_at
        timestamptz created_at
        timestamptz updated_at
    }

    event_seats {
        uuid id PK
        uuid event_id FK
        uuid venue_seat_id FK
        bigint price_minor
        seat_status status
        uuid held_by FK
        uuid booking_id FK
        timestamptz hold_expires_at
        timestamptz created_at
        timestamptz updated_at
    }

    booking_items {
        uuid id PK
        uuid booking_id FK
        uuid event_seat_id FK
        bigint price_minor
        jsonb seat_snapshot
        timestamptz created_at
    }

    payments {
        uuid id PK
        uuid booking_id FK, UK
        varchar provider
        varchar provider_payment_id UK
        varchar provider_refund_id
        bigint amount_minor
        char currency
        payment_status status
        text client_secret
        timestamptz created_at
        timestamptz updated_at
    }

    issued_tickets {
        uuid id PK
        uuid booking_item_id FK, UK
        varchar ticket_code UK
        timestamptz issued_at
        timestamptz checked_in_at
    }

    webhook_events {
        uuid id PK
        varchar provider
        varchar provider_event_id
        varchar event_type
        timestamptz received_at
    }

    users ||--o{ venues : "creates (created_by)"
    users ||--o{ events : "creates (created_by)"
    users ||--o{ bookings : "places (user_id)"
    users ||--o{ event_seats : "holds (held_by)"

    venues ||--o{ venue_seats : "contains"
    venues ||--o{ events : "hosts"

    events ||--o{ event_seats : "allocates"
    events ||--o{ bookings : "receives"

    venue_seats ||--o{ event_seats : "instantiated as"

    bookings ||--o{ event_seats : "locks (booking_id)"
    bookings ||--o{ booking_items : "contains"
    bookings ||--o| payments : "paid by"

    event_seats ||--o{ booking_items : "referenced by"
    booking_items ||--o| issued_tickets : "issues"
```

## Enums

- `user_role`: `CUSTOMER`, `ADMIN`
- `event_status`: `DRAFT`, `PUBLISHED`, `CANCELLED`
- `seat_status`: `AVAILABLE`, `HELD`, `BOOKED`
- `booking_status`: `PENDING_PAYMENT`, `CONFIRMED`, `PAYMENT_FAILED`, `EXPIRED`, `CANCELLED`, `REFUND_PENDING`, `REFUNDED`
- `payment_status`: `INITIATED`, `SUCCEEDED`, `FAILED`, `REFUND_PENDING`, `REFUNDED`

## Key Constraints

- **Composite Unique Keys**:
  - `venue_seats (venue_id, section, row_label, seat_number)`
  - `event_seats (event_id, venue_seat_id)`
  - `bookings (user_id, idempotency_key)`
  - `booking_items (booking_id, event_seat_id)`
  - `webhook_events (provider, provider_event_id)`
- **State Invariant (`event_seats`)**:
  - `AVAILABLE`: `held_by IS NULL`, `hold_expires_at IS NULL`, `booking_id IS NULL`
  - `HELD`: `held_by IS NOT NULL`, `hold_expires_at IS NOT NULL`, `booking_id IS NOT NULL`
  - `BOOKED`: `held_by IS NULL`, `hold_expires_at IS NULL`, `booking_id IS NOT NULL`
