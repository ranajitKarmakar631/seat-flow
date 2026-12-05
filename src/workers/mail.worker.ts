import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import {
  claimOutboxBatch,
  claimOutboxById,
} from "../modules/mail/mail.outbox.js";
import { MailService } from "../modules/mail/mail.service.js";
import { redis } from "../redis/client.js";
import { REDIS_KEYS } from "../redis/keys.js";

let stopping = false;
let running = false;

export async function processMailOutboxCycle(): Promise<number> {
  const mail = MailService.getInstance();
  let processed = 0;

  // 1. Drain fast-path Redis notifications first.
  for (let i = 0; i < 50; i += 1) {
    if (stopping) break;
    const outboxId = await redis.rpop(REDIS_KEYS.mailQueue);
    if (!outboxId) break;

    const row = await claimOutboxById(outboxId, env.MAIL_LOCK_TTL_MS);
    if (!row) continue;

    await mail.deliverOutboxRow(row);
    processed += 1;
  }

  // 2. Sweep PostgreSQL outbox for any missed Redis pushes, retries, or expired locks.
  if (!stopping) {
    const batch = await claimOutboxBatch(50, env.MAIL_LOCK_TTL_MS);
    for (const row of batch) {
      if (stopping) break;
      await mail.deliverOutboxRow(row);
      processed += 1;
    }
  }

  return processed;
}

export async function runMailWorker(): Promise<void> {
  stopping = false;
  logger.info(
    { intervalMs: env.MAIL_WORKER_INTERVAL_MS },
    "Mail outbox worker started",
  );

  while (!stopping) {
    if (!running) {
      running = true;
      try {
        await processMailOutboxCycle();
      } catch (error) {
        logger.error({ err: error }, "Mail outbox worker cycle failed");
      } finally {
        running = false;
      }
    }
    await new Promise((resolve) =>
      setTimeout(resolve, env.MAIL_WORKER_INTERVAL_MS),
    );
  }
}

export function stopMailWorker(): void {
  stopping = true;
}
