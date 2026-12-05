import { redis } from "../redis/client.js";
import { logger } from "../config/logger.js";

export async function getOrSetJson<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<T> {
  try {
    const cached = await redis.get(key);
    if (cached) return JSON.parse(cached) as T;
  } catch (error) {
    logger.warn(
      { err: error, key },
      "Cache read failed; falling back to database",
    );
  }
  const value = await loader();
  try {
    await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
  } catch (error) {
    logger.warn({ err: error, key }, "Cache write failed");
  }
  return value;
}

export async function invalidateCache(...keys: string[]): Promise<void> {
  if (!keys.length) return;
  try {
    await redis.del(...keys);
  } catch (error) {
    logger.warn({ err: error, keys }, "Cache invalidation failed");
  }
}
