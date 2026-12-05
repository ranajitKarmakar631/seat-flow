import pino from "pino";
import { env } from "./env.js";

// Structured JSON logs are kept consistent in local development, containers and CI.
export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: [
      "req.headers.authorization",
      "password",
      "passwordHash",
      "STRIPE_SECRET_KEY",
      "SENDGRID_API_KEY",
    ],
    censor: "[REDACTED]",
  },
});
