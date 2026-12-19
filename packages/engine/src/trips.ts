// Step 2 of the engine (docs/SPEC.md §5.2): predictions → trips, one per
// physical train. A vehicle id can cover two trains (shared set numbers), one
// train can be listed on two platforms or under two sibling stop ids, and DLR
// predictions carry no vehicle id at all (§5.5).

import { sameStop, type Network } from './network.ts';
import type { Prediction } from './normalise.ts';
import { legs, misfit } from './travel.ts';

/** One stop of a trip. */
export interface Stop {
  /** The station, or same-hub siblings the feed listed the stop under (Liverpool Street). */
  stations: number[];
  /** Expected arrival, epoch ms on our clock (the earliest of the merged predictions). */
  eta: number;
}

export interface Trip {
  /** `line:vehicle:dest` (or `line::dest` without a vehicle id), `#n` when repeated in a poll. */
  key: string;
  line: number;
  vehicle: string | null;
  dest: number | null;
  direction: 'inbound' | 'outbound' | null;
  /** Platform and `currentLocation` of the next stop's prediction. */
  platform: string | null;
  loc: string | null;
  /** In ETA order: `stops[0]` is the next station N, the rest are the future stops. */
  stops: Stop[];
}

/** One train listed twice for the same stop: ETAs this close (ms). */
const SAME_STOP_MS = 20_000;
/**
 * Termini are often listed a second time without a direction, minutes off the
 * directional listing (H&C at Hammersmith, Mildmay at Clapham Junction,
 * 2026-12-19): such listings merge with the same stop within this window.
 */
const LOOSE_LISTING_MS = 300_000;
/**
 * Per skipped stop. Above the largest fitting misfit (1), so a trip takes every
 * stop it can rather than jumping one: the feed lists each stop a train calls at.
 */
const SKIP_COST = 1.01;
/** A link may skip at most 3 stops (stops the network lacks, dropped predictions). */
const MAX_HOPS = 4;
/** Extra slack above the scheduled time: a layover at the pattern's first station. */
const LAYOVER_S = 1800;
/** Extra slack above the scheduled time into the destination (terminating listings run long). */
const TERMINAL_S = 300;
/** No upper limit: joining two pieces of one vehicle's trip across a long hold. */
/**
 * How much earlier than the stop before it a stop may be listed and still be
 * the same train: TfL's ETAs are sometimes out of order by seconds (✅ Northern
 * 030: East Finchley +165 s, Highgate +154 s, 2026-12-19). The tolerance
 * (`misfit`) still applies.
 */
const INVERSION_S = 30;
const UNLIMITED_S = 1e9;

/**
 * The cost of stop `b` following stop `a` in one trip heading for `dest`: the
 * ETA gap's misfit against the scheduled time (≤ 1 fits), plus SKIP_COST per
 * stop skipped. Infinity when it doesn't fit or no pattern runs from `a` to `b`
 * towards `dest`.
 */
function linkCost(
  net: Network,
  line: number,
  a: Stop,
  b: Stop,
  dest: number | null,
  extraS = 0,
): number {
  const gapS = (b.eta - a.eta) / 1000;
  if (gapS < -INVERSION_S) return Infinity;
  const toDest = dest !== null && b.stations.some((s) => sameStop(net, s, dest));
  let best = Infinity;
  for (const from of a.stations) {
    for (const to of b.stations) {
      for (const leg of legs(net, line, from, to, dest)) {
        if (leg.hops > MAX_HOPS) continue;
        const extra = extraS + (leg.fromStart ? LAYOVER_S : 0) + (toDest ? TERMINAL_S : 0);
        const m = misfit(gapS, leg.t, extra);
        if (m <= 1) best = Math.min(best, m + SKIP_COST * (leg.hops - 1));
      }
    }
  }
  return best;
}

interface Slot {
  stop: Stop;
  /** The prediction the slot reports: a directional one when there is one. */
  first: Prediction;
}

