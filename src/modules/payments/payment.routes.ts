import { Router } from "express";
import { asyncCatch } from "../../middleware/async-catch.js";
import { authenticate } from "../../middleware/auth.js";
import { validateBody } from "../../middleware/validate.js";
import * as paymentController from "./payment.controller.js";
import { mockCompletePaymentSchema } from "./payment.schemas.js";

export const paymentRouter = Router();
export const handleStripeWebhook = paymentController.handleStripeWebhook;

paymentRouter.post(
  "/mock/complete",
  authenticate,
  validateBody(mockCompletePaymentSchema),
  asyncCatch(paymentController.completeMockPayment),
);
