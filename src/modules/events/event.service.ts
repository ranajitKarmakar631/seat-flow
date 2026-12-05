import { pool } from "../../db/pool.js";
import { withTransaction } from "../../db/transaction.js";
import { getOrSetJson, invalidateCache } from "../../shared/cache.js";
import { REDIS_KEYS } from "../../redis/keys.js";
import { newId } from "../../shared/ids.js";
import { badRequest, conflict, notFound } from "../../shared/errors.js";
import type { CreateEventDto, ListEventFilters } from "./event.dto.js";

export type { ListEventFilters };

export async function createEvent(input: CreateEventDto, createdBy: string) {
  if (new Date(input.startsAt).getTime() <= Date.now())
    throw badRequest("Event start time must be in the future");
  const eventId = newId();
  await withTransaction(async (client) => {
    const venue = await client.query("SELECT id FROM venues WHERE id = $1", [
      input.venueId,
    ]);
    if (!venue.rowCount) throw notFound("Venue not found");
    const seats = await client.query(
      "SELECT id FROM venue_seats WHERE venue_id = $1",
      [input.venueId],
    );
    if (!seats.rowCount) throw conflict("The venue has no seats configured");
    await client.query(
      `INSERT INTO events (id, name, description, category, performer_name, venue_id, starts_at, ends_at, currency, status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PUBLISHED',$10)`,
      [
        eventId,
        input.name,
        input.description,
        input.category,
        input.performerName ?? null,
        input.venueId,
        input.startsAt,
        input.endsAt ?? null,
        input.currency,
        createdBy,
      ],
    );
    await client.query(
      `INSERT INTO event_seats (event_id, venue_seat_id, price_minor)
       SELECT $1, id, $2 FROM venue_seats WHERE venue_id = $3`,
      [eventId, input.defaultPriceMinor, input.venueId],
    );
  });
  await invalidateCache(REDIS_KEYS.event(eventId));
  return {
    id: eventId,
    seatCount:
      (
        await pool.query(
          "SELECT COUNT(*)::int AS count FROM event_seats WHERE event_id = $1",
          [eventId],
        )
      ).rows[0]?.count ?? 0,
  };
}

export async function listEvents(filters: ListEventFilters) {
  const values: unknown[] = [];
  const clauses = ["e.status = 'PUBLISHED'", "e.starts_at >= NOW()"];
  const add = (sql: string, value: unknown) => {
    values.push(value);
    clauses.push(sql.replace("?", `$${values.length}`));
  };
  if (filters.q) {
    values.push(`%${filters.q}%`);
    const searchParam = values.length;
    clauses.push(
      `(e.name ILIKE $${searchParam} OR COALESCE(e.performer_name, '') ILIKE $${searchParam})`,
    );
  }
  if (filters.category) add("e.category ILIKE ?", filters.category);
  if (filters.city) add("v.city ILIKE ?", filters.city);
  if (filters.from) add("e.starts_at >= ?::timestamptz", filters.from);
  if (filters.to) add("e.starts_at <= ?::timestamptz", filters.to);
  const where = clauses.join(" AND ");
  const count = await pool.query(
    `SELECT COUNT(*)::int AS total FROM events e JOIN venues v ON v.id=e.venue_id WHERE ${where}`,
    values,
  );
  const offset = (filters.page - 1) * filters.limit;
  const rows = await pool.query(
    `SELECT e.id, e.name, e.description, e.category, e.performer_name, e.starts_at, e.ends_at, e.currency,
            v.id AS venue_id, v.name AS venue_name, v.city, v.country,
            COUNT(es.id)::int AS total_seats,
            COUNT(es.id) FILTER (WHERE es.status='AVAILABLE' OR (es.status='HELD' AND es.hold_expires_at <= NOW()))::int AS available_seats
     FROM events e JOIN venues v ON v.id=e.venue_id LEFT JOIN event_seats es ON es.event_id=e.id
     WHERE ${where} GROUP BY e.id, v.id ORDER BY e.starts_at ASC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, filters.limit, offset],
  );
  return {
    items: rows.rows,
    page: filters.page,
    limit: filters.limit,
    total: count.rows[0]?.total ?? 0,
  };
}

export async function getEvent(eventId: string) {
  return getOrSetJson(REDIS_KEYS.event(eventId), 60, async () => {
    const result = await pool.query(
      `SELECT e.id, e.name, e.description, e.category, e.performer_name, e.starts_at, e.ends_at, e.currency, e.status,
              v.id AS venue_id, v.name AS venue_name, v.address, v.city, v.country
       FROM events e JOIN venues v ON v.id=e.venue_id WHERE e.id=$1 AND e.status='PUBLISHED'`,
      [eventId],
    );
    if (!result.rowCount) throw notFound("Event not found");
    return result.rows[0];
  });
}

export async function getEventSeats(eventId: string) {
  const event = await pool.query(
    "SELECT id FROM events WHERE id=$1 AND status='PUBLISHED'",
    [eventId],
  );
  if (!event.rowCount) throw notFound("Event not found");
  const result = await pool.query(
    `SELECT es.id, es.price_minor, es.status,
       CASE WHEN es.status='HELD' AND es.hold_expires_at <= NOW() THEN 'AVAILABLE' ELSE es.status::text END AS display_status,
       vs.section, vs.row_label, vs.seat_number, vs.seat_type, es.hold_expires_at
     FROM event_seats es JOIN venue_seats vs ON vs.id=es.venue_seat_id
     WHERE es.event_id=$1 ORDER BY vs.section, vs.row_label, vs.seat_number`,
    [eventId],
  );
  return result.rows;
}
