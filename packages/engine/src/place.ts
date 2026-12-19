// Step 4 of the engine (docs/SPEC.md §5.2): where on its segment a train is,
// from the run time and the (smoothed) arrival time at N.

export interface Placement {
  /** 0 at the previous station P, 1 at the next station N. */
  fraction: number;
  /** Whole seconds to N; 0 = due (hold at N), -1 = still held at P. */
  eta: number;
}

/**
 * `fraction = clamp(1 − remaining / runS, 0, 1)`;
 * `eta = remaining > runS ? -1 : max(remaining, 0)`.
 */
export function place(runS: number, etaMs: number, now: number): Placement {
  const remaining = (etaMs - now) / 1000;
  const run = Math.max(runS, 0);
  if (remaining > run) return { fraction: 0, eta: -1 };
  if (remaining <= 0) return { fraction: 1, eta: 0 };
  return { fraction: 1 - remaining / run, eta: Math.round(remaining) };
}
