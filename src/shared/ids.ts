import { randomBytes, randomUUID } from "node:crypto";
export const newId = (): string => randomUUID();
export const newTicketCode = (): string =>
  randomBytes(9).toString("hex").toUpperCase();
