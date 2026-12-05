import type { z } from "zod";
import type { mockCompletePaymentSchema } from "./payment.schemas.js";

export type MockCompletePaymentDto = z.infer<typeof mockCompletePaymentSchema>;

export interface StripeWebhookResultDto {
  received: true;
}

export interface ProcessPaymentEventDto {
  provider: "stripe" | "mock";
  eventId: string;
  eventType: string;
  providerPaymentId: string;
}
