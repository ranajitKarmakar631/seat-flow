import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomUUID } from "node:crypto";

const databaseUrl = process.env.TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const testPool = databaseUrl
  ? new pg.Pool({ connectionString: databaseUrl, max: 10 })
  : undefined;

suite(
  "database reservation concurrency (requires migrated TEST_DATABASE_URL)",
  () => {
    const eventId = randomUUID();
    const seatId = randomUUID();
    const userA = randomUUID();
    const userB = randomUUID();
    const bookingA = randomUUID();
    const bookingB = randomUUID();
    const venueId = randomUUID();
    const venueSeatId = randomUUID();

    beforeAll(async () => {
      const db = testPool!;
      await db.query(
        "INSERT INTO users (id,name,email,password_hash,role) VALUES ($1,'A',$2,'x','CUSTOMER'),($3,'B',$4,'x','CUSTOMER')",
        [userA, `${userA}@test.local`, userB, `${userB}@test.local`],
      );
      await db.query(
        "INSERT INTO venues (id,name,address,city,country,created_by) VALUES ($1,$2,$3,$4,$5,$6)",
        [
          venueId,
          "Concurrency Test Venue",
          "test",
          "Test City",
          "India",
          userA,
        ],
      );
      await db.query(
        "INSERT INTO venue_seats (id,venue_id,section,row_label,seat_number) VALUES ($1,$2,$3,$4,$5)",
        [venueSeatId, venueId, "A", "1", "1"],
      );
      await db.query(
        "INSERT INTO events (id,name,category,venue_id,starts_at,currency,status,created_by) VALUES ($1,'Concurrency Test','TEST',$2,NOW()+INTERVAL '1 day','INR','PUBLISHED',$3)",
        [eventId, venueId, userA],
      );
      await db.query(
        "INSERT INTO event_seats (id,event_id,venue_seat_id,price_minor) VALUES ($1,$2,$3,10000)",
        [seatId, eventId, venueSeatId],
      );
      await db.query(
        "INSERT INTO bookings (id,user_id,event_id,total_amount_minor,currency,idempotency_key,expires_at) VALUES ($1,$2,$3,10000,'INR','test-a',NOW()+INTERVAL '5 minutes'),($4,$5,$3,10000,'INR','test-b',NOW()+INTERVAL '5 minutes')",
        [bookingA, userA, eventId, bookingB, userB],
      );
    });

    afterAll(async () => {
      if (!testPool) return;
      await testPool.query(
        "UPDATE event_seats SET status='AVAILABLE',held_by=NULL,booking_id=NULL,hold_expires_at=NULL WHERE event_id=$1",
        [eventId],
      );
      await testPool.query("DELETE FROM bookings WHERE event_id=$1", [eventId]);
      await testPool.query("DELETE FROM events WHERE id=$1", [eventId]);
      await testPool.query("DELETE FROM venues WHERE id=$1", [venueId]);
      await testPool.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [
        [userA, userB],
      ]);
      await testPool.end();
    });

    it("allows exactly one concurrent conditional update to hold the same seat", async () => {
      const attempts = await Promise.all([
        testPool!.query(
          "UPDATE event_seats SET status='HELD', held_by=$1, booking_id=$2, hold_expires_at=NOW()+INTERVAL '5 minutes' WHERE id=$3 AND status='AVAILABLE' RETURNING id",
          [userA, bookingA, seatId],
        ),
        testPool!.query(
          "UPDATE event_seats SET status='HELD', held_by=$1, booking_id=$2, hold_expires_at=NOW()+INTERVAL '5 minutes' WHERE id=$3 AND status='AVAILABLE' RETURNING id",
          [userB, bookingB, seatId],
        ),
      ]);
      expect(attempts.filter((result) => result.rowCount === 1)).toHaveLength(
        1,
      );
      expect(attempts.filter((result) => result.rowCount === 0)).toHaveLength(
        1,
      );
    });
  },
);
