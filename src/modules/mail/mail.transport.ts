import { randomUUID } from "node:crypto";
import nodemailer, { type Transporter } from "nodemailer";
import { logger } from "../../config/logger.js";
import type {
  IMailTransport,
  SanitizedMailPayload,
  SendMailResult,
} from "./mail.types.js";
import { hashRecipientForLog } from "./mail.validation.js";

export class MockMailTransport implements IMailTransport {
  readonly name = "mock";

  async send(
    payload: SanitizedMailPayload,
    signal: AbortSignal,
  ): Promise<SendMailResult> {
    if (signal.aborted) {
      return {
        ok: false,
        code: "TIMEOUT",
        retryable: true,
        message: "Mock mail send aborted",
      };
    }

    const messageId = `mock_msg_${randomUUID()}`;
    logger.info(
      {
        provider: this.name,
        messageId,
        category: payload.category,
        idempotencyKey: payload.idempotencyKey,
        recipientHashes: payload.to.map(hashRecipientForLog),
        correlationId: payload.correlationId,
      },
      "Mock email accepted",
    );

    return {
      ok: true,
      messageId,
      statusCode: 202,
      provider: this.name,
    };
  }
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

export class SendGridMailTransport implements IMailTransport {
  readonly name = "sendgrid";

  constructor(private readonly apiKey: string) {
    if (!apiKey) {
      throw new Error(
        "SENDGRID_API_KEY is required when MAIL_PROVIDER=sendgrid",
      );
    }
  }

  async send(
    payload: SanitizedMailPayload,
    signal: AbortSignal,
  ): Promise<SendMailResult> {
    const personalization: Record<string, unknown> = {
      to: payload.to.map((email) => ({ email })),
      custom_args: {
        idempotencyKey: payload.idempotencyKey,
        version: String(payload.version),
      },
    };
    if (payload.cc.length > 0) {
      personalization.cc = payload.cc.map((email) => ({ email }));
    }
    if (payload.bcc.length > 0) {
      personalization.bcc = payload.bcc.map((email) => ({ email }));
    }

    const content: Array<{ type: string; value: string }> = [];
    if (payload.text) {
      content.push({ type: "text/plain", value: payload.text });
    }
    content.push({ type: "text/html", value: payload.html });

    const body: Record<string, unknown> = {
      personalizations: [personalization],
      from: { email: payload.from },
      subject: payload.subject,
      content,
    };
    if (payload.replyTo) {
      body.reply_to = { email: payload.replyTo };
    }

    try {
      const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": `${payload.idempotencyKey}:v${payload.version}`,
        },
        body: JSON.stringify(body),
        signal,
      });

      if (response.status >= 200 && response.status < 300) {
        const messageId =
          response.headers.get("x-message-id") ?? `sg_${randomUUID()}`;
        return {
          ok: true,
          messageId,
          statusCode: response.status,
          provider: this.name,
        };
      }

      if (response.status === 429) {
        return {
          ok: false,
          code: "TRANSIENT_ERROR",
          retryable: true,
          retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")),
          message: "SendGrid rate limit exceeded (429)",
        };
      }

      if (response.status >= 400 && response.status < 500) {
        return {
          ok: false,
          code: "PERMANENT_REJECT",
          retryable: false,
          message: `SendGrid rejected request with status ${response.status}`,
        };
      }

      return {
        ok: false,
        code: "TRANSIENT_ERROR",
        retryable: true,
        message: `SendGrid upstream error with status ${response.status}`,
      };
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return {
          ok: false,
          code: "TIMEOUT",
          retryable: true,
          message: "SendGrid request timed out",
        };
      }
      return {
        ok: false,
        code: "TRANSIENT_ERROR",
        retryable: true,
        message:
          error instanceof Error ? error.message : "Network error calling SendGrid",
      };
    }
  }
}

export interface NodemailerConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  transporter?: Transporter;
}

function isPermanentSmtpError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { responseCode?: number; code?: string };
  if (
    typeof err.responseCode === "number" &&
    err.responseCode >= 500 &&
    err.responseCode < 600
  ) {
    return true;
  }
  return err.code === "EENVELOPE";
}

function isTimeoutSmtpError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: string; code?: string };
  return (
    err.name === "AbortError" ||
    err.code === "ETIMEDOUT" ||
    err.code === "ESOCKET"
  );
}

/**
 * Mail transport backed by Nodemailer SMTP.
 */
export class NodemailerMailTransport implements IMailTransport {
  readonly name = "nodemailer";
  private readonly transporter: Transporter;

  constructor(config: NodemailerConfig) {
    if (config.transporter) {
      this.transporter = config.transporter;
      return;
    }

    if (!config.host) {
      throw new Error("SMTP_HOST is required when MAIL_PROVIDER=nodemailer");
    }

    this.transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth:
        config.user && config.pass
          ? { user: config.user, pass: config.pass }
          : undefined,
    });
  }

  async send(
    payload: SanitizedMailPayload,
    signal: AbortSignal,
  ): Promise<SendMailResult> {
    if (signal.aborted) {
      return {
        ok: false,
        code: "TIMEOUT",
        retryable: true,
        message: "Nodemailer request aborted before sending",
      };
    }

    let abortHandler: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      abortHandler = () => {
        const abortError = new Error("Nodemailer request timed out");
        abortError.name = "AbortError";
        reject(abortError);
      };
      signal.addEventListener("abort", abortHandler, { once: true });
    });

    try {
      const info = await Promise.race([
        this.transporter.sendMail({
          from: payload.from,
          to: payload.to,
          cc: payload.cc.length > 0 ? payload.cc : undefined,
          bcc: payload.bcc.length > 0 ? payload.bcc : undefined,
          replyTo: payload.replyTo,
          subject: payload.subject,
          html: payload.html,
          text: payload.text,
          headers: {
            "X-Idempotency-Key": `${payload.idempotencyKey}:v${payload.version}`,
          },
        }),
        abortPromise,
      ]);

      return {
        ok: true,
        messageId: info.messageId || `nm_${randomUUID()}`,
        statusCode: 250,
        provider: this.name,
      };
    } catch (error) {
      if (isTimeoutSmtpError(error)) {
        return {
          ok: false,
          code: "TIMEOUT",
          retryable: true,
          message:
            error instanceof Error ? error.message : "Nodemailer request timed out",
        };
      }

      if (isPermanentSmtpError(error)) {
        return {
          ok: false,
          code: "PERMANENT_REJECT",
          retryable: false,
          message:
            error instanceof Error
              ? error.message
              : "SMTP server permanently rejected message",
        };
      }

      return {
        ok: false,
        code: "TRANSIENT_ERROR",
        retryable: true,
        message:
          error instanceof Error ? error.message : "SMTP error sending email",
      };
    } finally {
      if (abortHandler) {
        signal.removeEventListener("abort", abortHandler);
      }
    }
  }
}
