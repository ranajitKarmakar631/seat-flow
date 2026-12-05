import type { z } from "zod";
import type { createHoldSchema } from "./booking.schemas.js";

export type CreateHoldDto = z.infer<typeof createHoldSchema>;

export interface ListMyBookingsQueryDto {
  page: number;
  limit: number;
}
