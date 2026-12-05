import type { Request, Response } from "express";
import type { CreateVenueDto } from "./venue.dto.js";
import * as venueService from "./venue.service.js";

export async function listVenues(_req: Request, res: Response): Promise<void> {
  const data = await venueService.listVenues();
  res.json({ success: true, data });
}

export async function getVenue(req: Request, res: Response): Promise<void> {
  const data = await venueService.getVenue(req.params.venueId as string);
  res.json({ success: true, data });
}

export async function createVenue(req: Request, res: Response): Promise<void> {
  const data = await venueService.createVenue(
    req.body as CreateVenueDto,
    req.user!.id,
  );
  res.status(201).json({ success: true, data });
}
