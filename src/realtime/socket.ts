import type { Server as HttpServer } from "node:http";
import type { Redis } from "ioredis";
import { Server } from "socket.io";
import { createAdapter } from "@socket.io/redis-adapter";
import { redis } from "../redis/client.js";
import { REDIS_KEYS } from "../redis/keys.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { verifyAccessToken } from "../middleware/auth.js";
import { pool } from "../db/pool.js";

let io: Server | undefined;
const auxiliaryRedisClients: Redis[] = [];

export function initializeSocketServer(httpServer: HttpServer): Server {
  io = new Server(httpServer, {
    cors: { origin: env.CORS_ORIGINS, credentials: true },
    transports: ["websocket", "polling"],
    pingInterval: 25_000,
    pingTimeout: 20_000,
  });

  if (redis.status === "ready") {
    const pubClient = redis.duplicate();
    const subClient = redis.duplicate();
    pubClient.on("error", (error) =>
      logger.error({ err: error }, "Socket.IO Redis pubClient error"),
    );
    subClient.on("error", (error) =>
      logger.error({ err: error }, "Socket.IO Redis subClient error"),
    );
    auxiliaryRedisClients.push(pubClient, subClient);
    io.adapter(createAdapter(pubClient, subClient));

    const workerSubscriber = redis.duplicate();
    workerSubscriber.on("error", (error) =>
      logger.error({ err: error }, "Socket.IO workerSubscriber error"),
    );
    auxiliaryRedisClients.push(workerSubscriber);
    void workerSubscriber
      .subscribe(REDIS_KEYS.workerRealtimeChannel)
      .catch((error) =>
        logger.error(
          { err: error },
          "Realtime worker channel subscription failed",
        ),
      );
    workerSubscriber.on("message", (channel, message) => {
      if (channel !== REDIS_KEYS.workerRealtimeChannel) return;
      try {
        const payload = JSON.parse(message) as {
          eventId: string;
          seats: Array<{ seatId: string; status: string }>;
          occurredAt: string;
        };
        io?.local.to(`event:${payload.eventId}`).emit("seats:updated", payload);
      } catch (error) {
        logger.warn({ err: error }, "Invalid realtime worker message");
      }
    });
  } else {
    logger.warn(
      "Socket.IO Redis adapter not attached; realtime broadcasts are local to this API instance",
    );
  }

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token as string | undefined;
    if (!token) return next(); // Public event rooms are allowed without a user token.
    try {
      socket.data.user = verifyAccessToken(token);
      next();
    } catch {
      next(new Error("Invalid socket authentication token"));
    }
  });

  io.on("connection", (socket) => {
    const user = socket.data.user as { id: string } | undefined;
    if (user) socket.join(`user:${user.id}`);

    socket.on(
      "event:join",
      async (
        payload: { eventId?: string },
        ack?: (result: unknown) => void,
      ) => {
        try {
          const eventId = payload?.eventId;
          if (
            !eventId ||
            typeof eventId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
              eventId,
            )
          ) {
            throw new Error("Valid eventId is required");
          }
          const result = await pool.query(
            "SELECT id FROM events WHERE id=$1 AND status='PUBLISHED'",
            [eventId],
          );
          if (!result.rowCount) throw new Error("Event not found");
          await socket.join(`event:${eventId}`);
          ack?.({ success: true, room: `event:${eventId}` });
        } catch (error) {
          ack?.({
            success: false,
            message:
              error instanceof Error
                ? error.message
                : "Unable to join event room",
          });
        }
      },
    );

    socket.on("event:leave", async (payload: { eventId?: string }) => {
      if (payload?.eventId) await socket.leave(`event:${payload.eventId}`);
    });
  });

  return io;
}

export async function closeSocketInfrastructure(): Promise<void> {
  await Promise.all(
    auxiliaryRedisClients.map(async (client) => {
      if (client.status !== "end") await client.quit().catch(() => undefined);
    }),
  );
  auxiliaryRedisClients.length = 0;
  io = undefined;
}

export function getIO(): Server {
  if (!io) throw new Error("Socket.IO has not been initialized");
  return io;
}

export function publishSeatUpdates(
  eventId: string,
  seats: Array<{ seatId: string; status: string }>,
): void {
  if (!seats.length) return;
  const payload = { eventId, seats, occurredAt: new Date().toISOString() };
  if (io) io.to(`event:${eventId}`).emit("seats:updated", payload);
  else
    void redis
      .publish(REDIS_KEYS.workerRealtimeChannel, JSON.stringify(payload))
      .catch((error) =>
        logger.error({ err: error }, "Could not publish worker seat updates"),
      );
}

export function publishUserEvent(
  userId: string,
  event: string,
  payload: unknown,
): void {
  if (!io) return;
  io.to(`user:${userId}`).emit(event, payload);
}
