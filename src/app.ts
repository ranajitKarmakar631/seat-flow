import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import cors from "cors";
import { pinoHttp } from "pino-http";
import { rateLimit } from "express-rate-limit";
import swaggerUi from "swagger-ui-express";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { AppError } from "./shared/errors.js";
import { authRouter, userRouter } from "./modules/auth/auth.routes.js";
import { venueRouter } from "./modules/venues/venue.routes.js";
import { eventRouter } from "./modules/events/event.routes.js";
import { bookingRouter } from "./modules/bookings/booking.routes.js";
import {
  paymentRouter,
  handleStripeWebhook,
} from "./modules/payments/payment.routes.js";

export const app = express();
app.disable("x-powered-by");
app.use(helmet());
app.use(cors({ origin: env.CORS_ORIGINS, credentials: true }));
app.use(pinoHttp({ logger }));
app.use(
  rateLimit({
    windowMs: 60_000,
    limit: 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
  }),
);

// Stripe signature verification requires the exact raw request body, so this route is mounted before express.json().
app.post(
  `${env.API_PREFIX}/payments/webhook/stripe`,
  express.raw({ type: "application/json", limit: "1mb" }),
  async (req, res) => {
    const result = await handleStripeWebhook(
      req.body as Buffer,
      req.header("Stripe-Signature"),
    );
    res.json(result);
  },
);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb" }));

app.get("/health/live", (_req, res) => res.json({ status: "ok" }));
app.get("/health/ready", async (_req, res, next) => {
  try {
    const { pool } = await import("./db/pool.js");
    const { redis } = await import("./redis/client.js");
    await pool.query("SELECT 1");
    await redis.ping();
    res.json({
      status: "ready",
      dependencies: { postgres: "ok", redis: "ok" },
    });
  } catch (error) {
    next(error);
  }
});

const openapi = {
  openapi: "3.0.3",
  info: {
    title: "SeatFlow API",
    version: "1.0.0",
    description: "Backend API for race-safe event ticket reservations.",
  },
  servers: [{ url: `${env.API_PREFIX}`, description: "API base path" }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
    },
  },
  paths: {
    "/auth/register": {
      post: {
        summary: "Register a customer",
        responses: { "201": { description: "Created" } },
      },
    },
    "/auth/login": {
      post: {
        summary: "Login",
        responses: { "200": { description: "Authenticated" } },
      },
    },
    "/auth/refresh": {
      post: {
        summary: "Refresh access token",
        responses: { "200": { description: "Refreshed" } },
      },
    },
    "/auth/logout": {
      post: {
        summary: "Logout",
        responses: { "200": { description: "Logged out" } },
      },
    },
    "/auth/me": {
      get: {
        summary: "Get current user",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Current user" } },
      },
    },
    "/auth/forgot-password": {
      post: {
        summary: "Request password reset",
        responses: { "200": { description: "Reset email queued if account exists" } },
      },
    },
    "/auth/reset-password": {
      post: {
        summary: "Reset password",
        responses: { "200": { description: "Password reset" } },
      },
    },
    "/users/me": {
      patch: {
        summary: "Update profile",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Updated profile" } },
      },
    },
    "/users/me/bookings": {
      get: {
        summary: "User booking history",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Booking history" } },
      },
    },
    "/events": {
      get: {
        summary: "Search published events",
        parameters: [{ in: "query", name: "q", schema: { type: "string" } }],
        responses: { "200": { description: "Event page" } },
      },
      post: {
        summary: "Create event (admin)",
        security: [{ bearerAuth: [] }],
        responses: { "201": { description: "Created" } },
      },
    },
    "/events/{eventId}/seats": {
      get: {
        summary: "Get event seat inventory",
        responses: { "200": { description: "Seat inventory" } },
      },
    },
    "/bookings/holds": {
      post: {
        summary: "Atomically hold seats",
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            in: "header",
            name: "Idempotency-Key",
            required: true,
            schema: { type: "string" },
          },
        ],
        responses: {
          "201": { description: "Hold created" },
          "409": { description: "Seat conflict" },
        },
      },
    },
    "/bookings/{bookingId}/payment-intent": {
      post: {
        summary: "Create a payment intent",
        security: [{ bearerAuth: [] }],
        responses: { "201": { description: "Payment intent" } },
      },
    },
    "/payments/mock/complete": {
      post: {
        summary: "Complete a mock payment in development",
        security: [{ bearerAuth: [] }],
        responses: { "200": { description: "Mock payment processed" } },
      },
    },
  },
};

app.use(`${env.API_PREFIX}/docs`, swaggerUi.serve, swaggerUi.setup(openapi));
app.use(`${env.API_PREFIX}/auth`, authRouter);
app.use(`${env.API_PREFIX}/users`, userRouter);
app.use(`${env.API_PREFIX}/venues`, venueRouter);
app.use(`${env.API_PREFIX}/events`, eventRouter);
app.use(`${env.API_PREFIX}/bookings`, bookingRouter);
app.use(`${env.API_PREFIX}/payments`, paymentRouter);

app.use((_req, res) =>
  res
    .status(404)
    .json({
      success: false,
      error: { code: "ROUTE_NOT_FOUND", message: "Route not found" },
    }),
);

const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const appError = error instanceof AppError ? error : undefined;
  const status = appError?.statusCode ?? 500;
  if (status >= 500)
    logger.error({ err: error, path: req.path }, "Request failed");
  res.status(status).json({
    success: false,
    error: {
      code: appError?.code ?? "INTERNAL_SERVER_ERROR",
      message: appError?.message ?? "An unexpected error occurred",
      ...(appError?.details ? { details: appError.details } : {}),
    },
  });
};
app.use(errorHandler);
