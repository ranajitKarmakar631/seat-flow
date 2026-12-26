import type { Prisma } from "@prisma/client";
import { prisma } from "../../db/prisma.js";
import { notFound } from "../../shared/errors.js";
import { newId } from "../../shared/ids.js";
import type {
  CreateVenueDto,
  CreateVenueResponseDto,
  VenueDetailDto,
  VenueSummaryDto,
} from "./venue.dto.js";

export async function listVenues(): Promise<VenueSummaryDto[]> {
  const venues = await prisma.venue.findMany({
    select: {
      id: true,
      name: true,
      address: true,
      city: true,
      country: true,
      _count: { select: { venueSeats: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return venues.map(
    (venue: {
      id: string;
      name: string;
      address: string;
      city: string;
      country: string;
      _count: { venueSeats: number };
    }) => ({
      id: venue.id,
      name: venue.name,
      address: venue.address,
      city: venue.city,
      country: venue.country,
      seat_count: venue._count.venueSeats,
    }),
  );
}

export async function getVenue(venueId: string): Promise<VenueDetailDto> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    include: {
      venueSeats: {
        select: {
          id: true,
          section: true,
          rowLabel: true,
          seatNumber: true,
          seatType: true,
        },
        orderBy: [
          { section: "asc" },
          { rowLabel: "asc" },
          { seatNumber: "asc" },
        ],
      },
    },
  });
  if (!venue) throw notFound("Venue not found");
  return {
    id: venue.id,
    name: venue.name,
    address: venue.address,
    city: venue.city,
    country: venue.country,
    created_by: venue.createdBy,
    created_at: venue.createdAt,
    updated_at: venue.createdAt,
    seats: venue.venueSeats.map(
      (seat: {
        id: string;
        section: string;
        rowLabel: string;
        seatNumber: string;
        seatType: string;
      }) => ({
        id: seat.id,
        section: seat.section,
        row_label: seat.rowLabel,
        seat_number: seat.seatNumber,
        seat_type: seat.seatType,
      }),
    ),
  };
}

export async function createVenue(
  input: CreateVenueDto,
  createdBy: string,
): Promise<CreateVenueResponseDto> {
  const { name, address, city, country, seats } = input;
  const venueId = newId();
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await tx.venue.create({
      data: {
        id: venueId,
        name,
        address,
        city,
        country,
        createdBy,
      },
    });
    await tx.venueSeat.createMany({
      data: seats.map((seat) => ({
        venueId,
        section: seat.section,
        rowLabel: seat.rowLabel,
        seatNumber: seat.seatNumber,
        seatType: seat.seatType,
      })),
    });
  });
  return { id: venueId, name, seatCount: seats.length };
}
