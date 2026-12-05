import type { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Wraps an Express route handler or controller and forwards both synchronous
 * throws and rejected promises to Express's `next(error)` error middleware.
 */
export function asyncCatch(
  handler: (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => unknown | Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    try {
      Promise.resolve(handler(req, res, next)).catch(next);
    } catch (error) {
      next(error);
    }
  };
}
