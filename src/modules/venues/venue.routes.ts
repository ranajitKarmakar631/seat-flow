import { Router } from "express";
import { asyncCatch } from "../../middleware/async-catch.js";
import { authenticate, requireRole } from "../../middleware/auth.js";
import { validateBody, validateUuidParam } from "../../middleware/validate.js";
import * as venueController from "./venue.controller.js";
import { createVenueSchema } from "./venue.schemas.js";

export const venueRouter = Router();

venueRouter.get("/", asyncCatch(venueController.listVenues));

venueRouter.get(
  "/:venueId",
  validateUuidParam("venueId"),
  asyncCatch(venueController.getVenue),
);

venueRouter.post(
  "/",
  authenticate,
  requireRole("ADMIN"),
  validateBody(createVenueSchema),
  asyncCatch(venueController.createVenue),
);
