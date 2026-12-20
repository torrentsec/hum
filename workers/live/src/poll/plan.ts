// The pure parts of polling inside the Durable Object (docs/SPEC.md §4.4):
// the CPU budget per invocation, packing lines into slices, empty-line backoff
// and when each slice runs. No I/O, no clock.

/** One window per 30 s slot, as the home server ticked (§4.2), so clients see the same `seq`. */
export const WINDOW_MS = 30_000;
/** Slices run from this far into the window… */
export const FIRST_SLICE_MS = 2_000;
/** …to this far. */
export const LAST_SLICE_MS = 26_000;
/** The merge and broadcast. */
export const MERGE_MS = 28_000;

/**
 * Estimated CPU per invocation (µs on Cloudflare; a line's estimate is its
 * predictions × its cost per prediction, see poller.ts). The floor puts nearly
 * every line in a slice of its own. The ceiling: slices took their estimate
 * plus up to 3 ms for 95 % and 6 ms for 99 % of them (garbage collection;
 * 742 slices, 2026-12-20), so 4 ms of estimate keeps ≈ 99 % under the 10 ms.
 */
export const FLOOR = 1_000;
export const CEILING = 4_000;
const STEP = 500;
const START_THRESHOLD = 3_000;

export interface Budget {
  budget: number;
  /** Slow start doubles the budget up to here, then it grows by STEP per clean window. */
  ssthresh: number;
  /** Failed invocations since the poller started. */
  failures: number;
}

export function initialBudget(): Budget {
  return { budget: FLOOR, ssthresh: START_THRESHOLD, failures: 0 };
}

/** After a window with no failed invocation (TCP's slow start, then additive increase). */
export function grow(b: Budget): Budget {
  const next = b.budget < b.ssthresh ? Math.min(b.budget * 2, b.ssthresh) : b.budget + STEP;
  return { ...b, budget: Math.min(next, CEILING) };
}

/** After an invocation that failed (threw or ran out of CPU): halve the threshold, restart low. */
export function shrink(b: Budget): Budget {
  return {
    budget: FLOOR,
    ssthresh: Math.max(FLOOR, Math.floor(b.budget / 2)),
    failures: b.failures + 1,
  };
}

/**
 * How many alarms a line runs in, from its estimate as a slice of its own (µs):
 * one up to the ceiling; above it two (fetch, parse and normalise | trips and
 * update), and three above twice the ceiling (fetch… | trips | update).
 */
export function parts(estimate: number): 1 | 2 | 3 {
  if (estimate <= CEILING) return 1;
  return estimate <= 2 * CEILING ? 2 : 3;
}

/**
 * At most this many lines a slice: each is a request, retried up to twice, and
 * an invocation may make 50 subrequests.
 */
export const MAX_LINES = 12;

/**
 * Lines into slices, first-fit decreasing: heaviest line first, each into the
 * first slice it fits under the budget. A line heavier than the budget gets a
 * slice of its own (a line is one request and cannot be split).
 */
export function pack(
  lines: readonly { line: number; weight: number }[],
  budget: number,
  maxLines = MAX_LINES,
): number[][] {
  const sorted = [...lines].sort((a, b) => b.weight - a.weight || a.line - b.line);
  const slices: { lines: number[]; load: number }[] = [];
  for (const { line, weight } of sorted) {
    const fit = slices.find((s) => s.load + weight <= budget && s.lines.length < maxLines);
    if (fit) {
      fit.lines.push(line);
      fit.load += weight;
    } else {
      slices.push({ lines: [line], load: weight });
    }
  }
  return slices.map((s) => s.lines);
}

/**
 * Adds `n` small items of `weight` (crowding requests, §13.2) to `slices`:
 * first into the room the lines' slices leave under the budget, then at most
 * one slice of their own, so they cost at most one alarm a window however low
 * the budget. Items that do not fit wait for the next window.
 */
export function topUp(
  slices: readonly (readonly number[])[],
  loads: readonly number[],
  n: number,
  weight: number,
  budget: number,
  item: number,
  maxLines = MAX_LINES,
): number[][] {
  const out = slices.map((s) => [...s]);
  let left = n;
  out.forEach((s, i) => {
    let load = loads[i] ?? 0;
    while (left > 0 && s.length < maxLines && load + weight <= budget) {
      s.push(item);
      load += weight;
      left--;
    }
  });
  const own = Math.min(left, maxLines, Math.max(1, Math.floor(budget / weight)));
  if (own > 0) out.push(Array.from({ length: own }, () => item));
  return out;
}

export interface LineState {
  /** Predictions at its last poll that returned any (a prior until then). */
  weight: number;
  /** Polls in a row with no predictions and no trains. */
  empty: number;
  /** The window it is next due in. */
  next: number;
  /** The window of its last poll that TfL answered (-1: none yet). */
  ok: number;
}

/** The longest a line with nothing on it goes unpolled: 16 windows, 8 minutes. */
const MAX_BACKOFF = 16;

/**
 * A line's state after a poll in `window` that returned `rows` predictions,
 * leaving `trains` trains on it. An empty line without trains backs off
 * exponentially (night: closed lines); anything on it brings it back every window.
 */
export function afterPoll(s: LineState, rows: number, trains: number, window: number): LineState {
  if (rows === 0 && trains === 0) {
    const empty = s.empty + 1;
    return {
      weight: s.weight,
      empty,
      next: window + Math.min(MAX_BACKOFF, 2 ** empty),
      ok: window,
    };
  }
  return { weight: rows > 0 ? rows : s.weight, empty: 0, next: window + 1, ok: window };
}

/** A line's state after TfL did not answer for it in `window`: try again next window. */
export function afterFailure(s: LineState, window: number): LineState {
  return { ...s, next: window + 1 };
}

/**
 * Whether a line that failed in `window` keeps its trains as they are (it
 * answered the window before), rather than updating them with no trips: a
 * failed fetch is no evidence that a train left (§4.4, rate limits).
 */
export function coasts(s: LineState, window: number): boolean {
  return s.ok >= window - 1;
}

/**
 * When `k` slices of the window starting at `start` run: evenly from 2 s to
 * 26 s into it, or from `now` when the window is already under way, and always
 * before the merge.
 */
export function sliceTimes(start: number, now: number, k: number): number[] {
  if (k <= 0) return [];
  const from = Math.max(now, start + FIRST_SLICE_MS);
  let to = start + LAST_SLICE_MS;
  if (to < from) to = Math.min(from + (k - 1) * 200, start + MERGE_MS - 100);
  if (k === 1) return [from];
  return Array.from({ length: k }, (_, i) => Math.round(from + ((to - from) * i) / (k - 1)));
}
