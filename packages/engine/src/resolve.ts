// Step 3 of the engine (docs/SPEC.md §5.2): which segment P → N a trip is on.
// Patterns are matched on N and the future stops; after a junction, where they
// can't tell the branches apart, tracker memory, the timing, `currentLocation`
// and the direction decide, else the train is marked uncertain.

import { normaliseName } from '@hum/geo';
import { journeyIds, sameStop, type Network } from './network.ts';
import { misfit, patternOffset } from './travel.ts';
import type { Trip } from './trips.ts';

export interface ResolveMemory {
  /** The trip's next station at the last poll. */
  prevN?: number | null;
  /** Its segment P → N at the last poll, when that was not a guess. */
  seg?: number | null;
}

export interface Resolved {
  /** Directed segment P → N, or N → next when `atStart`. */
  seg: number;
  pattern: number;
  /** Position of N in the pattern. */
  at: number;
  /** N, chosen among the next stop's sibling ids. */
  n: number;
  /** N starts the pattern: the train waits there (fraction 0 of N → next). */
  atStart: boolean;
  /** Segment N → the pattern's next station, null where the pattern ends at N. */
  next: number | null;
  /**
   * The timing fits a train running through P (see `fits`). Always true when
   * `atStart`: a departure is judged by how soon it leaves (locate).
   */
  fits: boolean;
  /** The branch before N was a guess (SPEC §5.2 step 3d). */
  uncertain: boolean;
}

/** How much worse than the best-timed candidate (in misfit units) still counts as a tie. */
const TIMING_MARGIN = 0.3;

interface Candidate {
  pattern: number;
  at: number;
  n: number;
  prev: number | null;
  /** Future stops found in order after N. */
  matched: number;
  /** 2 when the pattern ends at the trip's destination, 1 when it passes it, else 0. */
  dest: number;
  /** Mean |ETA gap − scheduled time| to the matched future stops, in tolerances (≤ 1 fits). */
  timing: number;
  night: boolean;
}

function candidates(trip: Trip, net: Network): Candidate[] {
  const first = trip.stops[0];
  if (!first) return [];
  const future = trip.stops.slice(1);
  const out: Candidate[] = [];
  for (const pi of net.linePatterns[trip.line] ?? []) {
    const p = net.patterns[pi];
    if (!p) continue;
    const stations = p.stations;
    for (let at = 0; at < stations.length; at++) {
      const n = stations[at];
      if (n === undefined || !first.stations.includes(n)) continue;
      // Greedy in-order matching finds the most future stops this occurrence explains.
      let j = at;
      let matched = 0;
      let off = 0;
      for (const stop of future) {
        for (let k = j + 1; k < stations.length; k++) {
          if (stop.stations.includes(stations[k] ?? -1)) {
            const t = patternOffset(net, pi, k) - patternOffset(net, pi, at);
            off += misfit((stop.eta - first.eta) / 1000, t);
            matched++;
            j = k;
            break;
          }
        }
      }
      let dest = 0;
      if (trip.dest !== null) {
        if (stations.at(-1) === trip.dest) dest = 2;
        else if (stations.indexOf(trip.dest, at) >= at) dest = 1;
      }
      out.push({
        pattern: pi,
        at,
        n,
        prev: at > 0 ? (stations[at - 1] ?? null) : null,
        matched,
        dest,
        timing: matched === 0 ? 0 : off / matched,
        night: p.night,
      });
    }
  }
  return out;
}

/** Not further off than the tolerance allows (a train can be anywhere along the run). */
function within(gapS: number, t: number): boolean {
  return gapS <= t || misfit(gapS, t) <= 1;
}

/**
 * Whether the listings fit a train that runs P → N on this pattern (always
 * true at the pattern's first station). Before N is due, N must be no further
 * off than the P → N run allows. Once N is due, a train with a physical id is
 * at N's platform. A journey (`journeyIds`) is at N or has left it, so its next
 * stop must be no further off than the run to it, unless N is its destination.
 * A trip that fails is not between P and N now: it is a vehicle's later trip,
 * a departure from an origin the feed doesn't list (tube termini), or a
 * journey that starts at N, listed at a placeholder ETA.
 */
