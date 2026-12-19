// Steps 3 and 4 of the engine for one poll (docs/SPEC.md §5.2): each trip's
// segment and position, without smoothing or memory of its own. The tracker
// (step 5) supplies memory, smooths ETAs and holds trains at termini.

import { journeyIds, type Network } from './network.ts';
import { place } from './place.ts';
import { resolve, type ResolveMemory } from './resolve.ts';
import { legs } from './travel.ts';
import type { Trip } from './trips.ts';

export interface Located {
  trip: Trip;
  seg: number;
  /** 0 at the segment's `from`, 1 at its `to`. */
  fraction: number;
  /** Whole seconds to the segment's `to`; 0 = due, -1 = held at `from`. */
  eta: number;
  /**
   * When the train reaches the segment's `to` by the listings, epoch ms (the
   * tracker smooths it); null while it waits at a first station with its
   * departure unknown.
   */
  arrive: number | null;
  /** The trip's first listed station N, chosen among sibling ids. */
  n: number;
  uncertain: boolean;
  /**
   * The train is at N or has left it (seg is N → next, timed by the departure
   * from N); otherwise it is approaching N (seg is P → N).
   */
  leaving: boolean;
  /** N is the first station of the train's pattern. */
  atStart: boolean;
}

export interface Locations {
  placed: Located[];
  /**
   * Listed but not on the map: a departure from a first station more than
   * DEPART_SOON_MS away, or a trip whose timing rules out a train between its
   * last and next stations now (a vehicle's later trip, or a train waiting at
   * an origin the feed doesn't list).
   */
  pending: Trip[];
  /** No pattern of the line explains the trip. */
  unresolved: Trip[];
}

/**
 * A train at its pattern's first station is shown only this close to leaving:
 * the feed lists departures up to 30 min ahead (Overground and Elizabeth line
 * journeys, DLR from Tower Gateway), and a train already there is the arriving
 * one, which the tracker holds at the platform (SPEC §5.2 step 5).
 */
const DEPART_SOON_MS = 90_000;

/**
 * When a train at N leaves for the trip's second stop, epoch ms, or null when
 * only N is listed: the second stop's ETA less the scheduled time to it.
 * N's own ETA can't tell: the Overground and Elizabeth line list a journey's
 * origin at a placeholder ≈ 50 s in the past however far off the departure is,
 * and keep listing stations a train has left (2026-12-19).
 */
function departure(trip: Trip, net: Network, n: number): number | null {
  const second = trip.stops[1];
  if (!second) return null;
  let t = Infinity;
  for (const to of second.stations) {
    for (const leg of legs(net, trip.line, n, to, trip.dest)) t = Math.min(t, leg.t);
  }
  return t === Infinity ? second.eta : second.eta - t * 1000;
}

export function locate(
  trips: readonly Trip[],
  net: Network,
  now: number,
  memory: ((key: string) => ResolveMemory | null) | null,
): Locations {
  const out: Locations = { placed: [], pending: [], unresolved: [] };
  for (const trip of trips) {
    const first = trip.stops[0];
    const r = first ? resolve(trip, net, now, memory?.(trip.key) ?? null) : null;
    const segment = r ? net.segments[r.seg] : undefined;
    if (!first || !r || !segment) {
      out.unresolved.push(trip);
      continue;
    }
    const base = { trip, n: r.n, uncertain: r.uncertain, atStart: r.atStart };
    if (!r.fits) {
      out.pending.push(trip);
      continue;
    }
    if (!r.atStart && first.eta > now) {
      // Approaching N.
      out.placed.push({
        ...base,
        seg: r.seg,
        ...place(segment.runS, first.eta, now),
        arrive: first.eta,
        leaving: false,
      });
      continue;
    }
    // At N, about to leave it, or gone. On the tube a due N is a train at the
    // platform; a journey's origin may be a placeholder (`journeyIds`).
    const journey = journeyIds(net, trip.line);
    const dep = departure(trip, net, r.n);
    const next = r.next;
    const onward = next === null ? undefined : net.segments[next];
    if (dep === null || next === null || !onward) {
      // Only N listed: the train waits at N, its departure unknown.
      if (!r.atStart) {
        out.placed.push({
          ...base,
          seg: r.seg,
          fraction: 1,
          eta: 0,
          arrive: first.eta,
          leaving: false,
        });
      } else if (journey || first.eta - now > DEPART_SOON_MS) {
        out.pending.push(trip);
      } else {
        out.placed.push({
          ...base,
          seg: r.seg,
          fraction: 0,
          eta: -1,
          arrive: null,
          leaving: true,
        });
      }
      continue;
    }
    // A train not yet at its first station shows once it leaves soon.
    if (r.atStart && (journey || first.eta > now) && dep - now > DEPART_SOON_MS) {
      out.pending.push(trip);
      continue;
    }
    // At N or gone: on N → next, timed from the departure.
    out.placed.push({
      ...base,
      seg: next,
      ...place(onward.runS, dep + onward.runS * 1000, now),
      arrive: dep + onward.runS * 1000,
      leaving: true,
    });
  }
  return out;
}
