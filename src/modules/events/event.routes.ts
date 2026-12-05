import { Router } from "express";
import { asyncCatch } from "../../middleware/async-catch.js";
import { authenticate, requireRole } from "../../middleware/auth.js";
import {
  validateBody,
  validateQuery,
  validateUuidParam,
} from "../../middleware/validate.js";
import * as eventController from "./event.controller.js";
import { createEventSchema, listEventsSchema } from "./event.schemas.js";

export const eventRouter = Router();

eventRouter.get(
  "/",
  validateQuery(listEventsSchema),
  asyncCatch(eventController.listEvents),
);

eventRouter.get(
  "/:eventId/seats",
  validateUuidParam("eventId"),
  asyncCatch(eventController.getEventSeats),
);

eventRouter.get(
  "/:eventId",
  validateUuidParam("eventId"),
  asyncCatch(eventController.getEvent),
);

eventRouter.post(
  "/",
  authenticate,
  requireRole("ADMIN"),
  validateBody(createEventSchema),
  asyncCatch(eventController.createEvent),
);