function fits(trip: Trip, net: Network, c: Candidate, now: number): boolean {
  const p = net.patterns[c.pattern];
  const first = trip.stops[0];
  if (!p || !first || c.prev === null) return true;
  const remS = (first.eta - now) / 1000;
  if (remS > 0) return within(remS, net.segments[p.segs[c.at - 1] ?? -1]?.runS ?? 0);
  if (!journeyIds(net, trip.line)) return true;
  if (trip.dest !== null && sameStop(net, c.n, trip.dest)) return true;
  const second = trip.stops[1];
  if (!second) return false;
  for (let k = c.at + 1; k < p.stations.length; k++) {
    if (second.stations.includes(p.stations[k] ?? -1)) {
      const t = patternOffset(net, c.pattern, k) - patternOffset(net, c.pattern, c.at);
      return within((second.eta - now) / 1000, t);
    }
  }
  return false;
}

/** Day patterns first, then file order: the stable default among equals. */
function byDefault(a: Candidate, b: Candidate): number {
  return Number(a.night) - Number(b.night) || a.pattern - b.pattern || a.at - b.at;
}

function mentions(loc: string, name: string): boolean {
  const n = normaliseName(name);
  return n !== '' && ` ${normaliseName(loc)} `.includes(` ${n} `);
}

/** Keep the candidates `keep` accepts, if that leaves exactly one previous station. */
function narrow(top: Candidate[], keep: (c: Candidate) => boolean): Candidate[] | null {
  const left = top.filter(keep);
  return left.length > 0 && new Set(left.map((c) => c.prev)).size === 1 ? left : null;
}

export function resolve(
  trip: Trip,
  net: Network,
  now: number,
  memory: ResolveMemory | null,
): Resolved | null {
  const all = candidates(trip, net);
  if (all.length === 0) return null;
  const best = all.reduce((a, c) =>
    c.matched > a.matched || (c.matched === a.matched && c.dest > a.dest) ? c : a,
  );
  let top = all.filter((c) => c.matched === best.matched && c.dest === best.dest).sort(byDefault);
  // Among equals, keep the occurrences whose timing fits about as well as the
  // best (the right lap of a loop); branches with a common trunk tie exactly.
  const bestTiming = Math.min(...top.map((c) => c.timing));
  top = top.filter((c) => c.timing <= bestTiming + TIMING_MARGIN);

  let chosen: Candidate[] | null = new Set(top.map((c) => c.prev)).size === 1 ? top : null;
  if (!chosen && memory?.prevN != null) {
    const prevN = memory.prevN;
    chosen = narrow(top, (c) => c.prev === prevN);
  }
  if (!chosen && memory?.seg != null) {
    const seg = memory.seg;
    chosen = narrow(top, (c) => net.patterns[c.pattern]?.segs[c.at - 1] === seg);
  }
  // Drop the branches whose timing rules out a train running through them; a
  // train that cannot have come through any of them starts at N.
  if (!chosen) chosen = narrow(top, (c) => c.prev === null || fits(trip, net, c, now));
  if (!chosen && trip.loc !== null) {
    const loc = trip.loc;
    chosen = narrow(top, (c) => c.prev !== null && mentions(loc, net.stations[c.prev]?.name ?? ''));
  }
  if (!chosen && trip.direction !== null) {
    const dir = trip.direction;
    chosen = narrow(top, (c) => net.patterns[c.pattern]?.dir === dir);
  }
  const pick = (chosen ?? top)[0];
  if (!pick) return null;
  const segs = net.patterns[pick.pattern]?.segs ?? [];
  const atStart = pick.prev === null;
  const seg = atStart ? segs[pick.at] : segs[pick.at - 1];
  if (seg === undefined) return null;
  return {
    seg,
    pattern: pick.pattern,
    at: pick.at,
    n: pick.n,
    atStart,
    next: segs[pick.at] ?? null,
    fits: fits(trip, net, pick, now),
    uncertain: chosen === null,
  };
}
