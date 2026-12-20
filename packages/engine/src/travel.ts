// Scheduled travel times between two stations of a line, along its route
// patterns (docs/SPEC.md §5.2 step 2). Cached per network.
//
// A cold lookup must be cheap as well as a repeat one: a poll of a line the
// engine hasn't seen yet asks for thousands of new pairs, and with a scan of
// every pattern per pair that first poll cost ≈ 11 ms on the Central line
// against 1.5 ms once the memo was full (2026-12-20), over the 10 ms CPU limit
// of a Cloudflare invocation (docs/SPEC.md §4.4). So each pattern is indexed by
// station and by stop (sameStop class) once per network.

import type { Network } from './network.ts';

interface PatternIndex {
  /** Cumulative `runS` from the pattern's first station to station k (seconds). */
  cum: readonly number[];
  /** Station → its positions in the pattern, ascending (a loop can revisit one). */
  at: ReadonlyMap<number, readonly number[]>;
  /** Stop (see `stopOf`) → its last position in the pattern. */
  last: ReadonlyMap<string | number, number>;
}

/** One way from a to b: pattern `pi`, from its position i to the first b after it, j. */
interface Way {
  pi: number;
  j: number;
  leg: Leg;
}

/** Every way from station a to station b on one line, and their legs without a destination. */
interface Pair {
  ways: readonly Way[];
  all: readonly Leg[];
}

interface PatternTimes {
  patterns: readonly PatternIndex[];
  /** Per line: `a * stations + b` → the pair, when some pattern runs from a to b. */
  pairs: readonly ReadonlyMap<number, Pair>[];
  /**
   * Per line: `memoKey(a, b, dest)` → the ways from a to b towards dest. Per line
   * so that the key stays a small integer (509² × 510 < 2^30), which a Map hashes
   * fastest.
   */
  memo: Map<number, readonly Leg[]>[];
  /** Per line: `memoKey(a, dest, 0)` → whether some pattern reaches dest from a. */
  reach: Map<number, boolean>[];
}

/** Most pairs have no way at all: one shared empty answer. */
const NONE: readonly Leg[] = Object.freeze([]);

const cache = new WeakMap<Network, PatternTimes>();

/** Same value for two stations exactly when `sameStop` holds: the hub id, else the station. */
function stopOf(net: Network, s: number): string | number {
  return net.stations[s]?.parent ?? s;
}

/** Without duplicates (same time, hops and start), by hops then time. */
function distinct(legs: Iterable<Leg>): Leg[] {
  const out: Leg[] = [];
  for (const leg of legs)
    if (!out.some((o) => o.t === leg.t && o.hops === leg.hops && o.fromStart === leg.fromStart))
      out.push(leg);
  return out.sort((x, y) => x.hops - y.hops || x.t - y.t);
}

function index(net: Network): PatternTimes {
  const n = net.stations.length;
  const patterns = net.patterns.map((p): PatternIndex => {
    const cum = [0];
    let sum = 0;
    for (const seg of p.segs) {
      sum += net.segments[seg]?.runS ?? 0;
      cum.push(sum);
    }
    const at = new Map<number, number[]>();
    const last = new Map<string | number, number>();
    p.stations.forEach((s, k) => {
      const list = at.get(s);
      if (list) list.push(k);
      else at.set(s, [k]);
      last.set(stopOf(net, s), k);
    });
    return { cum, at, last };
  });
  const pairs = net.linePatterns.map((pis) => {
    const ways = new Map<number, Way[]>();
    for (const pi of pis) {
      const stations = net.patterns[pi]?.stations ?? [];
      const cum = patterns[pi]?.cum ?? [];
      stations.forEach((a, i) => {
        const done = new Set<number>();
        for (let j = i + 1; j < stations.length; j++) {
          const b = stations[j] ?? -1;
          if (done.has(b)) continue;
          done.add(b);
          const leg = { t: (cum[j] ?? 0) - (cum[i] ?? 0), hops: j - i, fromStart: i === 0 };
          const key = a * n + b;
          const list = ways.get(key);
          if (list) list.push({ pi, j, leg });
          else ways.set(key, [{ pi, j, leg }]);
        }
      });
    }
    return new Map(
      [...ways].map(([key, list]): [number, Pair] => [
        key,
        { ways: list, all: distinct(list.map((w) => w.leg)) },
      ]),
    );
  });
  return {
    patterns,
    pairs,
    memo: net.lines.map(() => new Map<number, readonly Leg[]>()),
    reach: net.lines.map(() => new Map<number, boolean>()),
  };
}

