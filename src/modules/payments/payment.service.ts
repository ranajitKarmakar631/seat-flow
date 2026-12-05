import { logger } from "../../config/logger.js";
import { pool } from "../../db/pool.js";
import { withTransaction } from "../../db/transaction.js";
import { MailService } from "../mail/mail.service.js";
import { conflict, forbidden, notFound } from "../../shared/errors.js";
import { newTicketCode } from "../../shared/ids.js";
import { publishSeatUpdates, publishUserEvent } from "../../realtime/socket.js";
import { paymentProvider } from "./payment.provider.js";

export async function createPaymentIntent(bookingId: string, userId: string) {
  const bookingResult = await pool.query(
    `SELECT id, user_id, status, total_amount_minor, currency, expires_at
     FROM bookings WHERE id=$1`,
    [bookingId],
  );
  if (!bookingResult.rowCount) throw notFound("Booking not found");
  const booking = bookingResult.rows[0]!;
  if (booking.user_id !== userId)
    throw forbidden("You cannot pay for this booking");
  if (
    booking.status !== "PENDING_PAYMENT" ||
    new Date(booking.expires_at).getTime() <= Date.now()
  ) {
    throw conflict("This reservation is no longer payable");
  }

  const existing = await pool.query(
    "SELECT * FROM payments WHERE booking_id=$1",
    [bookingId],
  );
  if (existing.rowCount) {
    const payment = existing.rows[0]!;
    if (payment.status !== "INITIATED")
      throw conflict("This payment attempt is no longer active");
    if (payment.provider_payment_id && payment.client_secret)
      return {
        paymentId: payment.id,
        provider: payment.provider,
        providerPaymentId: payment.provider_payment_id,
        clientSecret: payment.client_secret,
        status: payment.status,
      };
  }

  const amountMinor = Number(booking.total_amount_minor);
  if (!Number.isSafeInteger(amountMinor))
    throw conflict("Booking amount exceeds supported payment range");
  const intent = await paymentProvider.createPaymentIntent({
    bookingId,
    amountMinor,
    currency: booking.currency,
  });
  const saved = await pool.query(
    `INSERT INTO payments (booking_id, provider, provider_payment_id, amount_minor, currency, status, client_secret)
     VALUES ($1,$2,$3,$4,$5,'INITIATED',$6)
     ON CONFLICT (booking_id) DO UPDATE SET
       provider_payment_id=EXCLUDED.provider_payment_id,
       client_secret=EXCLUDED.client_secret,
       updated_at=NOW()
     WHERE payments.status='INITIATED'
     RETURNING id, provider, provider_payment_id, client_secret, status`,
    [
      bookingId,
      paymentProvider.name,
      intent.providerPaymentId,
      amountMinor,
      booking.currency,
      intent.clientSecret,
    ],
  );
  if (saved.rowCount)
    return {
      paymentId: saved.rows[0]!.id,
      provider: saved.rows[0]!.provider,
      providerPaymentId: saved.rows[0]!.provider_payment_id,
      clientSecret: saved.rows[0]!.client_secret,
      status: saved.rows[0]!.status,
    };
  const concurrent = await pool.query(
    "SELECT id, provider, provider_payment_id, client_secret, status FROM payments WHERE booking_id=$1",
    [bookingId],
  );
  return concurrent.rows[0];
}

export async function ensureMockPaymentOwner(
  paymentIntentId: string,
  userId: string,
) {
  if (paymentProvider.name !== "mock")
    throw conflict(
      "Mock payment completion is disabled when Stripe is configured",
    );
  const result = await pool.query(
    `SELECT p.provider_payment_id, b.id AS booking_id
     FROM payments p JOIN bookings b ON b.id=p.booking_id
     WHERE p.provider_payment_id=$1 AND b.user_id=$2`,
    [paymentIntentId, userId],
  );
  if (!result.rowCount) throw notFound("Payment intent not found");
  return result.rows[0] as { provider_payment_id: string; booking_id: string };
}

