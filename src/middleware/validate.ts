import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { ZodSchema } from "zod";
import { validationError } from "../shared/errors.js";
export {
  validateBody,
  validateQuery,
  validateUuidParam,
} from "../shared/validation.js";

export interface ValidationSchemas {
  body?: ZodSchema;
  query?: ZodSchema;
  params?: ZodSchema;
}

/**
 * Validates `req.body`, `req.query`, and/or `req.params` against the provided
 * Zod schemas, forwarding a 422 `validationError` on the first failure.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (schemas.params) {
      const parsed = schemas.params.safeParse(req.params);
      if (!parsed.success) {
        return next(
          validationError(
            "Route parameter validation failed",
            parsed.error.flatten(),
          ),
        );
      }
      req.params = parsed.data as Request["params"];
    }

    if (schemas.query) {
      const parsed = schemas.query.safeParse(req.query);
      if (!parsed.success) {
        return next(
          validationError("Query validation failed", parsed.error.flatten()),
        );
      }
      Object.defineProperty(req, "validatedQuery", {
        value: parsed.data,
        configurable: true,
        enumerable: false,
      });
    }

    if (schemas.body) {
      const parsed = schemas.body.safeParse(req.body);
      if (!parsed.success) {
        return next(
          validationError(
            "Request body validation failed",
            parsed.error.flatten(),
          ),
        );
      }
      req.body = parsed.data;
    }

    next();
  };
}
