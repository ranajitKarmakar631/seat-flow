import { z } from "zod";

export const createVenueSchema = z
  .object({
    name: z.string().trim().min(2).max(180),
    address: z.string().trim().min(3).max(500),
    city: z.string().trim().min(2).max(100),
    country: z.string().trim().min(2).max(100),
    seats: z
      .array(
        z.object({
          section: z.string().trim().min(1).max(50),
          rowLabel: z.string().trim().min(1).max(30),
          seatNumber: z.string().trim().min(1).max(30),
          seatType: z.string().trim().min(1).max(40).default("STANDARD"),
        }),
      )
      .min(1)
      .max(5000),
  })
  .refine(
    (value) => {
      const keys = value.seats.map(
        (seat) => `${seat.section}:${seat.rowLabel}:${seat.seatNumber}`,
      );
      return new Set(keys).size === keys.length;
    },
    { message: "Venue seat coordinates must be unique", path: ["seats"] },
  );
