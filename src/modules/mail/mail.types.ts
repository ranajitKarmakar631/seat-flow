export type EmailCategory = "AUTH_OTP" | "BOOKING_CONFIRMATION" | "NOTIFICATION";

export interface ISendMailRequest {
  idempotencyKey: string;
  version?: number;
  category: EmailCategory;
  to: string | string[];
  cc?: string[];
  bcc?: string[];
  from?: string;
  replyTo?: string;
  subject: string;
  html: string;
  text?: string;
  correlationId?: string;
}

export type MailErrorCode =
  | "PERMANENT_REJECT"
  | "TRANSIENT_ERROR"
  | "CIRCUIT_OPEN"
  | "SUPPRESSED"
  | "TIMEOUT";

export type SendMailResult =
  | {
      ok: true;
      messageId: string;
      statusCode: number;
      provider: string;
    }
  | {
      ok: false;
      code: MailErrorCode;
      retryable: boolean;
      retryAfterMs?: number;
      message: string;
    };

export interface EnqueueMailResult {
  queued: boolean;
  outboxId: string | null;
  deduplicated: boolean;
}

export interface SanitizedMailPayload {
  idempotencyKey: string;
  version: number;
  category: EmailCategory;
  to: string[];
  cc: string[];
  bcc: string[];
  from: string;
  replyTo?: string;
  subject: string;
  html: string;
  text?: string;
  correlationId?: string;
}

export interface IMailTransport {
  readonly name: string;
  send(
    payload: SanitizedMailPayload,
    signal: AbortSignal,
  ): Promise<SendMailResult>;
}

export interface OutboxEmailRow {
  id: string;
  idempotency_key: string;
  version: number;
  category: EmailCategory;
  to_addresses: string[];
  cc_addresses: string[];
  bcc_addresses: string[];
  from_address: string;
  reply_to: string | null;
  subject: string;
  html_body: string;
  text_body: string | null;
  correlation_id: string | null;
  attempts: number;
  max_attempts: number;
  lock_token: string;
}
