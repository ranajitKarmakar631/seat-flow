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

interface RefreshedSeat {
  id: string;
  status: string;
  priceMinor: bigint;
  venueSeat: {
    section: string;
    rowLabel: string;
    seatNumber: string;
    seatType: string;
  };
}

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

    // Lock the requested event_seats rows in deterministic order to prevent concurrent double-booking.
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT es.id
      FROM event_seats es
      WHERE es.event_id = ${eventId}::uuid
        AND es.id = ANY(${seatIds}::uuid[])
      ORDER BY es.id
      FOR UPDATE OF es
    `;
    if (locked.length !== seatIds.length)
      throw notFound("One or more seats do not belong to this event");

    const now = new Date();
    await tx.eventSeat.updateMany({
      where: {
        eventId,
        id: { in: seatIds },
        status: "HELD",
        holdExpiresAt: { lte: now },
      },
      data: {
        status: "AVAILABLE",
        heldBy: null,
        bookingId: null,
        holdExpiresAt: null,
      },
    });

    const refreshed = await tx.eventSeat.findMany({
      where: {
        eventId,
        id: { in: seatIds },
      },
      include: {
        venueSeat: {
          select: {
            section: true,
            rowLabel: true,
            seatNumber: true,
            seatType: true,
          },
        },
      },
      orderBy: { id: "asc" },
    });

    const unavailable = refreshed.filter(
      (seat: RefreshedSeat) => seat.status !== "AVAILABLE",
    );
    if (unavailable.length)
      throw conflict("One or more selected seats are no longer available", {
        unavailableSeatIds: unavailable.map((s: RefreshedSeat) => s.id),
      });

    const total = sumMinorUnits(
      refreshed.map((seat: RefreshedSeat) => seat.priceMinor),
    );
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
      data: refreshed.map((seat: RefreshedSeat) => ({
        bookingId,
        eventSeatId: seat.id,
        priceMinor: seat.priceMinor,
        seatSnapshot: {
          section: seat.venueSeat.section,
          row: seat.venueSeat.rowLabel,
          seatNumber: seat.venueSeat.seatNumber,
          seatType: seat.venueSeat.seatType,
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
