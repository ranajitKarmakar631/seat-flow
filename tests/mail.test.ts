import { afterEach, describe, expect, it, vi } from "vitest";
import { CircuitBreaker } from "../src/modules/mail/mail.circuit-breaker.js";
import { computeBackoffMs } from "../src/modules/mail/mail.outbox.js";
import { MailService } from "../src/modules/mail/mail.service.js";
import {
  NodemailerMailTransport,
  parseRetryAfterMs,
} from "../src/modules/mail/mail.transport.js";
import type {
  IMailTransport,
  SendMailResult,
} from "../src/modules/mail/mail.types.js";
import {
  deduplicateRecipients,
  escapeHtml,
  stripHeaderInjection,
  validateAndSanitizeMailRequest,
} from "../src/modules/mail/mail.validation.js";

describe("MailService singleton & validation", () => {
  afterEach(() => {
    MailService.resetForTests();
  });

  it("returns the same global singleton instance across calls", () => {
    const a = MailService.getInstance();
    const b = MailService.getInstance();
    expect(a).toBe(b);
    const sym = Symbol.for("seatflow.mail.singleton");
    expect((globalThis as Record<symbol, unknown>)[sym]).toBe(a);
  });

  it("normalizes and deduplicates recipients across to, cc, and bcc", () => {
    const result = deduplicateRecipients({
      to: [" Alice@Example.COM ", "alice@example.com"],
      cc: ["alice@example.com", "bob@example.com"],
      bcc: ["bob@example.com", "carol@example.com"],
    });
    expect(result).toEqual({
      to: ["alice@example.com"],
      cc: ["bob@example.com"],
      bcc: ["carol@example.com"],
    });
  });

  it("strips CRLF header injection and escapes HTML", () => {
    expect(stripHeaderInjection("Hello\r\nBcc: evil@attacker.com")).toBe(
      "Hello Bcc: evil@attacker.com",
    );
    expect(escapeHtml('<script>alert("xss")</script>')).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
    );
  });

  it("rejects oversized payloads before sending", () => {
    expect(() =>
      validateAndSanitizeMailRequest(
        {
          idempotencyKey: "k1",
          category: "NOTIFICATION",
          to: "user@example.com",
          subject: "Hello",
          html: "x".repeat(2048),
        },
        "noreply@seatflow.local",
        1024,
      ),
    ).toThrow(/exceeds limit/);
  });
});

describe("CircuitBreaker", () => {
  it("opens after threshold failures and recovers via HALF_OPEN", () => {
    const cb = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 1000 });
    expect(cb.canExecute(0)).toBe(true);
    cb.recordTransientFailure(100);
    expect(cb.getState(100)).toBe("CLOSED");
    cb.recordTransientFailure(200);
    expect(cb.getState(200)).toBe("OPEN");
    expect(cb.canExecute(500)).toBe(false);

    // After cooldown, allows exactly one probe
    expect(cb.canExecute(1200)).toBe(true);
    expect(cb.getState(1200)).toBe("HALF_OPEN");
    expect(cb.canExecute(1201)).toBe(false);

    // Success closes circuit
    cb.recordSuccess();
    expect(cb.getState(1202)).toBe("CLOSED");
    expect(cb.canExecute(1202)).toBe(true);
  });
});

