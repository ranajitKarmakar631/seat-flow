import { z } from "zod";

export const createHoldSchema = z
  .object({
    eventId: z.uuid(),
    seatIds: z.array(z.uuid()).min(1).max(8),
  })
  .refine((value) => new Set(value.seatIds).size === value.seatIds.length, {
    message: "seatIds must not contain duplicates",
    path: ["seatIds"],
  });
