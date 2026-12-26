-- Add missing indexes for hot worker/payment/search paths and remove redundant indexes.

CREATE INDEX IF NOT EXISTS idx_event_seats_booking
  ON event_seats (booking_id)
  WHERE booking_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_events_category_lower
  ON events (LOWER(category));

CREATE INDEX IF NOT EXISTS idx_venues_city_lower
  ON venues (LOWER(city));

CREATE INDEX IF NOT EXISTS idx_events_venue_id
  ON events (venue_id);

DROP INDEX IF EXISTS idx_email_outbox_claimable;
CREATE INDEX IF NOT EXISTS idx_email_outbox_claimable
  ON email_outbox (next_attempt_at, created_at)
  WHERE status IN ('PENDING', 'FAILED') AND attempts < max_attempts;

-- Redundant with existing UNIQUE constraints where the indexed column is leading or sole.
DROP INDEX IF EXISTS idx_venue_seats_venue;
DROP INDEX IF EXISTS idx_booking_items_booking;
DROP INDEX IF EXISTS idx_issued_tickets_code;