/** A listing without a direction at a terminus or the train's destination (see LOOSE_LISTING_MS). */
function loose(net: Network, p: Prediction): boolean {
  if (p.direction !== null) return false;
  if (p.dest !== null && sameStop(net, p.station, p.dest)) return true;
  return (
    (net.starts[p.line]?.has(p.station) ?? false) || (net.ends[p.line]?.has(p.station) ?? false)
  );
}

interface Draft {
  stops: Stop[];
  first: Prediction;
  dest: number | null;
}

/**
 * Merge predictions (in ETA order) for the same stop: same or sibling station
 * and destination, ETAs within 20 s, or within 5 min when one of them is a
 * loose listing. A slot keeps a directional listing's ETA, else the latest.
 */
function slots(net: Network, group: Prediction[]): Slot[] {
  const out: Slot[] = [];
  for (const p of group) {
    let hit: Slot | undefined;
    for (let i = out.length - 1; i >= 0; i--) {
      const s = out[i];
      if (!s) continue;
      const apart = p.eta - s.stop.eta;
      if (apart > LOOSE_LISTING_MS) break;
      const window = loose(net, p) || loose(net, s.first) ? LOOSE_LISTING_MS : SAME_STOP_MS;
      if (
        apart <= window &&
        s.first.dest === p.dest &&
        s.stop.stations.some((x) => sameStop(net, x, p.station))
      ) {
        hit = s;
        break;
      }
    }
    if (!hit) {
      out.push({ stop: { stations: [p.station], eta: p.eta }, first: p });
      continue;
    }
    if (!hit.stop.stations.includes(p.station)) hit.stop.stations.push(p.station);
    if (loose(net, hit.first) && (!loose(net, p) || p.eta > hit.stop.eta)) {
      hit.first = p;
      hit.stop.eta = p.eta;
    }
  }
  // A slot's ETA can move later: restore ETA order.
  return out.sort((a, b) => a.stop.eta - b.stop.eta);
}

/**
 * Chain stops into trips: a path cover of the "b can follow a" graph. Cheapest
 * links first, so that no stop is claimed by the wrong train just because it
 * came up first; each stop gets at most one stop before and one after it. Then
 * stops left on their own are inserted where they fit between two linked stops
 * (a sibling stop's shortcut can otherwise strand one), and with one vehicle id
 * the pieces are joined across long holds.
 */
function chain(net: Network, line: number, group: Slot[], oneVehicle: boolean): Draft[] {
  const n = group.length;
  const next = new Array<number>(n).fill(-1);
  const prev = new Array<number>(n).fill(-1);
  const cost = (a: number, b: number, extraS = 0): number => {
    const sa = group[a];
    const sb = group[b];
    if (!sa || !sb || a === b) return Infinity;
    const da = sa.first.dest;
    const db = sb.first.dest;
    if (da !== null && db !== null && da !== db) return Infinity;
    return linkCost(net, line, sa.stop, sb.stop, da ?? db, extraS);
  };
  /** Whether following `next` from `from` reaches `to` (a link to → from would close a loop). */
  const reaches = (from: number, to: number): boolean => {
    for (let k = from, steps = 0; k !== -1 && steps <= n; k = next[k] ?? -1, steps++) {
      if (k === to) return true;
    }
    return false;
  };
  const link = (a: number, b: number): void => {
    next[a] = b;
    prev[b] = a;
  };

  const links: { a: number; b: number; cost: number }[] = [];
  for (let a = 0; a < n; a++) {
    for (let b = 0; b < n; b++) {
      const c = cost(a, b);
      if (c < Infinity) links.push({ a, b, cost: c });
    }
  }
  links.sort((x, y) => x.cost - y.cost || Math.abs(x.b - x.a) - Math.abs(y.b - y.a) || x.a - y.a);
  for (const { a, b } of links) {
    if (next[a] === -1 && prev[b] === -1 && !reaches(b, a)) link(a, b);
  }

  for (let x = 0; x < n; x++) {
    if (next[x] !== -1 || prev[x] !== -1) continue;
    let best = Infinity;
    let at = -1;
    for (let a = 0; a < n; a++) {
      const b = next[a] ?? -1;
      if (b === -1) continue;
      const c = cost(a, x) + cost(x, b);
      if (c < best) {
        best = c;
        at = a;
      }
    }
    if (at !== -1) {
      const b = next[at] ?? -1;
      link(at, x);
      link(x, b);
    }
  }

  if (oneVehicle) {
    for (;;) {
      let best = Infinity;
      let pair: [number, number] | null = null;
      for (let t = 0; t < n; t++) {
        if (next[t] !== -1) continue;
        for (let h = 0; h < n; h++) {
          if (prev[h] !== -1 || reaches(h, t)) continue;
          const c = cost(t, h, UNLIMITED_S);
          if (c < best) {
            best = c;
            pair = [t, h];
          }
        }
      }
      if (!pair) break;
      link(pair[0], pair[1]);
    }
  }

  const drafts: Draft[] = [];
  group.forEach((head, i) => {
    if (prev[i] !== -1) return;
    const draft: Draft = { stops: [], first: head.first, dest: null };
    for (let k = i, steps = 0; k !== -1 && steps < n; k = next[k] ?? -1, steps++) {
      const slot = group[k];
      if (!slot) break;
      draft.stops.push(slot.stop);
      draft.dest ??= slot.first.dest;
    }
    drafts.push(draft);
  });
  return drafts;
}

