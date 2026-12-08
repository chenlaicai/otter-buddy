export const WAIT_SECONDS_MIN = 5;
export const WAIT_SECONDS_MAX = 600;
export const WAIT_SECONDS_MAX_WITH_UNTIL = 560;

export function isWaitDuration(seconds: unknown): seconds is number {
  return typeof seconds === "number" && Number.isFinite(seconds)
    && seconds >= WAIT_SECONDS_MIN && seconds <= WAIT_SECONDS_MAX;
}

/** A blank until is a timer; an unvalidated non-string is not a valid timer. */
export function isTimerWait(until: unknown): boolean {
  return until === undefined || (typeof until === "string" && until.trim() === "");
}
