import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "../../config/env.js";
import { AppError } from "../../shared/errors.js";

export interface PaymentIntentResult {
  providerPaymentId: string;
  clientSecret: string;
}

export interface PaymentProvider {
  readonly name: "mock" | "stripe";
  createPaymentIntent(input: {
    bookingId: string;
    amountMinor: number;
    currency: string;
  }): Promise<PaymentIntentResult>;
  refundPayment(
    providerPaymentId: string,
    idempotencyKey: string,
  ): Promise<string>;
}

class MockPaymentProvider implements PaymentProvider {
  readonly name = "mock" as const;
  async createPaymentIntent(input: {
    bookingId: string;
  }): Promise<PaymentIntentResult> {
    return {
      providerPaymentId: `mock_pi_${input.bookingId}`,
      clientSecret: `mock_secret_${input.bookingId}`,
    };
  }
  async refundPayment(providerPaymentId: string): Promise<string> {
    return `mock_refund_${providerPaymentId}`;
  }
}

class StripePaymentProvider implements PaymentProvider {
  readonly name = "stripe" as const;

  private get secretKey(): string {
    if (!env.STRIPE_SECRET_KEY)
      throw new AppError(
        503,
        "Stripe is selected but STRIPE_SECRET_KEY is not configured",
        "PAYMENT_NOT_CONFIGURED",
      );
    return env.STRIPE_SECRET_KEY;
  }

  async createPaymentIntent(input: {
    bookingId: string;
    amountMinor: number;
    currency: string;
  }): Promise<PaymentIntentResult> {
    const body = new URLSearchParams({
      amount: String(input.amountMinor),
      currency: input.currency.toLowerCase(),
      "automatic_payment_methods[enabled]": "true",
      "metadata[bookingId]": input.bookingId,
    });
    const response = await fetch("https://api.stripe.com/v1/payment_intents", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `seatflow-booking-${input.bookingId}`,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await response.json()) as {
      id?: string;
      client_secret?: string;
      error?: { message?: string };
    };
    if (!response.ok || !json.id || !json.client_secret) {
      throw new AppError(
        502,
        json.error?.message ?? "Payment provider could not create an intent",
        "PAYMENT_PROVIDER_ERROR",
      );
    }
    return { providerPaymentId: json.id, clientSecret: json.client_secret };
  }

  async refundPayment(
    providerPaymentId: string,
    idempotencyKey: string,
  ): Promise<string> {
    const body = new URLSearchParams({ payment_intent: providerPaymentId });
    const response = await fetch("https://api.stripe.com/v1/refunds", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": idempotencyKey,
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await response.json()) as {
      id?: string;
      error?: { message?: string };
    };
    if (!response.ok || !json.id)
      throw new AppError(
        502,
        json.error?.message ?? "Refund request failed",
        "REFUND_PROVIDER_ERROR",
      );
    return json.id;
  }
}

export const paymentProvider: PaymentProvider =
  env.PAYMENT_PROVIDER === "stripe"
    ? new StripePaymentProvider()
    : new MockPaymentProvider();

export function verifyStripeWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined,
): unknown {
  if (!env.STRIPE_WEBHOOK_SECRET)
    throw new AppError(
      503,
      "STRIPE_WEBHOOK_SECRET is not configured",
      "WEBHOOK_NOT_CONFIGURED",
    );
  if (!signatureHeader)
    throw new AppError(
      400,
      "Missing Stripe-Signature header",
      "INVALID_WEBHOOK_SIGNATURE",
    );

  const parts = signatureHeader.split(",").map((part) => part.split("="));
  const timestamp = parts.find(([key]) => key === "t")?.[1];
  const signatures = parts
    .filter(([key]) => key === "v1")
    .map(([, value]) => value)
    .filter((v): v is string => Boolean(v));
  const timestampNumber = Number(timestamp);
  if (
    !timestamp ||
    !signatures.length ||
    !Number.isFinite(timestampNumber) ||
    Math.abs(Date.now() / 1000 - timestampNumber) > 300
  ) {
    throw new AppError(
      400,
      "Invalid or expired Stripe webhook signature",
      "INVALID_WEBHOOK_SIGNATURE",
    );
  }

  const signedPayload = `${timestamp}.${rawBody.toString("utf8")}`;
  const expected = createHmac("sha256", env.STRIPE_WEBHOOK_SECRET)
    .update(signedPayload)
    .digest();
  const valid = signatures.some((signature) => {
    try {
      const received = Buffer.from(signature, "hex");
      return (
        received.length === expected.length &&
        timingSafeEqual(received, expected)
      );
    } catch {
      return false;
    }
  });
  if (!valid)
    throw new AppError(
      400,
      "Invalid Stripe webhook signature",
      "INVALID_WEBHOOK_SIGNATURE",
    );
  return JSON.parse(rawBody.toString("utf8")) as unknown;
}