function times(net: Network): PatternTimes {
  let t = cache.get(net);
  if (!t) {
    t = index(net);
    cache.set(net, t);
  }
  return t;
}

/**
 * Build the travel-time index now rather than on the first poll (a Worker does
 * this at module load, whose CPU limit is separate from a request's).
 */
export function prepareTravel(net: Network): void {
  times(net);
}

/** A small integer per (a, b, dest) of one line. */
function memoKey(net: Network, a: number, b: number, dest: number | null): number {
  const n = net.stations.length;
  return (a * n + b) * (n + 1) + (dest ?? n);
}

/** A way from one station to another along a pattern. */
export interface Leg {
  /** Scheduled seconds. */
  t: number;
  /** Segments travelled (1 = adjacent stations). */
  hops: number;
  /** `a` is the pattern's first station: the train may lay over there first. */
  fromStart: boolean;
}

/** Whether some pattern of the line reaches `dest` (or a sibling stop) from `a`. */
function reaches(net: Network, t: PatternTimes, line: number, a: number, dest: number): boolean {
  const memo = t.reach[line];
  const key = memoKey(net, a, dest, 0);
  const hit = memo?.get(key);
  if (hit !== undefined) return hit;
  const stop = stopOf(net, dest);
  const out = (net.linePatterns[line] ?? []).some((pi) => {
    const p = t.patterns[pi];
    const i = p?.at.get(a)?.[0];
    return i !== undefined && (p?.last.get(stop) ?? -1) >= i;
  });
  memo?.set(key, out);
  return out;
}

/**
 * Ways from station `a` to station `b` on the line, one per pattern where `b`
 * follows `a` (the first `b` after each `a`), duplicates removed. With `dest`,
 * only patterns that reach the destination (or a sibling stop) at or after `b`:
 * a train never heads away from where it's going. A destination no pattern
 * reaches from `a` is ignored (✅ Northern line trains reversing at Battersea
 * Power Station show Mill Hill East, 2026-12-19). Empty when no pattern runs
 * from `a` to `b`, including `a === b` unless a pattern revisits it.
 */
export function legs(
  net: Network,
  line: number,
  a: number,
  b: number,
  dest: number | null = null,
): readonly Leg[] {
  const t = times(net);
  const pair = t.pairs[line]?.get(a * net.stations.length + b);
  if (!pair) return NONE;
  if (dest === null) return pair.all;
  const memo = t.memo[line];
  const key = memoKey(net, a, b, dest);
  const hit = memo?.get(key);
  if (hit) return hit;
  if (!reaches(net, t, line, a, dest)) {
    memo?.set(key, pair.all);
    return pair.all;
  }
  const to = stopOf(net, dest);
  const out = pair.ways.filter((w) => (t.patterns[w.pi]?.last.get(to) ?? -1) >= w.j);
  const legs = out.length > 0 ? distinct(out.map((w) => w.leg)) : NONE;
  memo?.set(key, legs);
  return legs;
}

/**
 * How badly an observed ETA gap fits a scheduled travel time `t` (both in
 * seconds), in units of the tolerance: ≤ 1 fits one train. The tolerance is
 * asymmetric, `0.2·t − 60 ≤ gap ≤ 2·t + 120`: `runS` is distance-based and TfL's
 * gaps run longer (gap − t: p5 −73 s, median +18 s, p95 +103 s on 3,179 pairs,
 * 2026-12-19), while far-ahead predictions are coarse (often a flat 60 s per
 * stop, East Finchley → Finchley Central at 59 s against 268 s scheduled).
 * `extraS` widens the upper side (a layover at the origin, a terminating listing).
 */
export function misfit(gapS: number, t: number, extraS = 0): number {
  return gapS < t ? (t - gapS) / (0.8 * t + 60) : (gapS - t) / (t + 120 + extraS);
}

/** Seconds from the start of pattern `pi` to its station at position `k`. */
export function patternOffset(net: Network, pi: number, k: number): number {
  return times(net).patterns[pi]?.cum[k] ?? 0;
}
