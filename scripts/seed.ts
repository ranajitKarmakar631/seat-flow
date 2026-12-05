import bcrypt from "bcryptjs";
import { env } from "../src/config/env.js";
import { pool } from "../src/db/pool.js";
import { logger } from "../src/config/logger.js";
import { newId } from "../src/shared/ids.js";

async function main() {
  const adminPasswordHash = await bcrypt.hash(env.SEED_ADMIN_PASSWORD, 12);
  const admin = await pool.query(
    `INSERT INTO users (name,email,password_hash,role)
     VALUES ($1,$2,$3,'ADMIN')
     ON CONFLICT (email) DO UPDATE SET name=EXCLUDED.name, role='ADMIN'
     RETURNING id,email`,
    [
      env.SEED_ADMIN_NAME,
      env.SEED_ADMIN_EMAIL.toLowerCase(),
      adminPasswordHash,
    ],
  );
  const adminId = admin.rows[0]!.id as string;
  const existing = await pool.query("SELECT id FROM venues WHERE name=$1", [
    "SeatFlow Demo Arena",
  ]);
  let venueId: string;
  if (existing.rowCount) venueId = existing.rows[0]!.id as string;
  else {
    venueId = newId();
    await pool.query(
      "INSERT INTO venues (id,name,address,city,country,created_by) VALUES ($1,$2,$3,$4,$5,$6)",
      [
        venueId,
        "SeatFlow Demo Arena",
        "1 Example Road",
        "Bengaluru",
        "India",
        adminId,
      ],
    );
    const seats = [];
    for (const section of ["A", "B"]) {
      for (let row = 1; row <= 5; row++) {
        for (let seat = 1; seat <= 10; seat++) {
          seats.push({
            section,
            row_label: String(row),
            seat_number: String(seat),
            seat_type: row === 1 ? "PREMIUM" : "STANDARD",
          });
        }
      }
    }
    await pool.query(
      `INSERT INTO venue_seats (venue_id,section,row_label,seat_number,seat_type)
       SELECT $1,x.section,x.row_label,x.seat_number,x.seat_type
       FROM jsonb_to_recordset($2::jsonb) AS x(section text,row_label text,seat_number text,seat_type text)`,
      [venueId, JSON.stringify(seats)],
    );
  }

  const eventExists = await pool.query(
    "SELECT id FROM events WHERE name=$1 AND venue_id=$2",
    ["SeatFlow Demo Concert", venueId],
  );
  let eventId: string;
  if (eventExists.rowCount) eventId = eventExists.rows[0]!.id as string;
  else {
    eventId = newId();
    await pool.query(
      `INSERT INTO events (id,name,description,category,performer_name,venue_id,starts_at,ends_at,currency,status,created_by)
       VALUES ($1,$2,$3,$4,$5,$6,NOW()+INTERVAL '30 days',NOW()+INTERVAL '30 days 3 hours','INR','PUBLISHED',$7)`,
      [
        eventId,
        "SeatFlow Demo Concert",
        "A sample event used to explore the booking workflow.",
        "MUSIC",
        "Demo Artist",
        venueId,
        adminId,
      ],
    );
    await pool.query(
      `INSERT INTO event_seats (event_id,venue_seat_id,price_minor)
       SELECT $1,id,CASE WHEN seat_type='PREMIUM' THEN 250000 ELSE 150000 END
       FROM venue_seats WHERE venue_id=$2`,
      [eventId, venueId],
    );
  }

  logger.info(
    {
      adminEmail: env.SEED_ADMIN_EMAIL,
      venueId,
      eventId,
    },
    "SeatFlow demo data is ready. Change the seeded admin password before any shared deployment.",
  );
}

main()
  .catch((error) => {
    logger.fatal({ err: error }, "Seeding failed");
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
