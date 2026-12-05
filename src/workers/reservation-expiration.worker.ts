import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { pool } from "../db/pool.js";
import { publishSeatUpdates } from "../realtime/socket.js";

let stopping = false;
let running = false;

export async function sweepExpiredReservations(): Promise<number> {
  // The booking row is the serialization point shared with the payment webhook transaction.
  // If expiry wins the row lock, a later successful payment is refunded instead of reclaiming a seat.
  const result = await pool.query(
    `WITH due AS (
       SELECT id FROM bookings
       WHERE status='PENDING_PAYMENT' AND expires_at <= NOW()
       ORDER BY expires_at
       LIMIT 200
       FOR UPDATE SKIP LOCKED
     ), expired AS (
       UPDATE bookings b SET status='EXPIRED', updated_at=NOW()
       FROM due WHERE b.id=due.id
       RETURNING b.id
     ), released AS (
       UPDATE event_seats es
       SET status='AVAILABLE', held_by=NULL, booking_id=NULL, hold_expires_at=NULL, updated_at=NOW()
       FROM expired x
       WHERE es.booking_id=x.id AND es.status='HELD'
       RETURNING es.event_id, es.id
     )
     SELECT event_id, id FROM released`,
  );

  const byEvent = new Map<string, string[]>();
  for (const row of result.rows as Array<{ event_id: string; id: string }>) {
    const ids = byEvent.get(row.event_id) ?? [];
    ids.push(row.id);
    byEvent.set(row.event_id, ids);
  }
  for (const [eventId, ids] of byEvent) {
    publishSeatUpdates(
      eventId,
      ids.map((seatId) => ({ seatId, status: "AVAILABLE" })),
    );
  }
  if (result.rowCount)
    logger.info(
      { releasedSeats: result.rowCount },
      "Expired reservation holds released",
    );
  return result.rowCount ?? 0;
}

export async function runExpirationWorker(): Promise<void> {
  stopping = false;
  logger.info(
    { intervalMs: env.RESERVATION_SWEEP_INTERVAL_MS },
    "Reservation expiration worker started",
  );
  while (!stopping) {
    if (!running) {
      running = true;
      try {
        await sweepExpiredReservations();
      } catch (error) {
        logger.error({ err: error }, "Reservation expiration sweep failed");
      } finally {
        running = false;
      }
    }
    await new Promise((resolve) =>
      setTimeout(resolve, env.RESERVATION_SWEEP_INTERVAL_MS),
    );
  }
}

export function stopExpirationWorker(): void {
  stopping = true;
}
