import { createServer } from "node:http";
import { app } from "./app.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { pool, closePool } from "./db/pool.js";
import { closePrisma } from "./db/prisma.js";
import { MailService } from "./modules/mail/mail.service.js";
import { connectRedis, closeRedis } from "./redis/client.js";
import {
  initializeSocketServer,
  closeSocketInfrastructure,
} from "./realtime/socket.js";

async function main() {
  await pool.query("SELECT 1");
  await connectRedis();
  const httpServer = createServer(app);
  const socketServer = initializeSocketServer(httpServer);

  httpServer.listen(env.PORT, () =>
    logger.info({ port: env.PORT }, "SeatFlow API listening"),
  );

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Graceful shutdown started");
    socketServer.close(async () => {
      await MailService.getInstance().drain();
      await closeSocketInfrastructure();
      await closeRedis();
      await closePrisma();
      await closePool();
      logger.info("Graceful shutdown complete");
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch(async (error) => {
  logger.fatal({ err: error }, "SeatFlow API failed to start");
  await closeRedis().catch(() => undefined);
  await closePrisma().catch(() => undefined);
  await closePool();
  process.exit(1);
});
