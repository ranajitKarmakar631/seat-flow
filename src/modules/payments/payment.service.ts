import { Prisma } from "@prisma/client";
import { logger } from "../../config/logger.js";
import { prisma } from "../../db/prisma.js";
import { MailService } from "../mail/mail.service.js";
import { conflict, forbidden, notFound } from "../../shared/errors.js";
import { newTicketCode } from "../../shared/ids.js";
import { publishSeatUpdates, publishUserEvent } from "../../realtime/socket.js";
import { paymentProvider } from "./payment.provider.js";

export async function createPaymentIntent(bookingId: string, userId: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      userId: true,
      status: true,
      totalAmountMinor: true,
      currency: true,
      expiresAt: true,
    },
  });
  if (!booking) throw notFound("Booking not found");
  if (booking.userId !== userId)
    throw forbidden("You cannot pay for this booking");
  if (
    booking.status !== "PENDING_PAYMENT" ||
    booking.expiresAt.getTime() <= Date.now()
  ) {
    throw conflict("This reservation is no longer payable");
  }

  const existing = await prisma.payment.findUnique({
    where: { bookingId },
  });
  if (existing) {
    if (existing.status !== "INITIATED")
      throw conflict("This payment attempt is no longer active");
    if (existing.providerPaymentId && existing.clientSecret)
      return {
        paymentId: existing.id,
        provider: existing.provider,
        providerPaymentId: existing.providerPaymentId,
        clientSecret: existing.clientSecret,
        status: existing.status,
      };
  }

  const amountMinor = Number(booking.totalAmountMinor);
  if (!Number.isSafeInteger(amountMinor))
    throw conflict("Booking amount exceeds supported payment range");
  const intent = await paymentProvider.createPaymentIntent({
    bookingId,
    amountMinor,
    currency: booking.currency,
  });

  let saved;
  try {
    saved = await prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const updated = await tx.payment.updateMany({
          where: { bookingId, status: "INITIATED" },
          data: {
            providerPaymentId: intent.providerPaymentId,
            clientSecret: intent.clientSecret,
          },
        });
        if (updated.count > 0) {
          return tx.payment.findUniqueOrThrow({
            where: { bookingId },
            select: {
              id: true,
              provider: true,
              providerPaymentId: true,
              clientSecret: true,
              status: true,
            },
          });
        }
        return tx.payment.create({
          data: {
            bookingId,
            provider: paymentProvider.name,
            providerPaymentId: intent.providerPaymentId,
            amountMinor: booking.totalAmountMinor,
            currency: booking.currency,
            status: "INITIATED",
            clientSecret: intent.clientSecret,
          },
          select: {
            id: true,
            provider: true,
            providerPaymentId: true,
            clientSecret: true,
            status: true,
          },
        });
      },
    );
  } catch (error) {
    if ((error as { code?: string } | null)?.code === "P2002") {
      saved = await prisma.payment.findUniqueOrThrow({
        where: { bookingId },
        select: {
          id: true,
          provider: true,
          providerPaymentId: true,
          clientSecret: true,
          status: true,
        },
      });
      if (saved.status !== "INITIATED") {
        throw conflict("This payment attempt is no longer active");
      }
    } else {
      throw error;
    }
  }

  return {
    paymentId: saved.id,
    provider: saved.provider,
    providerPaymentId: saved.providerPaymentId,
    clientSecret: saved.clientSecret,
    status: saved.status,
  };
}

export async function ensureMockPaymentOwner(
  paymentIntentId: string,
  userId: string,
) {
  if (paymentProvider.name !== "mock")
    throw conflict(
      "Mock payment completion is disabled when Stripe is configured",
    );
  const payment = await prisma.payment.findFirst({
    where: {
      providerPaymentId: paymentIntentId,
      booking: { userId },
    },
    select: {
      providerPaymentId: true,
      bookingId: true,
    },
  });
  if (!payment || !payment.providerPaymentId)
    throw notFound("Payment intent not found");
  return {
    provider_payment_id: payment.providerPaymentId,
    booking_id: payment.bookingId,
  };
}

