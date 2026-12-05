import { Redis } from "ioredis";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
  enableReadyCheck: true,
  retryStrategy: (times) => Math.min(times * 250, 3000),
});

redis.on("error", (error) =>
  logger.error({ err: error }, "Redis connection error"),
);
redis.on("ready", () => logger.info("Redis connection ready"));

export async function connectRedis(): Promise<void> {
  if (redis.status === "wait") await redis.connect();
  await redis.ping();
}

export async function closeRedis(): Promise<void> {
  if (redis.status !== "end") await redis.quit();
}
