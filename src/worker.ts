import { logger } from "./config/logger.js";
import { pool, closePool } from "./db/pool.js";
import { MailService } from "./modules/mail/mail.service.js";
import { connectRedis, closeRedis } from "./redis/client.js";
import { runMailWorker, stopMailWorker } from "./workers/mail.worker.js";
import {
  runExpirationWorker,
  stopExpirationWorker,
} from "./workers/reservation-expiration.worker.js";

async function main() {
  await pool.query("SELECT 1");
  await connectRedis();
  const expirationPromise = runExpirationWorker();
  const mailPromise = runMailWorker();
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Stopping background workers");
    stopExpirationWorker();
    stopMailWorker();
    await Promise.all([expirationPromise, mailPromise]);
    await MailService.getInstance().drain();
    await closeRedis();
    await closePool();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  await Promise.all([expirationPromise, mailPromise]);
}

main().catch(async (error) => {
  logger.fatal({ err: error }, "Reservation worker failed to start");
  await closeRedis().catch(() => undefined);
  await closePool();
  process.exit(1);
});
