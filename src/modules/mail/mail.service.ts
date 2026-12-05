import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { redis } from "../../redis/client.js";
import { REDIS_KEYS } from "../../redis/keys.js";
import { CircuitBreaker } from "./mail.circuit-breaker.js";
import {
  computeBackoffMs,
  findSuppressedEmails,
  insertOutboxEmail,
  markOutboxPermanentFailed,
  markOutboxRetry,
  markOutboxSent,
  markOutboxSuppressed,
} from "./mail.outbox.js";
import {
  MockMailTransport,
  NodemailerMailTransport,
  SendGridMailTransport,
} from "./mail.transport.js";
import type {
  EnqueueMailResult,
  IMailTransport,
  ISendMailRequest,
  OutboxEmailRow,
  SanitizedMailPayload,
  SendMailResult,
} from "./mail.types.js";
import {
  hashRecipientForLog,
  validateAndSanitizeMailRequest,
} from "./mail.validation.js";

const SINGLETON_SYMBOL = Symbol.for("seatflow.mail.singleton");

export interface MailServiceDeps {
  transport?: IMailTransport;
  checkSuppressed?: (emails: string[]) => Promise<Set<string>>;
  requestTimeoutMs?: number;
  defaultFrom?: string;
  maxPayloadBytes?: number;
  circuitFailureThreshold?: number;
  circuitCooldownMs?: number;
}

export class MailService {
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private isShuttingDown = false;
  private readonly inFlight = new Set<Promise<unknown>>();
  private transport: IMailTransport | null = null;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly checkSuppressed: (emails: string[]) => Promise<Set<string>>;
  private readonly requestTimeoutMs: number;
  private readonly defaultFrom: string;
  private readonly maxPayloadBytes: number;

  constructor(private readonly deps: MailServiceDeps = {}) {
    this.requestTimeoutMs =
      deps.requestTimeoutMs ?? env.MAIL_REQUEST_TIMEOUT_MS;
    this.defaultFrom = deps.defaultFrom ?? env.MAIL_FROM;
    this.maxPayloadBytes = deps.maxPayloadBytes ?? env.MAIL_MAX_PAYLOAD_BYTES;
    this.checkSuppressed = deps.checkSuppressed ?? findSuppressedEmails;
    this.circuitBreaker = new CircuitBreaker({
      failureThreshold: deps.circuitFailureThreshold ?? 5,
      cooldownMs: deps.circuitCooldownMs ?? 30_000,
    });
  }

  static getInstance(): MailService {
    const g = globalThis as Record<symbol, MailService | undefined>;
    if (!g[SINGLETON_SYMBOL]) {
      g[SINGLETON_SYMBOL] = new MailService();
    }
    return g[SINGLETON_SYMBOL];
  }