describe("MailService.sendNow", () => {
  afterEach(() => {
    vi.useRealTimers();
    MailService.resetForTests();
  });

  it("returns SUPPRESSED when all primary recipients are suppressed", async () => {
    const transport: IMailTransport = {
      name: "fake",
      send: vi.fn(),
    };
    const mail = MailService.resetForTests({
      transport,
      checkSuppressed: async () => new Set(["blocked@example.com"]),
    });

    const result = await mail.sendNow({
      idempotencyKey: "sup-1",
      category: "NOTIFICATION",
      to: "blocked@example.com",
      subject: "Test",
      html: "<p>Hi</p>",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("SUPPRESSED");
      expect(result.retryable).toBe(false);
    }
    expect(transport.send).not.toHaveBeenCalled();
  });

  it("opens circuit breaker on consecutive transient failures", async () => {
    const failResult: SendMailResult = {
      ok: false,
      code: "TRANSIENT_ERROR",
      retryable: true,
      message: "Upstream 503",
    };
    const transport: IMailTransport = {
      name: "fake",
      send: vi.fn().mockResolvedValue(failResult),
    };
    const mail = MailService.resetForTests({
      transport,
      checkSuppressed: async () => new Set(),
      circuitFailureThreshold: 2,
      circuitCooldownMs: 30_000,
    });

    const req = {
      idempotencyKey: "cb-1",
      category: "AUTH_OTP" as const,
      to: "user@example.com",
      subject: "OTP",
      html: "<p>123456</p>",
    };

    const r1 = await mail.sendNow(req);
    const r2 = await mail.sendNow(req);
    const r3 = await mail.sendNow(req);

    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(r3.ok).toBe(false);
    if (!r3.ok) {
      expect(r3.code).toBe("CIRCUIT_OPEN");
    }
    expect(transport.send).toHaveBeenCalledTimes(2);
  });

  it("drains in-flight sends and rejects new sends during shutdown", async () => {
    let resolveSend!: (value: SendMailResult) => void;
    let markStarted!: () => void;
    const sendStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const transport: IMailTransport = {
      name: "slow",
      send: () => {
        markStarted();
        return new Promise<SendMailResult>((resolve) => {
          resolveSend = resolve;
        });
      },
    };
    const mail = MailService.resetForTests({
      transport,
      checkSuppressed: async () => new Set(),
    });

    const inFlightPromise = mail.sendNow({
      idempotencyKey: "drain-1",
      category: "BOOKING_CONFIRMATION",
      to: "user@example.com",
      subject: "Confirmed",
      html: "<p>Tickets</p>",
    });

    await sendStarted;

    const drainPromise = mail.drain(1000);
    const rejectedDuringShutdown = await mail.sendNow({
      idempotencyKey: "drain-2",
      category: "AUTH_OTP",
      to: "user@example.com",
      subject: "OTP",
      html: "<p>000000</p>",
    });
    expect(rejectedDuringShutdown.ok).toBe(false);

    resolveSend({
      ok: true,
      messageId: "msg_1",
      statusCode: 202,
      provider: "slow",
    });

    await drainPromise;
    const finished = await inFlightPromise;
    expect(finished.ok).toBe(true);
  });
});

describe("Backoff & Retry-After helpers", () => {
  it("computes full-jitter backoff and respects Retry-After floor", () => {
    const delay = computeBackoffMs(1, undefined, () => 0);
    expect(delay).toBe(500); // 1000 * 0.5

    const withRetryAfter = computeBackoffMs(1, 12_000, () => 0);
    expect(withRetryAfter).toBe(12_000);
  });

  it("parses numeric Retry-After headers", () => {
    expect(parseRetryAfterMs("5")).toBe(5000);
    expect(parseRetryAfterMs(null)).toBeUndefined();
  });
});

describe("NodemailerMailTransport", () => {
  const basePayload = {
    idempotencyKey: "nm-key-1",
    version: 1,
    category: "NOTIFICATION" as const,
    to: ["user@example.com"],
    cc: [],
    bcc: [],
    from: "noreply@seatflow.local",
    subject: "Test Subject",
    html: "<p>Hello</p>",
    text: "Hello",
  };

  it("requires SMTP_HOST when no custom transporter is provided", () => {
    expect(
      () =>
        new NodemailerMailTransport({
          host: "",
          port: 587,
          secure: false,
        }),
    ).toThrow(/SMTP_HOST is required/);
  });

  it("sends email and returns messageId on success", async () => {
    const sendMail = vi.fn().mockResolvedValue({ messageId: "<abc@smtp.local>" });
    const transport = new NodemailerMailTransport({
      host: "smtp.example.com",
      port: 587,
      secure: false,
      transporter: { sendMail } as never,
    });

    const result = await transport.send(
      basePayload,
      new AbortController().signal,
    );

    expect(result).toEqual({
      ok: true,
      messageId: "<abc@smtp.local>",
      statusCode: 250,
      provider: "nodemailer",
    });
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "noreply@seatflow.local",
        to: ["user@example.com"],
        subject: "Test Subject",
        headers: { "X-Idempotency-Key": "nm-key-1:v1" },
      }),
    );
  });

  it("maps 5xx SMTP errors to non-retryable PERMANENT_REJECT", async () => {
    const smtpError = Object.assign(new Error("550 User unknown"), {
      responseCode: 550,
    });
    const transport = new NodemailerMailTransport({
      host: "smtp.example.com",
      port: 587,
      secure: false,
      transporter: { sendMail: vi.fn().mockRejectedValue(smtpError) } as never,
    });

    const result = await transport.send(
      basePayload,
      new AbortController().signal,
    );

    expect(result).toEqual({
      ok: false,
      code: "PERMANENT_REJECT",
      retryable: false,
      message: "550 User unknown",
    });
  });

  it("maps network/4xx errors to retryable TRANSIENT_ERROR", async () => {
    const smtpError = Object.assign(new Error("421 Try again later"), {
      responseCode: 421,
    });
    const transport = new NodemailerMailTransport({
      host: "smtp.example.com",
      port: 587,
      secure: false,
      transporter: { sendMail: vi.fn().mockRejectedValue(smtpError) } as never,
    });

    const result = await transport.send(
      basePayload,
      new AbortController().signal,
    );

    expect(result).toEqual({
      ok: false,
      code: "TRANSIENT_ERROR",
      retryable: true,
      message: "421 Try again later",
    });
  });

  it("returns TIMEOUT when AbortSignal is aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const transport = new NodemailerMailTransport({
      host: "smtp.example.com",
      port: 587,
      secure: false,
      transporter: { sendMail: vi.fn() } as never,
    });

    const result = await transport.send(basePayload, controller.signal);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("TIMEOUT");
      expect(result.retryable).toBe(true);
    }
  });
});
