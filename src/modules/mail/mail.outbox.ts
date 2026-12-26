import { pool } from "../../db/pool.js";
import type { OutboxEmailRow, SanitizedMailPayload } from "./mail.types.js";

const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;

export function computeBackoffMs(
  attempt: number,
  retryAfterMs?: number,
  randomFn: () => number = Math.random,
): number {
  const exp = BASE_BACKOFF_MS * 2 ** Math.max(0, attempt - 1);
  const jitterFactor = 0.5 + randomFn() * 0.5;
  const jittered = Math.min(MAX_BACKOFF_MS, Math.round(exp * jitterFactor));
  if (retryAfterMs !== undefined && retryAfterMs > 0) {
    return Math.min(MAX_BACKOFF_MS, Math.max(jittered, retryAfterMs));
  }
  return jittered;
}

export async function findSuppressedEmails(
  emails: string[],
): Promise<Set<string>> {
  if (emails.length === 0) return new Set();
  const result = await pool.query<{ email: string }>(
    "SELECT email FROM email_suppressions WHERE email = ANY($1::text[])",
    [emails],
  );
  return new Set(result.rows.map((r) => r.email));
}

export async function insertOutboxEmail(
  payload: SanitizedMailPayload,
): Promise<string | null> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO email_outbox (
       idempotency_key,
       version,
       category,
       to_addresses,
       cc_addresses,
       bcc_addresses,
       from_address,
       reply_to,
       subject,
       html_body,
       text_body,
       correlation_id
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (idempotency_key, version) DO NOTHING
     RETURNING id`,
    [
      payload.idempotencyKey,
      payload.version,
      payload.category,
      payload.to,
      payload.cc,
      payload.bcc,
      payload.from,
      payload.replyTo ?? null,
      payload.subject,
      payload.html,
      payload.text ?? null,
      payload.correlationId ?? null,
    ],
  );
  return result.rows[0]?.id ?? null;
}

const CLAIM_RETURNING = `
  id,
  idempotency_key,
  version,
  category,
  to_addresses,
  cc_addresses,
  bcc_addresses,
  from_address,
  reply_to,
  subject,
  html_body,
  text_body,
  correlation_id,
  attempts,
  max_attempts,
  lock_token
`;

export async function claimOutboxById(
  outboxId: string,
  lockTtlMs: number,
): Promise<OutboxEmailRow | null> {
  const lockSeconds = Math.max(1, Math.ceil(lockTtlMs / 1000));
  const result = await pool.query<OutboxEmailRow>(
    `UPDATE email_outbox
     SET status = 'SENDING',
         lock_token = gen_random_uuid(),
         lock_expires_at = NOW() + make_interval(secs => $2),
         attempts = attempts + 1,
         updated_at = NOW()
     WHERE id = $1
       AND (
         (status = 'PENDING' AND next_attempt_at <= NOW())
         OR (status = 'FAILED' AND attempts < max_attempts AND next_attempt_at <= NOW())
         OR (status = 'SENDING' AND lock_expires_at <= NOW())
       )
     RETURNING ${CLAIM_RETURNING}`,
    [outboxId, lockSeconds],
  );
  return result.rows[0] ?? null;
}

export async function claimOutboxByIds(
  outboxIds: string[],
  lockTtlMs: number,
): Promise<OutboxEmailRow[]> {
  if (outboxIds.length === 0) return [];
  const lockSeconds = Math.max(1, Math.ceil(lockTtlMs / 1000));
  const result = await pool.query<OutboxEmailRow>(
    `WITH locked AS (
       SELECT id
       FROM email_outbox
       WHERE id = ANY($1::uuid[])
         AND (
           (status IN ('PENDING', 'FAILED') AND attempts < max_attempts AND next_attempt_at <= NOW())
           OR (status = 'SENDING' AND lock_expires_at <= NOW())
         )
       ORDER BY next_attempt_at ASC, created_at ASC
       FOR UPDATE SKIP LOCKED
     )
     UPDATE email_outbox eo
     SET status = 'SENDING',
         lock_token = gen_random_uuid(),
         lock_expires_at = NOW() + make_interval(secs => $2),
         attempts = eo.attempts + 1,
         updated_at = NOW()
     FROM locked
     WHERE eo.id = locked.id
     RETURNING ${CLAIM_RETURNING.replaceAll("\n  ", "\n  eo.").replace("eo.\n", "")}`,
    [outboxIds, lockSeconds],
  );
  return result.rows;
}

export async function claimOutboxBatch(
  limit: number,
  lockTtlMs: number,
): Promise<OutboxEmailRow[]> {
  const lockSeconds = Math.max(1, Math.ceil(lockTtlMs / 1000));
  const result = await pool.query<OutboxEmailRow>(
    `WITH due AS (
       (
         SELECT id, next_attempt_at AS sort_at, created_at
         FROM email_outbox
         WHERE status IN ('PENDING', 'FAILED')
           AND attempts < max_attempts
           AND next_attempt_at <= NOW()
         ORDER BY next_attempt_at ASC, created_at ASC
         LIMIT $1
       )
       UNION ALL
       (
         SELECT id, lock_expires_at AS sort_at, created_at
         FROM email_outbox
         WHERE status = 'SENDING'
           AND lock_expires_at <= NOW()
         ORDER BY lock_expires_at ASC, created_at ASC
         LIMIT $1
       )
       ORDER BY sort_at ASC, created_at ASC
       LIMIT $1
     ),
     locked AS (
       SELECT eo.id
       FROM due
       JOIN email_outbox eo ON eo.id = due.id
       FOR UPDATE OF eo SKIP LOCKED
     )
     UPDATE email_outbox eo
     SET status = 'SENDING',
         lock_token = gen_random_uuid(),
         lock_expires_at = NOW() + make_interval(secs => $2),
         attempts = eo.attempts + 1,
         updated_at = NOW()
     FROM locked
     WHERE eo.id = locked.id
     RETURNING ${CLAIM_RETURNING.replaceAll("\n  ", "\n  eo.").replace("eo.\n", "")}`,
    [limit, lockSeconds],
  );
  return result.rows;
}

export async function markOutboxSent(
  id: string,
  version: number,
  lockToken: string,
  provider: string,
  messageId: string,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE email_outbox
     SET status = 'SENT',
         provider = $4,
         provider_message_id = $5,
         sent_at = NOW(),
         lock_token = NULL,
         lock_expires_at = NULL,
         last_error = NULL,
         updated_at = NOW()
     WHERE id = $1 AND version = $2 AND lock_token = $3`,
    [id, version, lockToken, provider, messageId],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function markOutboxRetry(
  id: string,
  version: number,
  lockToken: string,
  delayMs: number,
  errorMessage: string,
): Promise<boolean> {
  const delaySeconds = Math.max(1, Math.ceil(delayMs / 1000));
  const result = await pool.query(
    `UPDATE email_outbox
     SET status = 'FAILED',
         next_attempt_at = NOW() + make_interval(secs => $4),
         last_error = $5,
         lock_token = NULL,
         lock_expires_at = NULL,
         updated_at = NOW()
     WHERE id = $1 AND version = $2 AND lock_token = $3`,
    [id, version, lockToken, delaySeconds, errorMessage],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function markOutboxPermanentFailed(
  id: string,
  version: number,
  lockToken: string,
  errorMessage: string,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE email_outbox
     SET status = 'FAILED',
         attempts = max_attempts,
         last_error = $4,
         lock_token = NULL,
         lock_expires_at = NULL,
         updated_at = NOW()
     WHERE id = $1 AND version = $2 AND lock_token = $3`,
    [id, version, lockToken, errorMessage],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function markOutboxSuppressed(
  id: string,
  version: number,
  lockToken: string,
  reason: string,
): Promise<boolean> {
  const result = await pool.query(
    `UPDATE email_outbox
     SET status = 'SUPPRESSED',
         last_error = $4,
         lock_token = NULL,
         lock_expires_at = NULL,
         updated_at = NOW()
     WHERE id = $1 AND version = $2 AND lock_token = $3`,
    [id, version, lockToken, reason],
  );
  return (result.rowCount ?? 0) > 0;
}
