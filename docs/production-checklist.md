# Production hardening checklist

This repository is an educational portfolio implementation. These items are intentionally documented as future hardening work, not presented as completed features.

## Security

- [ ] Add refresh-token rotation or a managed session strategy; the sample currently uses bearer JWTs only.
- [ ] Add account verification, password reset and admin account recovery.
- [ ] Add admin audit logs for venue, event, inventory, refund and check-in operations.
- [ ] Add stricter per-route rate limits for authentication, hold creation and payment intent creation.
- [ ] Validate proxy and CORS settings for the actual deployment topology.
- [ ] Run dependency, container and static security scans.
- [ ] Restrict database and Redis network access; enable TLS and credentials outside local development.

## Payments and bookings

- [ ] Add an operator workflow and retry worker for `REFUND_PENDING` payments.
- [ ] Add scheduled reconciliation against the payment provider for unresolved intents and refunds.
- [ ] Decide cancellation/refund policy and implement it transactionally.
- [ ] Add payment-attempt history if multiple payment attempts per booking are required.
- [ ] Verify currency exponent/minor-unit handling for every enabled currency.
- [ ] Add a booking state transition audit table.
- [ ] Add a transactional outbox so database state changes and outbound realtime/email events cannot silently diverge.
- [ ] Add ticket QR signing and an authenticated ticket check-in endpoint with replay protection.

## Reliability and scale

- [ ] Add PostgreSQL backups, point-in-time recovery and restore drills.
- [ ] Add connection pooling (for example PgBouncer) and tune pool sizes for the deployment.
- [ ] Add metrics, traces, dashboards and alerting for API latency, database saturation, worker lag, hold conflicts, payment failures and pending refunds.
- [ ] Add a durable job queue if notification, ticket generation or reconciliation work grows beyond the current expiry sweeper.
- [ ] Add a controlled load test to identify throughput and latency limits; do not claim capacity without measured results.
- [ ] Add Redis failure drills. Booking correctness must continue to be enforced by PostgreSQL.
- [ ] Consider a virtual waiting room only after traffic patterns require admission control.
- [ ] Consider Elasticsearch only after PostgreSQL search has been measured and shown to be inadequate.
- [ ] Implement event-room authorization and privacy requirements for non-public event inventory.

## Product completeness

- [ ] Add event update/cancel APIs and safe inventory rules after tickets have sold.
- [ ] Add venue-specific seat pricing instead of one default event price.
- [ ] Add customer booking cancellation and refund eligibility rules.
- [ ] Add email notifications and delivery retry handling.
- [ ] Add admin sales and occupancy analytics.
- [ ] Add cursor pagination for large event and booking tables.
