import type { Request, Response } from "express";
import { createPaymentIntent as createBookingPaymentIntent } from "../payments/payment.service.js";
import type { CreateHoldDto } from "./booking.dto.js";
import * as bookingService from "./booking.service.js";

export async function createSeatHold(
  req: Request,
  res: Response,
): Promise<void> {
  const idempotencyKey = req.header("Idempotency-Key") ?? "";
  const { eventId, seatIds } = req.body as CreateHoldDto;
  const data = await bookingService.createSeatHold(
    req.user!.id,
    eventId,
    seatIds,
    idempotencyKey,
  );
  res.status(201).json({ success: true, data });
}

export async function listMyBookings(
  req: Request,
  res: Response,
): Promise<void> {
  const rawPage = Number(req.query.page ?? 1);
  const rawLimit = Number(req.query.limit ?? 20);
  const page = Number.isFinite(rawPage) ? Math.max(1, Math.trunc(rawPage)) : 1;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(100, Math.max(1, Math.trunc(rawLimit)))
    : 20;
  const data = await bookingService.listMyBookings(req.user!.id, page, limit);
  res.json({ success: true, data, page, limit });
}

export async function getBooking(req: Request, res: Response): Promise<void> {
  const data = await bookingService.getBooking(
    req.params.bookingId as string,
    req.user!.id,
    req.user!.role === "ADMIN",
  );
  res.json({ success: true, data });
}

export async function createPaymentIntent(
  req: Request,
  res: Response,
): Promise<void> {
  const data = await createBookingPaymentIntent(
    req.params.bookingId as string,
    req.user!.id,
  );
  res.status(201).json({ success: true, data });
}
