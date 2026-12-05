import type { Request, Response } from "express";
import type { CreateEventDto, ListEventsQueryDto } from "./event.dto.js";
import * as eventService from "./event.service.js";

export async function listEvents(req: Request, res: Response): Promise<void> {
  const result = await eventService.listEvents(
    req.validatedQuery as ListEventsQueryDto,
  );
  res.json({ success: true, data: result });
}

export async function getEventSeats(
  req: Request,
  res: Response,
): Promise<void> {
  const data = await eventService.getEventSeats(req.params.eventId as string);
  res.json({ success: true, data });
}

export async function getEvent(req: Request, res: Response): Promise<void> {
  const data = await eventService.getEvent(req.params.eventId as string);
  res.json({ success: true, data });
}

export async function createEvent(req: Request, res: Response): Promise<void> {
  const data = await eventService.createEvent(
    req.body as CreateEventDto,
    req.user!.id,
  );
  res.status(201).json({ success: true, data });
}
