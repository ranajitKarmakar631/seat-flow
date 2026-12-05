import type { RequestHandler } from "express";

// Express 5 forwards rejected async handlers to the error middleware.
export const asyncRoute = (handler: RequestHandler): RequestHandler => handler;
