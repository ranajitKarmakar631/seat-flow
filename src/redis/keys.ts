export const REDIS_KEYS = {
  event: (eventId: string) => `event:${eventId}`,
  workerRealtimeChannel: "seatflow:worker:realtime",
  mailQueue: "seatflow:mail:queue",
  refreshToken: (tokenHash: string) => `seatflow:auth:refresh:${tokenHash}`,
  passwordResetToken: (tokenHash: string) => `seatflow:auth:reset:${tokenHash}`,
} as const;
