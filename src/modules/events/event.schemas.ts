import { z } from "zod";

export const createEventSchema = z
  .object({
    name: z.string().trim().min(3).max(220),
    description: z.string().max(10000).default(""),
    category: z.string().trim().min(2).max(80),
    performerName: z.string().trim().max(180).optional(),
    venueId: z.uuid(),
    startsAt: z.iso.datetime(),
    endsAt: z.iso.datetime().optional(),
    currency: z
      .string()
      .regex(/^[A-Za-z]{3}$/)
      .default("INR")
      .transform((v) => v.toUpperCase()),
    defaultPriceMinor: z.number().int().nonnegative().max(100000000),
  })
  .refine(
    (data) => !data.endsAt || new Date(data.endsAt) > new Date(data.startsAt),
    {
      message: "endsAt must be after startsAt",
      path: ["endsAt"],
    },
  );

export const listEventsSchema = z
  .object({
    q: z.string().trim().max(120).optional(),
    category: z.string().trim().max(80).optional(),
    city: z.string().trim().max(100).optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine((v) => !v.from || !v.to || new Date(v.to) >= new Date(v.from), {
    message: "to must be greater than or equal to from",
    path: ["to"],
  });
