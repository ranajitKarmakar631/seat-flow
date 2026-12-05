import type { z } from "zod";
import type { createEventSchema, listEventsSchema } from "./event.schemas.js";

export type CreateEventDto = z.infer<typeof createEventSchema>;
export type ListEventsQueryDto = z.infer<typeof listEventsSchema>;
export type ListEventFilters = ListEventsQueryDto;
