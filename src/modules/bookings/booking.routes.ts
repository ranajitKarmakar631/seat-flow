import { Router } from "express";
import { asyncCatch } from "../../middleware/async-catch.js";
import { authenticate } from "../../middleware/auth.js";
import { validateBody, validateUuidParam } from "../../middleware/validate.js";
import * as bookingController from "./booking.controller.js";
import { createHoldSchema } from "./booking.schemas.js";

export const bookingRouter = Router();
bookingRouter.use(authenticate);

bookingRouter.post(
  "/holds",
  validateBody(createHoldSchema),
  asyncCatch(bookingController.createSeatHold),
);

bookingRouter.get("/mine", asyncCatch(bookingController.listMyBookings));

bookingRouter.get(
  "/:bookingId",
  validateUuidParam("bookingId"),
  asyncCatch(bookingController.getBooking),
);

bookingRouter.post(
  "/:bookingId/payment-intent",
  validateUuidParam("bookingId"),
  asyncCatch(bookingController.createPaymentIntent),
);
