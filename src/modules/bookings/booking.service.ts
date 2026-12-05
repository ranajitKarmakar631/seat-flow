import type { PoolClient } from "pg";
import { env } from "../../config/env.js";
import { pool } from "../../db/pool.js";
import { withTransaction } from "../../db/transaction.js";
import {
  badRequest,
  conflict,
  notFound,
  forbidden,
} from "../../shared/errors.js";
import { newId } from "../../shared/ids.js";
import { publishSeatUpdates } from "../../realtime/socket.js";
import { sumMinorUnits } from "../../shared/money.js";

interface LockedSeat {
  id: string;
  price_minor: string;
  status: "AVAILABLE" | "HELD" | "BOOKED";
  section: string;
  row_label: string;
  seat_number: string;
  seat_type: string;
}

export async function createSeatHold(
  userId: string,
  eventId: string,
  seatIds: string[],
  idempotencyKey: string,
) {
  if (!idempotencyKey || idempotencyKey.length > 150)
    throw badRequest("A valid Idempotency-Key header is required");
  if (new Set(seatIds).size !== seatIds.length)
    throw conflict("Duplicate seat IDs are not allowed");

  const outcome = await withTransaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
      `${userId}:${idempotencyKey}`,
    ]);
    const previous = await client.query(
      "SELECT * FROM bookings WHERE user_id=$1 AND idempotency_key=$2",
      [userId, idempotencyKey],
    );
    if (previous.rowCount)
      return { booking: previous.rows[0], created: false as const };

    const event = await client.query(
      "SELECT id, currency FROM events WHERE id=$1 AND status='PUBLISHED' AND starts_at > NOW()",
      [eventId],
    );
    if (!event.rowCount) throw notFound("Published upcoming event not found");

    const locked = await client.query<LockedSeat>(
      `SELECT es.id, es.price_minor, es.status, vs.section, vs.row_label, vs.seat_number, vs.seat_type
       FROM event_seats es JOIN venue_seats vs ON vs.id=es.venue_seat_id
       WHERE es.event_id=$1 AND es.id = ANY($2::uuid[])
       ORDER BY es.id FOR UPDATE OF es`,
      [eventId, seatIds],
    );
    if (locked.rowCount !== seatIds.length)
      throw notFound("One or more seats do not belong to this event");

    await client.query(
      `UPDATE event_seats SET status='AVAILABLE', held_by=NULL, booking_id=NULL, hold_expires_at=NULL, updated_at=NOW()
       WHERE id=ANY($1::uuid[]) AND status='HELD' AND hold_expires_at <= NOW()`,
      [seatIds],
    );
    const refreshed = await client.query<LockedSeat>(
      `SELECT es.id, es.price_minor, es.status, vs.section, vs.row_label, vs.seat_number, vs.seat_type
       FROM event_seats es JOIN venue_seats vs ON vs.id=es.venue_seat_id
       WHERE es.event_id=$1 AND es.id=ANY($2::uuid[]) ORDER BY es.id`,
      [eventId, seatIds],
    );
    const unavailable = refreshed.rows.filter(
      (seat) => seat.status !== "AVAILABLE",
    );
    if (unavailable.length)
      throw conflict("One or more selected seats are no longer available", {
        unavailableSeatIds: unavailable.map((s) => s.id),
      });

    const total = sumMinorUnits(refreshed.rows.map((seat) => seat.price_minor));
    if (total > BigInt(Number.MAX_SAFE_INTEGER))
      throw conflict("Booking total exceeds supported amount range");
    const bookingId = newId();
    const created = await client.query(
      `INSERT INTO bookings (id, user_id, event_id, status, total_amount_minor, currency, idempotency_key, expires_at)
       VALUES ($1,$2,$3,'PENDING_PAYMENT',$4,$5,$6,NOW() + ($7 * INTERVAL '1 second'))
       RETURNING id, user_id, event_id, status, total_amount_minor, currency, expires_at, created_at`,
      [
        bookingId,
        userId,
        eventId,
        total.toString(),
        event.rows[0].currency,
        idempotencyKey,
        env.HOLD_DURATION_SECONDS,
      ],
    );
    await client.query(
      `UPDATE event_seats SET status='HELD', held_by=$1, booking_id=$2,
         hold_expires_at=NOW() + ($3 * INTERVAL '1 second'), updated_at=NOW()
       WHERE id=ANY($4::uuid[])`,
      [userId, bookingId, env.HOLD_DURATION_SECONDS, seatIds],
    );
    for (const seat of refreshed.rows) {
      await client.query(
        `INSERT INTO booking_items (booking_id, event_seat_id, price_minor, seat_snapshot)
         VALUES ($1,$2,$3,$4::jsonb)`,
        [
          bookingId,
          seat.id,
          seat.price_minor,
          JSON.stringify({
            section: seat.section,
            row: seat.row_label,
            seatNumber: seat.seat_number,
            seatType: seat.seat_type,
          }),
        ],
      );
    }
    return { booking: created.rows[0], created: true as const };
  });

  if (outcome.created) {
    publishSeatUpdates(
      eventId,
      seatIds.map((seatId) => ({ seatId, status: "HELD" })),
    );
  }
  return outcome.booking;
}

export async function getBooking(
  bookingId: string,
  requesterId: string,
  isAdmin = false,
) {
  const result = await pool.query(
    `SELECT b.id, b.user_id, b.event_id, b.status, b.total_amount_minor, b.currency, b.expires_at,
            b.confirmed_at, b.created_at, e.name AS event_name, e.starts_at,
            COALESCE(json_agg(json_build_object(
              'bookingItemId', bi.id, 'seatId', es.id, 'priceMinor', bi.price_minor,
              'seat', bi.seat_snapshot, 'ticketCode', it.ticket_code
            )) FILTER (WHERE bi.id IS NOT NULL), '[]'::json) AS items
     FROM bookings b JOIN events e ON e.id=b.event_id
     LEFT JOIN booking_items bi ON bi.booking_id=b.id
     LEFT JOIN event_seats es ON es.id=bi.event_seat_id
     LEFT JOIN issued_tickets it ON it.booking_item_id=bi.id
     WHERE b.id=$1 GROUP BY b.id, e.id`,
    [bookingId],
  );
  if (!result.rowCount) throw notFound("Booking not found");
  if (!isAdmin && result.rows[0].user_id !== requesterId)
    throw forbidden("You cannot access this booking");
  return result.rows[0];
}

export async function listMyBookings(
  userId: string,
  page: number,
  limit: number,
) {
  const offset = (page - 1) * limit;
  const result = await pool.query(
    `SELECT b.id, b.event_id, b.status, b.total_amount_minor, b.currency, b.expires_at, b.created_at,
            e.name AS event_name, e.starts_at,
            COUNT(bi.id)::int AS seat_count
     FROM bookings b JOIN events e ON e.id=b.event_id
     LEFT JOIN booking_items bi ON bi.booking_id=b.id
     WHERE b.user_id=$1 GROUP BY b.id,e.id ORDER BY b.created_at DESC LIMIT $2 OFFSET $3`,
    [userId, limit, offset],
  );
  return result.rows;
}

// Keep the client argument explicit in future booking workflows that need to share a larger transaction.
export async function lockBooking(client: PoolClient, bookingId: string) {
  const result = await client.query(
    "SELECT * FROM bookings WHERE id=$1 FOR UPDATE",
    [bookingId],
  );
  if (!result.rowCount) throw notFound("Booking not found");
  return result.rows[0];
}
