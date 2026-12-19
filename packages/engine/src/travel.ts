// Scheduled travel times between two stations of a line, along its route
// patterns (docs/SPEC.md §5.2 step 2). Cached per network.

import { sameStop, type Network } from './network.ts';

interface PatternTimes {
  /** Per pattern: cumulative `runS` from its first station to station k (seconds). */
  cum: readonly (readonly number[])[];
  /** `${line}:${a}>${b}` → the ways from a to b. */
  memo: Map<string, readonly Leg[]>;
}

const cache = new WeakMap<Network, PatternTimes>();

function times(net: Network): PatternTimes {
  let t = cache.get(net);
  if (!t) {
    const cum = net.patterns.map((p) => {
      const out = [0];
      let sum = 0;
      for (const seg of p.segs) {
        sum += net.segments[seg]?.runS ?? 0;
        out.push(sum);
      }
      return out;
    });
    t = { cum, memo: new Map() };
    cache.set(net, t);
  }
  return t;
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
function reaches(net: Network, line: number, a: number, dest: number): boolean {
  return (net.linePatterns[line] ?? []).some((pi) => {
    const stations = net.patterns[pi]?.stations ?? [];
    const i = stations.indexOf(a);
    return i >= 0 && stations.slice(i).some((s) => sameStop(net, s, dest));
  });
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
  const key = `${String(line)}:${String(a)}>${String(b)}:${String(dest)}`;
  const hit = t.memo.get(key);
  if (hit) return hit;
  const found = new Map<string, Leg>();
  const to = dest !== null && reaches(net, line, a, dest) ? dest : null;
  for (const pi of net.linePatterns[line] ?? []) {
    const stations = net.patterns[pi]?.stations ?? [];
    const cum = t.cum[pi] ?? [];
    for (let i = 0; i < stations.length; i++) {
      if (stations[i] !== a) continue;
      const j = stations.indexOf(b, i + 1);
      if (j <= i) continue;
      if (to !== null && !stations.slice(j).some((s) => sameStop(net, s, to))) continue;
      const leg = { t: (cum[j] ?? 0) - (cum[i] ?? 0), hops: j - i, fromStart: i === 0 };
      found.set(`${String(leg.t)}/${String(leg.hops)}/${String(leg.fromStart)}`, leg);
    }
  }
  const out = [...found.values()].sort((x, y) => x.hops - y.hops || x.t - y.t);
  t.memo.set(key, out);
  return out;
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
  return times(net).cum[pi]?.[k] ?? 0;
}
