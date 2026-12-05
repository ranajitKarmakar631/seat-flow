import { pool } from "../../db/pool.js";
import { withTransaction } from "../../db/transaction.js";
import { notFound } from "../../shared/errors.js";
import { newId } from "../../shared/ids.js";
import type {
  CreateVenueDto,
  CreateVenueResponseDto,
  VenueDetailDto,
  VenueSeatDto,
  VenueSummaryDto,
} from "./venue.dto.js";

export async function listVenues(): Promise<VenueSummaryDto[]> {
  const result = await pool.query<VenueSummaryDto>(
    `SELECT v.id, v.name, v.address, v.city, v.country, COUNT(vs.id)::int AS seat_count
     FROM venues v LEFT JOIN venue_seats vs ON vs.venue_id = v.id
     GROUP BY v.id ORDER BY v.created_at DESC LIMIT 100`,
  );
  return result.rows;
}

export async function getVenue(venueId: string): Promise<VenueDetailDto> {
  const venue = await pool.query<Omit<VenueDetailDto, "seats">>(
    "SELECT * FROM venues WHERE id = $1",
    [venueId],
  );
  if (!venue.rowCount) throw notFound("Venue not found");
  const seats = await pool.query<VenueSeatDto>(
    "SELECT id, section, row_label, seat_number, seat_type FROM venue_seats WHERE venue_id = $1 ORDER BY section, row_label, seat_number",
    [venueId],
  );
  return { ...venue.rows[0]!, seats: seats.rows };
}

export async function createVenue(
  input: CreateVenueDto,
  createdBy: string,
): Promise<CreateVenueResponseDto> {
  const { name, address, city, country, seats } = input;
  const venueId = newId();
  await withTransaction(async (client) => {
    await client.query(
      "INSERT INTO venues (id, name, address, city, country, created_by) VALUES ($1, $2, $3, $4, $5, $6)",
      [venueId, name, address, city, country, createdBy],
    );
    await client.query(
      `INSERT INTO venue_seats (venue_id, section, row_label, seat_number, seat_type)
       SELECT $1, x.section, x.row_label, x.seat_number, x.seat_type
       FROM jsonb_to_recordset($2::jsonb) AS x(section text, row_label text, seat_number text, seat_type text)`,
      [
        venueId,
        JSON.stringify(
          seats.map((s) => ({
            section: s.section,
            row_label: s.rowLabel,
            seat_number: s.seatNumber,
            seat_type: s.seatType,
          })),
        ),
      ],
    );
  });
  return { id: venueId, name, seatCount: seats.length };
}