  static resetForTests(deps?: MailServiceDeps): MailService {
    const g = globalThis as Record<symbol, MailService | undefined>;
    const instance = new MailService(deps);
    g[SINGLETON_SYMBOL] = instance;
    return instance;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this.performInit().catch((error) => {
        this.initPromise = null;
        throw error;
      });
    }
    await this.initPromise;
  }

  private async performInit(): Promise<void> {
    if (this.deps.transport) {
      this.transport = this.deps.transport;
    } else if (env.MAIL_PROVIDER === "sendgrid") {
      this.transport = new SendGridMailTransport(env.SENDGRID_API_KEY);
    } else if (env.MAIL_PROVIDER === "nodemailer") {
      this.transport = new NodemailerMailTransport({
        host: env.SMTP_HOST,
        port: env.SMTP_PORT,
        secure: env.SMTP_SECURE,
        user: env.SMTP_USER || undefined,
        pass: env.SMTP_PASS || undefined,
      });
    } else {
      this.transport = new MockMailTransport();
    }
    this.initialized = true;
    logger.info(
      { provider: this.transport.name, defaultFrom: this.defaultFrom },
      "MailService singleton initialized",
    );
  }

  async sendNow(req: ISendMailRequest): Promise<SendMailResult> {
    if (this.isShuttingDown) {
      return {
        ok: false,
        code: "TRANSIENT_ERROR",
        retryable: true,
        message: "MailService is shutting down",
      };
    }

    await this.init();

    let payload: SanitizedMailPayload;
    try {
      payload = validateAndSanitizeMailRequest(
        req,
        this.defaultFrom,
        this.maxPayloadBytes,
      );
    } catch (error) {
      return {
        ok: false,
        code: "PERMANENT_REJECT",
        retryable: false,
        message:
          error instanceof Error ? error.message : "Invalid mail request",
      };
    }

    return this.executeTracked(() => this.dispatchSanitized(payload));
  }

  async enqueue(req: ISendMailRequest): Promise<EnqueueMailResult> {
    if (this.isShuttingDown) {
      throw new Error("MailService is shutting down; cannot enqueue");
    }

    await this.init();
    const payload = validateAndSanitizeMailRequest(
      req,
      this.defaultFrom,
      this.maxPayloadBytes,
    );

    const outboxId = await insertOutboxEmail(payload);
    if (!outboxId) {
      return { queued: false, outboxId: null, deduplicated: true };
    }

    try {
      await redis.lpush(REDIS_KEYS.mailQueue, outboxId);
    } catch (error) {
      logger.warn(
        { err: error, outboxId, idempotencyKey: payload.idempotencyKey },
        "Redis LPUSH failed after outbox insert; worker sweep will deliver",
      );
    }

    return { queued: true, outboxId, deduplicated: false };
  }

  async deliverOutboxRow(row: OutboxEmailRow): Promise<void> {
    await this.init();

    const payload: SanitizedMailPayload = {
      idempotencyKey: row.idempotency_key,
      version: row.version,
      category: row.category,
      to: row.to_addresses,
      cc: row.cc_addresses,
      bcc: row.bcc_addresses,
      from: row.from_address,
      replyTo: row.reply_to ?? undefined,
      subject: row.subject,
      html: row.html_body,
      text: row.text_body ?? undefined,
      correlationId: row.correlation_id ?? undefined,
    };

    const result = await this.executeTracked(() =>
      this.dispatchSanitized(payload),
    );

    if (result.ok) {
      const updated = await markOutboxSent(
        row.id,
        row.version,
        row.lock_token,
        result.provider,
        result.messageId,
      );
      if (!updated) {
        logger.warn(
          { outboxId: row.id, version: row.version },
          "Outbox SENT update fenced out (stale lockToken or version)",
        );
      }
      return;
    }

    if (result.code === "SUPPRESSED") {
      await markOutboxSuppressed(
        row.id,
        row.version,
        row.lock_token,
        result.message,
      );
      return;
    }

    if (!result.retryable || row.attempts >= row.max_attempts) {
      await markOutboxPermanentFailed(
        row.id,
        row.version,
        row.lock_token,
        result.message,
      );
      return;
    }

    const delayMs = computeBackoffMs(row.attempts, result.retryAfterMs);
    await markOutboxRetry(
      row.id,
      row.version,
      row.lock_token,
      delayMs,
      result.message,
    );
  }

  async drain(timeoutMs = 5000): Promise<void> {
    this.isShuttingDown = true;
    if (this.inFlight.size === 0) return;

    logger.info(
      { inFlightCount: this.inFlight.size },
      "Draining in-flight MailService operations",
    );

    await Promise.race([
      Promise.allSettled([...this.inFlight]),
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
  }

  private async executeTracked<T>(fn: () => Promise<T>): Promise<T> {
    const promise = fn();
    this.inFlight.add(promise);
    try {
      return await promise;
    } finally {
      this.inFlight.delete(promise);
    }
  }

  private async dispatchSanitized(
    payload: SanitizedMailPayload,
  ): Promise<SendMailResult> {
    const suppressed = await this.checkSuppressed(payload.to);
    const activeTo = payload.to.filter((addr) => !suppressed.has(addr));
    if (activeTo.length === 0) {
      return {
        ok: false,
        code: "SUPPRESSED",
        retryable: false,
        message: "All primary recipients are on the suppression list",
      };
    }

    const filteredPayload: SanitizedMailPayload = {
      ...payload,
      to: activeTo,
      cc: payload.cc.filter((addr) => !suppressed.has(addr)),
      bcc: payload.bcc.filter((addr) => !suppressed.has(addr)),
    };

    if (!this.circuitBreaker.canExecute()) {
      return {
        ok: false,
        code: "CIRCUIT_OPEN",
        retryable: true,
        retryAfterMs: 30_000,
        message: "Mail circuit breaker is OPEN",
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.requestTimeoutMs,
    ).unref();
    const startedAt = Date.now();

    try {
      const transport = this.transport!;
      const result = await transport.send(filteredPayload, controller.signal);
      const durationMs = Date.now() - startedAt;

      if (result.ok) {
        this.circuitBreaker.recordSuccess();
        logger.info(
          {
            correlationId: filteredPayload.correlationId,
            idempotencyKey: filteredPayload.idempotencyKey,
            messageId: result.messageId,
            statusCode: result.statusCode,
            durationMs,
            recipientHashes: filteredPayload.to.map(hashRecipientForLog),
          },
          "Email delivered to provider",
        );
        return result;
      }

      if (result.retryable) {
        this.circuitBreaker.recordTransientFailure();
      }

      logger.warn(
        {
          correlationId: filteredPayload.correlationId,
          idempotencyKey: filteredPayload.idempotencyKey,
          code: result.code,
          retryable: result.retryable,
          durationMs,
          recipientHashes: filteredPayload.to.map(hashRecipientForLog),
        },
        "Email delivery failed",
      );
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
}
