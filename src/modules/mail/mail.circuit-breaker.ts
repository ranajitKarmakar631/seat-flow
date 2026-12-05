export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  failureThreshold: number;
  cooldownMs: number;
}

export class CircuitBreaker {
  private state: CircuitState = "CLOSED";
  private consecutiveFailures = 0;
  private openedAt = 0;
  private halfOpenProbeInFlight = false;

  constructor(private readonly options: CircuitBreakerOptions) {}

  getState(now = Date.now()): CircuitState {
    if (
      this.state === "OPEN" &&
      now - this.openedAt >= this.options.cooldownMs
    ) {
      this.state = "HALF_OPEN";
      this.halfOpenProbeInFlight = false;
    }
    return this.state;
  }

  canExecute(now = Date.now()): boolean {
    const current = this.getState(now);
    if (current === "CLOSED") return true;
    if (current === "OPEN") return false;
    if (this.halfOpenProbeInFlight) return false;
    this.halfOpenProbeInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.state = "CLOSED";
    this.consecutiveFailures = 0;
    this.halfOpenProbeInFlight = false;
  }

  recordTransientFailure(now = Date.now()): void {
    this.halfOpenProbeInFlight = false;
    if (this.state === "HALF_OPEN") {
      this.trip(now);
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.options.failureThreshold) {
      this.trip(now);
    }
  }

  private trip(now: number): void {
    this.state = "OPEN";
    this.openedAt = now;
  }
}
