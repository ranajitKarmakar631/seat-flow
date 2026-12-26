import type { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma.js";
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
  const seatCount = await prisma.$transaction(
    async (tx: Prisma.TransactionClient) => {
    const venue = await tx.venue.findUnique({
      where: { id: input.venueId },
      select: { id: true },
    });
    if (!venue) throw notFound("Venue not found");
    const seats = await tx.venueSeat.findMany({
      where: { venueId: input.venueId },
      select: { id: true },
    });
    if (!seats.length) throw conflict("The venue has no seats configured");
    await tx.event.create({
      data: {
        id: eventId,
        name: input.name,
        description: input.description,
        category: input.category,
        performerName: input.performerName ?? null,
        venueId: input.venueId,
        startsAt: new Date(input.startsAt),
        endsAt: input.endsAt ? new Date(input.endsAt) : null,
        currency: input.currency,
        status: "PUBLISHED",
        createdBy,
      },
    });
    await tx.eventSeat.createMany({
      data: seats.map((seat: { id: string }) => ({
        eventId,
        venueSeatId: seat.id,
        priceMinor: BigInt(input.defaultPriceMinor),
      })),
    });
    return seats.length;
  });
  await invalidateCache(REDIS_KEYS.event(eventId));
  return {
    id: eventId,
    seatCount,
  };
}

export async function listEvents(filters: ListEventFilters) {
  const now = new Date();
  const startsAtFilter: { gte: Date; lte?: Date } = { gte: now };
  if (filters.from) {
    const fromDate = new Date(filters.from);
    if (fromDate > now) startsAtFilter.gte = fromDate;
  }
  if (filters.to) {
    startsAtFilter.lte = new Date(filters.to);
  }

  const where = {
    status: "PUBLISHED" as const,
    startsAt: startsAtFilter,
    ...(filters.q
      ? {
          OR: [
            { name: { contains: filters.q, mode: "insensitive" as const } },
            { performerName: { contains: filters.q, mode: "insensitive" as const } },
          ],
        }
      : {}),
    ...(filters.category
      ? { category: { equals: filters.category, mode: "insensitive" as const } }
      : {}),
    ...(filters.city
      ? { venue: { city: { equals: filters.city, mode: "insensitive" as const } } }
      : {}),
  };

  const skip = (filters.page - 1) * filters.limit;
  const [total, events] = await Promise.all([
    prisma.event.count({ where }),
    prisma.event.findMany({
      where,
      include: {
        venue: {
          select: { id: true, name: true, city: true, country: true },
        },
        _count: { select: { eventSeats: true } },
      },
      orderBy: { startsAt: "asc" },
      take: filters.limit,
      skip,
    }),
  ]);

  const eventIds = events.map((event: { id: string }) => event.id);
  const availableCounts = eventIds.length
    ? await prisma.eventSeat.groupBy({
        by: ["eventId"],
        where: {
          eventId: { in: eventIds },
          OR: [
            { status: "AVAILABLE" },
            { status: "HELD", holdExpiresAt: { lte: now } },
          ],
        },
        _count: { _all: true },
      })
    : [];
  const availableByEvent = new Map<string, number>(
    availableCounts.map(
      (row: { eventId: string; _count: { _all: number } }) => [
        row.eventId,
        row._count._all,
      ],
    ),
  );

  return {
    items: events.map(
      (event: {
        id: string;
        name: string;
        description: string;
        category: string;
        performerName: string | null;
        startsAt: Date;
        endsAt: Date | null;
        currency: string;
        venue: {
          id: string;
          name: string;
          city: string;
          country: string;
        };
        _count: { eventSeats: number };
      }) => ({
        id: event.id,
        name: event.name,
        description: event.description,
        category: event.category,
        performer_name: event.performerName,
        starts_at: event.startsAt,
        ends_at: event.endsAt,
        currency: event.currency,
        venue_id: event.venue.id,
        venue_name: event.venue.name,
        city: event.venue.city,
        country: event.venue.country,
        total_seats: event._count.eventSeats,
        available_seats: availableByEvent.get(event.id) ?? 0,
      }),
    ),
    page: filters.page,
    limit: filters.limit,
    total,
  };
}

export async function getEvent(eventId: string) {
  return getOrSetJson(REDIS_KEYS.event(eventId), 60, async () => {
    const event = await prisma.event.findFirst({
      where: { id: eventId, status: "PUBLISHED" },
      include: {
        venue: {
          select: {
            id: true,
            name: true,
            address: true,
            city: true,
            country: true,
          },
        },
      },
    });
    if (!event) throw notFound("Event not found");
    return {
      id: event.id,
      name: event.name,
      description: event.description,
      category: event.category,
      performer_name: event.performerName,
      starts_at: event.startsAt,
      ends_at: event.endsAt,
      currency: event.currency,
      status: event.status,
      venue_id: event.venue.id,
      venue_name: event.venue.name,
      address: event.venue.address,
      city: event.venue.city,
      country: event.venue.country,
    };
  });
}

export async function getEventSeats(eventId: string) {
  const event = await prisma.event.findFirst({
    where: { id: eventId, status: "PUBLISHED" },
    select: { id: true },
  });
  if (!event) throw notFound("Event not found");

  const now = new Date();
  const seats = await prisma.eventSeat.findMany({
    where: { eventId },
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
    orderBy: [
      { venueSeat: { section: "asc" } },
      { venueSeat: { rowLabel: "asc" } },
      { venueSeat: { seatNumber: "asc" } },
    ],
  });

  return seats.map(
    (seat: {
      id: string;
      priceMinor: bigint;
      status: string;
      holdExpiresAt: Date | null;
      venueSeat: {
        section: string;
        rowLabel: string;
        seatNumber: string;
        seatType: string;
      };
    }) => ({
      id: seat.id,
      price_minor: seat.priceMinor.toString(),
      status: seat.status,
      display_status:
        seat.status === "HELD" &&
        seat.holdExpiresAt &&
        seat.holdExpiresAt <= now
          ? "AVAILABLE"
          : seat.status,
      section: seat.venueSeat.section,
      row_label: seat.venueSeat.rowLabel,
      seat_number: seat.venueSeat.seatNumber,
      seat_type: seat.venueSeat.seatType,
      hold_expires_at: seat.holdExpiresAt,
    }),
  );
}
