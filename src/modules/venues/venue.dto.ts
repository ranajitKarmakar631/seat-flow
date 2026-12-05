import type { z } from "zod";
import type { createVenueSchema } from "./venue.schemas.js";

export type CreateVenueDto = z.infer<typeof createVenueSchema>;

export interface VenueSummaryDto {
  id: string;
  name: string;
  address: string;
  city: string;
  country: string;
  seat_count: number;
}

export interface VenueSeatDto {
  id: string;
  section: string;
  row_label: string;
  seat_number: string;
  seat_type: string;
}

export interface VenueDetailDto {
  id: string;
  name: string;
  address: string;
  city: string;
  country: string;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  seats: VenueSeatDto[];
}

export interface CreateVenueResponseDto {
  id: string;
  name: string;
  seatCount: number;
}