export async function processPaymentEvent(input: {
  provider: "mock" | "stripe";
  eventId: string;
  eventType: string;
  providerPaymentId: string;
}) {
  const result = await prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
    const recorded = await tx.webhookEvent.createMany({
      data: [
        {
          provider: input.provider,
          providerEventId: input.eventId,
          eventType: input.eventType,
        },
      ],
      skipDuplicates: true,
    });
    if (!recorded.count)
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

    const paymentRows = await tx.$queryRaw<
      Array<{
        id: string;
        booking_id: string;
        provider_payment_id: string;
      }>
    >`
      SELECT id, booking_id, provider_payment_id
      FROM payments
      WHERE provider = ${input.provider}
        AND provider_payment_id = ${input.providerPaymentId}
      FOR UPDATE
    `;
    if (!paymentRows.length)
      throw notFound("Payment record was not found for this provider event");
    const payment = paymentRows[0]!;

    const bookingRows = await tx.$queryRaw<
      Array<{
        id: string;
        user_id: string;
        status: string;
        expires_at: Date;
      }>
    >`
      SELECT id, user_id, status, expires_at
      FROM bookings
      WHERE id = ${payment.booking_id}::uuid
      FOR UPDATE
    `;
    const booking = bookingRows[0]!;
    const updates: Array<{ eventId: string; seatId: string; status: string }> =
      [];

    if (input.eventType === "payment_intent.payment_failed") {
      if (booking.status === "PENDING_PAYMENT") {
        const heldSeats = await tx.eventSeat.findMany({
          where: { bookingId: booking.id, status: "HELD" },
          select: { id: true, eventId: true },
        });
        await tx.eventSeat.updateMany({
          where: { bookingId: booking.id, status: "HELD" },
          data: {
            status: "AVAILABLE",
            heldBy: null,
            bookingId: null,
            holdExpiresAt: null,
          },
        });
        updates.push(
          ...heldSeats.map((row: { id: string; eventId: string }) => ({
            eventId: row.eventId,
            seatId: row.id,
            status: "AVAILABLE",
          })),
        );
        await tx.booking.update({
          where: { id: booking.id },
          data: { status: "PAYMENT_FAILED" },
        });
      }
      await tx.payment.updateMany({
        where: { id: payment.id, status: "INITIATED" },
        data: { status: "FAILED" },
      });
      return { duplicate: false, updates, refund: null };
    }

    if (booking.status === "CONFIRMED") {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: "SUCCEEDED" },
      });
      return { duplicate: false, updates, refund: null };
    }

    const heldSeats = await tx.$queryRaw<
      Array<{ id: string; event_id: string }>
    >`
      SELECT es.id, es.event_id
      FROM event_seats es
      JOIN booking_items bi ON bi.event_seat_id = es.id
      WHERE bi.booking_id = ${booking.id}::uuid
        AND es.booking_id = ${booking.id}::uuid
        AND es.status = 'HELD'
        AND es.held_by = ${booking.user_id}::uuid
      FOR UPDATE OF es
    `;
    const itemCount = await tx.bookingItem.count({
      where: { bookingId: booking.id },
    });
    const reservationStillValid =
      booking.status === "PENDING_PAYMENT" &&
      new Date(booking.expires_at).getTime() > Date.now() &&
      itemCount > 0 &&
      heldSeats.length === itemCount;

    if (reservationStillValid) {
      await tx.eventSeat.updateMany({
        where: { bookingId: booking.id, status: "HELD" },
        data: {
          status: "BOOKED",
          heldBy: null,
          holdExpiresAt: null,
        },
      });
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          status: "CONFIRMED",
          confirmedAt: new Date(),
        },
      });
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: "SUCCEEDED" },
      });

      const items = await tx.bookingItem.findMany({
        where: { bookingId: booking.id },
        select: {
          id: true,
          eventSeat: { select: { id: true, eventId: true } },
        },
      });
      updates.push(
        ...items.map(
          (item: { id: string; eventSeat: { id: string; eventId: string } }) => ({
            eventId: item.eventSeat.eventId,
            seatId: item.eventSeat.id,
            status: "BOOKED",
          }),
        ),
      );
      await tx.issuedTicket.createMany({
        data: items.map(
          (item: { id: string; eventSeat: { id: string; eventId: string } }) => ({
            bookingItemId: item.id,
            ticketCode: newTicketCode(),
          }),
        ),
        skipDuplicates: true,
      });

      return {
        duplicate: false,
        updates,
        refund: null,
        confirmedUserId: booking.user_id,
        bookingId: booking.id,
      };
    }

    if (
      booking.status === "REFUNDED" ||
      booking.status === "REFUND_PENDING"
    ) {
      return { duplicate: false, updates, refund: null };
    }

    // Payment succeeded after the hold expired or was lost. Never steal a seat from a newer reservation.
    await tx.booking.update({
      where: { id: booking.id },
      data: { status: "REFUND_PENDING" },
    });
    await tx.payment.update({
      where: { id: payment.id },
      data: { status: "REFUND_PENDING" },
    });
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
  if (result.updates.length) {
    const updatesByEvent = new Map<
      string,
      Array<{ seatId: string; status: string }>
    >();
    for (const update of result.updates) {
      const list = updatesByEvent.get(update.eventId) ?? [];
      list.push({ seatId: update.seatId, status: update.status });
      updatesByEvent.set(update.eventId, list);
    }
    for (const [eventId, seats] of updatesByEvent) {
      publishSeatUpdates(eventId, seats);
    }
  }
  if (
    "confirmedUserId" in result &&
    result.confirmedUserId &&
    result.bookingId
  ) {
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
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        user: { select: { email: true, name: true } },
        event: { select: { name: true, startsAt: true } },
        items: {
          include: {
            issuedTicket: { select: { ticketCode: true } },
          },
        },
      },
    });
    if (!booking) return;

    const ticketCodes = booking.items
      .map(
        (item: { issuedTicket: { ticketCode: string } | null }) =>
          item.issuedTicket?.ticketCode,
      )
      .filter((code: string | undefined): code is string => Boolean(code));

    const amountFormatted = `${(Number(booking.totalAmountMinor) / 100).toFixed(2)} ${booking.currency}`;
    const startsAtIso = booking.event.startsAt.toISOString();
    const tickets = ticketCodes.length > 0 ? ticketCodes.join(", ") : "Pending";

    await MailService.getInstance().enqueue({
      idempotencyKey: `booking-confirmation:${bookingId}`,
      category: "BOOKING_CONFIRMATION",
      to: booking.user.email,
      subject: `Booking Confirmed: ${booking.event.name}`,
      html: `<p>Hi ${escapeHtml(booking.user.name)},</p>
<p>Your booking <strong>${escapeHtml(bookingId)}</strong> for <strong>${escapeHtml(booking.event.name)}</strong> is confirmed.</p>
<ul>
  <li><strong>Event Date:</strong> ${escapeHtml(startsAtIso)}</li>
  <li><strong>Total Paid:</strong> ${escapeHtml(amountFormatted)}</li>
  <li><strong>Tickets:</strong> ${escapeHtml(tickets)}</li>
</ul>`,
      text: `Hi ${booking.user.name},\n\nYour booking ${bookingId} for ${booking.event.name} is confirmed.\nEvent Date: ${startsAtIso}\nTotal Paid: ${amountFormatted}\nTickets: ${tickets}\n`,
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
    await prisma.$transaction([
      prisma.payment.update({
        where: { id: refund.paymentId },
        data: { status: "REFUNDED", providerRefundId: refundId },
      }),
      prisma.booking.updateMany({
        where: { id: refund.bookingId, status: "REFUND_PENDING" },
        data: { status: "REFUNDED" },
      }),
    ]);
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
