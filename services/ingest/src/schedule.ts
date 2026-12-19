const PERIOD_MS = 30_000;
const PHASE_MS = 2_000;

/** The next tick time after `now`: every :00 and :30, plus 2 s (docs/SPEC.md §4.2). */
export function nextTickAt(now: number): number {
  return Math.floor((now - PHASE_MS) / PERIOD_MS) * PERIOD_MS + PERIOD_MS + PHASE_MS;
}
