import type { Prisma } from "@prisma/client";
import { env } from "../../config/env.js";
import { prisma } from "../../db/prisma.js";
import {
  badRequest,
  conflict,
  notFound,
  forbidden,
} from "../../shared/errors.js";
import { newId } from "../../shared/ids.js";
import { publishSeatUpdates } from "../../realtime/socket.js";
import { sumMinorUnits } from "../../shared/money.js";

function serializeBookingRecord(booking: {
  id: string;
  userId: string;
  eventId: string;
  status: string;
  totalAmountMinor: bigint;
  currency: string;
  expiresAt: Date;
  createdAt: Date;
}) {
  return {
    id: booking.id,
    user_id: booking.userId,
    event_id: booking.eventId,
    status: booking.status,
    total_amount_minor: booking.totalAmountMinor.toString(),
    currency: booking.currency,
    expires_at: booking.expiresAt,
    created_at: booking.createdAt,
  };
}

export async function createSeatHold(
  userId: string,
  eventId: string,
  seatIds: string[],
  idempotencyKey: string,
) {
  if (!idempotencyKey || idempotencyKey.length > 150)
    throw badRequest("A valid Idempotency-Key header is required");
  if (!seatIds.length)
    throw badRequest("At least one seat ID is required");
  if (new Set(seatIds).size !== seatIds.length)
    throw conflict("Duplicate seat IDs are not allowed");

  const outcome = await prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${userId}:${idempotencyKey}`}))`;

    const previous = await tx.booking.findUnique({
      where: {
        userId_idempotencyKey: { userId, idempotencyKey },
      },
    });
    if (previous) {
      if (previous.eventId !== eventId) {
        throw conflict(
          "Idempotency-Key was already used for a different event",
        );
      }
      return {
        booking: serializeBookingRecord(previous),
        created: false as const,
      };
    }

    const event = await tx.event.findFirst({
      where: {
        id: eventId,
        status: "PUBLISHED",
        startsAt: { gt: new Date() },
      },
      select: { id: true, currency: true },
    });
    if (!event) throw notFound("Published upcoming event not found");

    const now = new Date();
    // Lock requested event_seats rows in deterministic order and load pricing + venue seat metadata in one query.
    const locked = await tx.$queryRaw<
      Array<{
        id: string;
        status: string;
        price_minor: bigint;
        hold_expires_at: Date | null;
        section: string;
        row_label: string;
        seat_number: string;
        seat_type: string;
      }>
    >`
      SELECT
        es.id,
        es.status,
        es.price_minor,
        es.hold_expires_at,
        vs.section,
        vs.row_label,
        vs.seat_number,
        vs.seat_type
      FROM event_seats es
      JOIN venue_seats vs ON vs.id = es.venue_seat_id
      WHERE es.event_id = ${eventId}::uuid
        AND es.id = ANY(${seatIds}::uuid[])
      ORDER BY es.id
      FOR UPDATE OF es
    `;
    if (locked.length !== seatIds.length)
      throw notFound("One or more seats do not belong to this event");

    const unavailable = locked.filter(
      (seat) =>
        !(
          seat.status === "AVAILABLE" ||
          (seat.status === "HELD" &&
            seat.hold_expires_at !== null &&
            seat.hold_expires_at <= now)
        ),
    );
    if (unavailable.length)
      throw conflict("One or more selected seats are no longer available", {
        unavailableSeatIds: unavailable.map((s) => s.id),
      });

    const total = sumMinorUnits(locked.map((seat) => seat.price_minor));
    if (total > BigInt(Number.MAX_SAFE_INTEGER))
      throw conflict("Booking total exceeds supported amount range");

    const bookingId = newId();
    const expiresAt = new Date(Date.now() + env.HOLD_DURATION_SECONDS * 1000);

    const created = await tx.booking.create({
      data: {
        id: bookingId,
        userId,
        eventId,
        status: "PENDING_PAYMENT",
        totalAmountMinor: total,
        currency: event.currency,
        idempotencyKey,
        expiresAt,
      },
    });

    await tx.eventSeat.updateMany({
      where: { id: { in: seatIds } },
      data: {
        status: "HELD",
        heldBy: userId,
        bookingId,
        holdExpiresAt: expiresAt,
      },
    });

    await tx.bookingItem.createMany({
      data: locked.map((seat) => ({
        bookingId,
        eventSeatId: seat.id,
        priceMinor: seat.price_minor,
        seatSnapshot: {
          section: seat.section,
          row: seat.row_label,
          seatNumber: seat.seat_number,
          seatType: seat.seat_type,
        },
      })),
    });

    return {
      booking: serializeBookingRecord(created),
      created: true as const,
    };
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
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: {
      event: {
        select: { name: true, startsAt: true },
      },
      items: {
        include: {
          eventSeat: { select: { id: true } },
          issuedTicket: { select: { ticketCode: true } },
        },
      },
    },
  });
  if (!booking) throw notFound("Booking not found");
  if (!isAdmin && booking.userId !== requesterId)
    throw forbidden("You cannot access this booking");

  return {
    id: booking.id,
    user_id: booking.userId,
    event_id: booking.eventId,
    status: booking.status,
    total_amount_minor: booking.totalAmountMinor.toString(),
    currency: booking.currency,
    expires_at: booking.expiresAt,
    confirmed_at: booking.confirmedAt,
    created_at: booking.createdAt,
    event_name: booking.event.name,
    starts_at: booking.event.startsAt,
    items: booking.items.map(
      (item: {
        id: string;
        priceMinor: bigint;
        seatSnapshot: unknown;
        eventSeat: { id: string };
        issuedTicket: { ticketCode: string } | null;
      }) => ({
        bookingItemId: item.id,
        seatId: item.eventSeat.id,
        priceMinor: item.priceMinor.toString(),
        seat: item.seatSnapshot,
        ticketCode: item.issuedTicket?.ticketCode ?? null,
      }),
    ),
  };
}

export async function listMyBookings(
  userId: string,
  page: number,
  limit: number,
) {
  const skip = (page - 1) * limit;
  const bookings = await prisma.booking.findMany({
    where: { userId },
    include: {
      event: { select: { name: true, startsAt: true } },
      _count: { select: { items: true } },
    },
    orderBy: { createdAt: "desc" },
    take: limit,
    skip,
  });

  return bookings.map(
    (booking: {
      id: string;
      eventId: string;
      status: string;
      totalAmountMinor: bigint;
      currency: string;
      expiresAt: Date;
      createdAt: Date;
      event: { name: string; startsAt: Date };
      _count: { items: number };
    }) => ({
      id: booking.id,
      event_id: booking.eventId,
      status: booking.status,
      total_amount_minor: booking.totalAmountMinor.toString(),
      currency: booking.currency,
      expires_at: booking.expiresAt,
      created_at: booking.createdAt,
      event_name: booking.event.name,
      starts_at: booking.event.startsAt,
      seat_count: booking._count.items,
    }),
  );
}

// Keep the transaction client argument explicit in future booking workflows that need to share a larger transaction.
export async function lockBooking(
  tx: Prisma.TransactionClient,
  bookingId: string,
) {
  const rows = await tx.$queryRaw<Array<Record<string, unknown>>>`
    SELECT * FROM bookings WHERE id = ${bookingId}::uuid FOR UPDATE
  `;
  if (!rows.length) throw notFound("Booking not found");
  return rows[0]!;
}
