import type { Request, Response } from "express";
import { env } from "../../config/env.js";
import { badRequest } from "../../shared/errors.js";
import type {
  MockCompletePaymentDto,
  StripeWebhookResultDto,
} from "./payment.dto.js";
import { verifyStripeWebhook } from "./payment.provider.js";
import {
  ensureMockPaymentOwner,
  processPaymentEvent,
} from "./payment.service.js";

export async function handleStripeWebhook(
  rawBody: Buffer,
  signature: string | undefined,
): Promise<StripeWebhookResultDto> {
  if (env.PAYMENT_PROVIDER !== "stripe")
    throw badRequest("Stripe webhooks are not enabled");
  const event = verifyStripeWebhook(rawBody, signature) as {
    id?: string;
    type?: string;
    data?: { object?: { id?: string } };
  };
  if (!event?.id || !event?.type || !event?.data?.object?.id) {
    throw badRequest("Invalid Stripe webhook payload");
  }
  await processPaymentEvent({
    provider: "stripe",
    eventId: event.id,
    eventType: event.type,
    providerPaymentId: event.data.object.id,
  });
  return { received: true };
}

export async function completeMockPayment(
  req: Request,
  res: Response,
): Promise<void> {
  if (env.NODE_ENV === "production")
    throw badRequest("Mock payment endpoints are disabled in production");
  const { paymentIntentId, outcome } = req.body as MockCompletePaymentDto;
  const payment = await ensureMockPaymentOwner(paymentIntentId, req.user!.id);
  const result = await processPaymentEvent({
    provider: "mock",
    eventId: `mock_evt_${paymentIntentId}_${outcome}`,
    eventType:
      outcome === "succeeded"
        ? "payment_intent.succeeded"
        : "payment_intent.payment_failed",
    providerPaymentId: paymentIntentId,
  });
  res.json({
    success: true,
    data: { bookingId: payment.booking_id, ...result },
  });
}