export async function processPaymentEvent(input: {
  provider: "mock" | "stripe";
  eventId: string;
  eventType: string;
  providerPaymentId: string;
}) {
  const result = await withTransaction(async (client) => {
    const recorded = await client.query(
      `INSERT INTO webhook_events (provider, provider_event_id, event_type)
       VALUES ($1,$2,$3) ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING id`,
      [input.provider, input.eventId, input.eventType],
    );
    if (!recorded.rowCount)
      return {
        duplicate: true,
        updates: [] as Array<{
          eventId: string;
          seatId: string;
          status: string;
        }>,
        refund: null as null | {
          paymentId: string;
          providerPaymentId: string;
          bookingId: string;
        },
      };

    if (
      !["payment_intent.succeeded", "payment_intent.payment_failed"].includes(
        input.eventType,
      )
    ) {
      return { duplicate: false, ignored: true, updates: [], refund: null };
    }

    const paymentResult = await client.query(
      "SELECT * FROM payments WHERE provider=$1 AND provider_payment_id=$2 FOR UPDATE",
      [input.provider, input.providerPaymentId],
    );
    if (!paymentResult.rowCount)
      throw notFound("Payment record was not found for this provider event");
    const payment = paymentResult.rows[0]!;
    const bookingResult = await client.query(
      "SELECT * FROM bookings WHERE id=$1 FOR UPDATE",
      [payment.booking_id],
    );
    const booking = bookingResult.rows[0]!;
    const updates: Array<{ eventId: string; seatId: string; status: string }> =
      [];

    if (input.eventType === "payment_intent.payment_failed") {
      if (booking.status === "PENDING_PAYMENT") {
        const released = await client.query(
          `UPDATE event_seats SET status='AVAILABLE', held_by=NULL, booking_id=NULL, hold_expires_at=NULL, updated_at=NOW()
           WHERE booking_id=$1 AND status='HELD' RETURNING id, event_id`,
          [booking.id],
        );
        updates.push(
          ...released.rows.map((row) => ({
            eventId: row.event_id,
            seatId: row.id,
            status: "AVAILABLE",
          })),
        );
        await client.query(
          "UPDATE bookings SET status='PAYMENT_FAILED', updated_at=NOW() WHERE id=$1",
          [booking.id],
        );
      }
      await client.query(
        "UPDATE payments SET status='FAILED', updated_at=NOW() WHERE id=$1 AND status='INITIATED'",
        [payment.id],
      );
      return { duplicate: false, updates, refund: null };
    }

    if (booking.status === "CONFIRMED") {
      await client.query(
        "UPDATE payments SET status='SUCCEEDED', updated_at=NOW() WHERE id=$1",
        [payment.id],
      );
      return { duplicate: false, updates, refund: null };
    }

    const heldSeats = await client.query(
      `SELECT es.id, es.event_id FROM event_seats es
       JOIN booking_items bi ON bi.event_seat_id=es.id
       WHERE bi.booking_id=$1 AND es.booking_id=$1 AND es.status='HELD' AND es.held_by=$2
       FOR UPDATE OF es`,
      [booking.id, booking.user_id],
    );
    const itemCount = await client.query(
      "SELECT COUNT(*)::int AS count FROM booking_items WHERE booking_id=$1",
      [booking.id],
    );
    const reservationStillValid =
      booking.status === "PENDING_PAYMENT" &&
      new Date(booking.expires_at).getTime() > Date.now() &&
      heldSeats.rowCount === itemCount.rows[0]!.count;

    if (reservationStillValid) {
      await client.query(
        `UPDATE event_seats SET status='BOOKED', held_by=NULL, hold_expires_at=NULL, updated_at=NOW()
         WHERE booking_id=$1 AND status='HELD'`,
        [booking.id],
      );
      await client.query(
        "UPDATE bookings SET status='CONFIRMED', confirmed_at=NOW(), updated_at=NOW() WHERE id=$1",
        [booking.id],
      );
      await client.query(
        "UPDATE payments SET status='SUCCEEDED', updated_at=NOW() WHERE id=$1",
        [payment.id],
      );
      const seats = await client.query(
        `SELECT es.id, es.event_id FROM event_seats es JOIN booking_items bi ON bi.event_seat_id=es.id WHERE bi.booking_id=$1`,
        [booking.id],
      );
      updates.push(
        ...seats.rows.map((row) => ({
          eventId: row.event_id,
          seatId: row.id,
          status: "BOOKED",
        })),
      );
      const items = await client.query(
        "SELECT id FROM booking_items WHERE booking_id=$1",
        [booking.id],
      );
      for (const item of items.rows) {
        await client.query(
          "INSERT INTO issued_tickets (booking_item_id, ticket_code) VALUES ($1,$2) ON CONFLICT (booking_item_id) DO NOTHING",
          [item.id, newTicketCode()],
        );
      }
      return {
        duplicate: false,
        updates,
        refund: null,
        confirmedUserId: booking.user_id,
        bookingId: booking.id,
      };
    }

    // Payment succeeded after the hold expired or was lost. Never steal a seat from a newer reservation.
    await client.query(
      "UPDATE bookings SET status='REFUND_PENDING', updated_at=NOW() WHERE id=$1",
      [booking.id],
    );
    await client.query(
      "UPDATE payments SET status='REFUND_PENDING', updated_at=NOW() WHERE id=$1",
      [payment.id],
    );
    return {
      duplicate: false,
      updates,
      refund: {
        paymentId: payment.id,
        providerPaymentId: payment.provider_payment_id,
        bookingId: booking.id,
      },
    };
  });

  if (result.duplicate) return { processed: false, duplicate: true };
  for (const update of result.updates)
    publishSeatUpdates(update.eventId, [
      { seatId: update.seatId, status: update.status },
    ]);
  if ("confirmedUserId" in result && result.confirmedUserId && result.bookingId) {
    publishUserEvent(result.confirmedUserId, "booking:confirmed", {
      bookingId: result.bookingId,
    });
    await enqueueBookingConfirmationEmail(result.bookingId);
  }
  if (result.refund) await attemptRefund(result.refund);
  return {
    processed: true,
    duplicate: false,
    refundRequired: Boolean(result.refund),
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function enqueueBookingConfirmationEmail(bookingId: string): Promise<void> {
  try {
    const res = await pool.query<{
      user_email: string;
      user_name: string;
      event_name: string;
      starts_at: Date;
      total_amount_minor: number;
      currency: string;
      ticket_codes: string[];
    }>(
      `SELECT u.email AS user_email, u.name AS user_name,
              e.name AS event_name, e.starts_at,
              b.total_amount_minor, b.currency,
              COALESCE(array_agg(it.ticket_code) FILTER (WHERE it.ticket_code IS NOT NULL), '{}') AS ticket_codes
       FROM bookings b
       JOIN users u ON u.id = b.user_id
       JOIN events e ON e.id = b.event_id
       LEFT JOIN booking_items bi ON bi.booking_id = b.id
       LEFT JOIN issued_tickets it ON it.booking_item_id = bi.id
       WHERE b.id = $1
       GROUP BY b.id, u.email, u.name, e.name, e.starts_at`,
      [bookingId],
    );

    const row = res.rows[0];
    if (!row) return;

    const amountFormatted = `${(row.total_amount_minor / 100).toFixed(2)} ${row.currency}`;
    const startsAtIso = new Date(row.starts_at).toISOString();
    const tickets = row.ticket_codes.length > 0 ? row.ticket_codes.join(", ") : "Pending";

    await MailService.getInstance().enqueue({
      idempotencyKey: `booking-confirmation:${bookingId}`,
      category: "BOOKING_CONFIRMATION",
      to: row.user_email,
      subject: `Booking Confirmed: ${row.event_name}`,
      html: `<p>Hi ${escapeHtml(row.user_name)},</p>
<p>Your booking <strong>${escapeHtml(bookingId)}</strong> for <strong>${escapeHtml(row.event_name)}</strong> is confirmed.</p>
<ul>
  <li><strong>Event Date:</strong> ${escapeHtml(startsAtIso)}</li>
  <li><strong>Total Paid:</strong> ${escapeHtml(amountFormatted)}</li>
  <li><strong>Tickets:</strong> ${escapeHtml(tickets)}</li>
</ul>`,
      text: `Hi ${row.user_name},\n\nYour booking ${bookingId} for ${row.event_name} is confirmed.\nEvent Date: ${startsAtIso}\nTotal Paid: ${amountFormatted}\nTickets: ${tickets}\n`,
    });
  } catch (error) {
    logger.error(
      { err: error, bookingId },
      "Failed to enqueue booking confirmation email",
    );
  }
}

async function attemptRefund(refund: {
  paymentId: string;
  providerPaymentId: string;
  bookingId: string;
}) {
  try {
    const refundId = await paymentProvider.refundPayment(
      refund.providerPaymentId,
      `seatflow-refund-${refund.paymentId}`,
    );
    await withTransaction(async (client) => {
      await client.query(
        "UPDATE payments SET status='REFUNDED', provider_refund_id=$2, updated_at=NOW() WHERE id=$1",
        [refund.paymentId, refundId],
      );
      await client.query(
        "UPDATE bookings SET status='REFUNDED', updated_at=NOW() WHERE id=$1 AND status='REFUND_PENDING'",
        [refund.bookingId],
      );
    });
    logger.info(
      { bookingId: refund.bookingId, refundId },
      "Late payment refunded",
    );
  } catch (error) {
    // Keep REFUND_PENDING so an operator or future retry worker can safely reconcile it.
    logger.error(
      { err: error, bookingId: refund.bookingId },
      "Refund could not be completed automatically",
    );
  }
}
