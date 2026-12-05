import type { Request, Response, NextFunction } from "express";
import type { ZodSchema } from "zod";
import { validationError } from "./errors.js";

export function validateBody<T>(schema: ZodSchema<T>) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success)
      return next(
        validationError(
          "Request body validation failed",
          parsed.error.flatten(),
        ),
      );
    req.body = parsed.data;
    next();
  };
}

export function validateQuery<T>(schema: ZodSchema<T>) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.query);
    if (!parsed.success)
      return next(
        validationError("Query validation failed", parsed.error.flatten()),
      );
    Object.defineProperty(req, "validatedQuery", {
      value: parsed.data,
      configurable: true,
      enumerable: false,
    });
    next();
  };
}

export function validateUuidParam(paramName: string) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const value = req.params[paramName];
    if (
      typeof value !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value,
      )
    ) {
      return next(
        validationError(`Parameter '${paramName}' must be a valid UUID`),
      );
    }
    next();
  };
}