/**
 * The poll's trips. Groups by line and vehicle id, or by line and destination
 * without one (the destination implies the direction, and terminal listings
 * carry none).
 */
export function buildTrips(preds: readonly Prediction[], net: Network): Trip[] {
  const groups = new Map<string, Prediction[]>();
  for (const p of preds) {
    const key =
      p.vehicle === null
        ? `${String(p.line)}::${String(p.dest ?? '')}`
        : `${String(p.line)}:${p.vehicle}`;
    const list = groups.get(key);
    if (list) list.push(p);
    else groups.set(key, [p]);
  }
  const trips: Trip[] = [];
  const seen = new Map<string, number>();
  for (const group of groups.values()) {
    group.sort((a, b) => a.eta - b.eta || a.station - b.station);
    const line = group[0]?.line ?? 0;
    const oneVehicle = group[0]?.vehicle != null;
    for (const d of chain(net, line, slots(net, group), oneVehicle)) {
      const p = d.first;
      const lineId = net.lines[p.line]?.id ?? '';
      const destId = d.dest === null ? '' : (net.stations[d.dest]?.id ?? '');
      const base = `${lineId}:${p.vehicle ?? ''}:${destId}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      trips.push({
        key: n === 1 ? base : `${base}#${String(n)}`,
        line: p.line,
        vehicle: p.vehicle,
        dest: d.dest,
        direction: p.direction,
        platform: p.platform,
        loc: p.loc,
        stops: d.stops,
      });
    }
  }
  return dropShadows(trips, net);
}

/**
 * Drop trips without a vehicle id whose next stop is a stop of a trip with
 * one: the same train listed twice (✅ Piccadilly 167 at Rayners Lane, also
 * listed without an id at the same second, 2026-12-19).
 */
function dropShadows(trips: Trip[], net: Network): Trip[] {
  const known = trips.filter((t) => t.vehicle !== null);
  return trips.filter((t) => {
    const first = t.stops[0];
    if (t.vehicle !== null || !first) return true;
    return !known.some(
      (k) =>
        k.line === t.line &&
        (k.dest === null || t.dest === null || k.dest === t.dest) &&
        k.stops.some(
          (s) =>
            Math.abs(s.eta - first.eta) <= SAME_STOP_MS &&
            s.stations.some((a) => first.stations.some((b) => sameStop(net, a, b))),
        ),
    );
  });
}
