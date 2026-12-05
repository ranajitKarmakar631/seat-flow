import { z } from "zod";

export const mockCompletePaymentSchema = z.object({
  paymentIntentId: z.string().trim().min(1),
  outcome: z.enum(["succeeded", "failed"]),
});
