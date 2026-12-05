CREATE TYPE email_status AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SUPPRESSED');
CREATE TYPE email_category AS ENUM ('AUTH_OTP', 'BOOKING_CONFIRMATION', 'NOTIFICATION');

CREATE TABLE email_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key VARCHAR(200) NOT NULL,
  version INT NOT NULL DEFAULT 1,
  category email_category NOT NULL,
  to_addresses TEXT[] NOT NULL,
  cc_addresses TEXT[] NOT NULL DEFAULT '{}',
  bcc_addresses TEXT[] NOT NULL DEFAULT '{}',
  from_address VARCHAR(255) NOT NULL,
  reply_to VARCHAR(255),
  subject VARCHAR(500) NOT NULL,
  html_body TEXT NOT NULL,
  text_body TEXT,
  correlation_id VARCHAR(120),
  status email_status NOT NULL DEFAULT 'PENDING',
  attempts INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 5,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  lock_token UUID,
  lock_expires_at TIMESTAMPTZ,
  provider VARCHAR(40),
  provider_message_id VARCHAR(200),
  last_error TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (idempotency_key, version)
);

CREATE INDEX idx_email_outbox_claimable
  ON email_outbox (next_attempt_at, created_at)
  WHERE status IN ('PENDING', 'FAILED');

CREATE INDEX idx_email_outbox_expired_locks
  ON email_outbox (lock_expires_at)
  WHERE status = 'SENDING';

CREATE TABLE email_suppressions (
  email VARCHAR(255) PRIMARY KEY,
  reason VARCHAR(80) NOT NULL,
  source_provider VARCHAR(40),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
