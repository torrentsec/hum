// Step 5 of the engine (docs/SPEC.md §5.2): trains across polls. Each poll's
// placements are matched to the trains of the last poll, smoothed, kept moving
// forward, held at termini, and aged out when the feed stops listing them.

import { locate, type Located } from './locate.ts';
import { sameStop, type Network } from './network.ts';
import { place } from './place.ts';
import type { ResolveMemory } from './resolve.ts';
import type { Trip } from './trips.ts';

/** Wire flags (SPEC §8). */
export const FLAG_DWELL = 1;
export const FLAG_UNCERTAIN = 2;
export const FLAG_STALE = 4;

/** Weight of a new ETA for the same train and segment (SPEC §5.2 step 4). */
const SMOOTHING = 0.5;
/** Polls without a listing before a train is gone (stale until then). */
const MAX_UNSEEN = 3;
/** How far ahead (segments) a train may have moved between two polls. */
const MAX_HOPS = 3;
/** A train this close to a terminus when its listings stop has arrived there. */
const DWELL_NEAR_MS = 90_000;
/** The longest a train is held at a terminus platform. */
const MAX_DWELL_MS = 20 * 60_000;

export interface Train {
  /** Compact id, stable for the train's life (SPEC §8). */
  readonly id: number;
  line: number;
  /** Its trip's key at the last poll that listed it. */
  key: string;
  vehicle: string | null;
  dest: number | null;
  seg: number;
  fraction: number;
  /** Whole seconds to the segment's `to`; -1 = holding. */
  eta: number;
  /** Smoothed time it reaches the segment's `to`, epoch ms; null = departure unknown. */
  arrive: number | null;
  /** The trip's first listed station at the last poll (resolve memory). */
  n: number;
  uncertain: boolean;
  /** Polls in a row without a listing (0 = listed this poll). */
  unseen: number;
  /** Held at a terminus platform since, epoch ms. */
  dwellSince: number | null;
  /** Raw `currentLocation`, for the station sheet. */
  loc: string | null;
}

/** A train reached a station (SPEC §5.2 step 5, for gap heat and the history log). */
export interface Arrival {
  train: number;
  line: number;
  station: number;
  /** The segment the train just completed: it ends at `station`. */
  seg: number;
  /** Epoch ms, interpolated when the train passed it between polls. */
  at: number;
}

export interface TrackResult {
  /** Live trains (listed, stale or held), by id. */
  trains: readonly Train[];
  /** Ids that ended this poll (the client fades them out). */
  gone: number[];
  arrivals: Arrival[];
  /** Trips listed but not placed this poll, and trips no pattern explains. */
  pending: number;
  unresolved: number;
}

export function flagsOf(t: Train): number {
  return (
    (t.dwellSince !== null ? FLAG_DWELL : 0) |
    (t.uncertain ? FLAG_UNCERTAIN : 0) |
    (t.unseen > 0 ? FLAG_STALE : 0)
  );
}

/**
 * The segments a train passes going forward from `from` to `to` (the last is
 * `to`), within `maxHops`, never turning back on itself; `[]` when they are the
 * same, null when `to` is not ahead.
 */
export function forwardPath(
  net: Network,
  from: number,
  to: number,
  maxHops = MAX_HOPS,
): number[] | null {
  if (from === to) return [];
  let frontier: { seg: number; path: number[] }[] = [{ seg: from, path: [] }];
  const seen = new Set([from]);
  for (let hop = 0; hop < maxHops; hop++) {
    const next: typeof frontier = [];
    for (const { seg, path } of frontier) {
      const back = net.segments[seg]?.from;
      for (const s of net.next[seg] ?? []) {
        if (seen.has(s) || net.segments[s]?.to === back) continue;
        const p = [...path, s];
        if (s === to) return p;
        seen.add(s);
        next.push({ seg: s, path: p });
      }
    }
    frontier = next;
  }
  return null;
}

type Relation =
  | { kind: 'same' }
  | { kind: 'ahead'; path: number[] }
  | { kind: 'sibling' }
  | { kind: 'behind' }
  | { kind: 'reverse' }
  | { kind: 'far' };

/** Where a new placement on `to` lies relative to a train on `from`. */
function relation(net: Network, from: number, to: number): Relation {
  if (from === to) return { kind: 'same' };
  const path = forwardPath(net, from, to);
  if (path) return { kind: 'ahead', path };
  const a = net.segments[from];
  const b = net.segments[to];
  // Another branch into the same station: a corrected guess (§5.2 step 3).
  if (a && b && a.to === b.to) return { kind: 'sibling' };
  if (forwardPath(net, to, from)) return { kind: 'behind' };
  if (a && b && a.from === b.to && a.to === b.from) return { kind: 'reverse' };
  return { kind: 'far' };
}

/** Extra cost for a train without a vehicle id whose destination changed (DLR). */
const DEST_CHANGE = 1.5;

/**
 * How well a placement continues a train (lower is better), or null if it
 * can't. A train without a vehicle id is only followed forward (behind it is
 * the next train), except one segment back from where it was held: a train
 * held at P may really have been on the segment before P.
 */
function score(
  net: Network,
  rel: Relation,
  train: Train,
  seg: number,
  hasVehicle: boolean,
): number | null {
  switch (rel.kind) {
    case 'same':
      return 0;
    case 'sibling':
      return 0.5;
    case 'ahead':
      return rel.path.length;
    case 'behind':
      if (hasVehicle) return 5;
      return train.fraction === 0 && net.segments[seg]?.to === net.segments[train.seg]?.from
        ? 1
        : null;
    case 'reverse':
      return hasVehicle ? 10 : null;
    case 'far':
      return null;
  }
}

const vehicleKey = (line: number, vehicle: string) => `${String(line)}:${vehicle}`;

/**
 * What ingest keeps across restarts (SPEC §4: the `tracker` table). It holds
 * indexes into one network build, so it is only restored onto that build.
 */
export interface TrackerState {
  net: string;
  nextId: number;
  /** The last full update. */
  lastNow: number | null;
  /** Lines updated on their own since (SPEC §4.4): [line, epoch ms]. */
  lineNow: [number, number][];
  trains: Train[];
}

function isTrain(net: Network, x: unknown): x is Train {
  if (typeof x !== 'object' || x === null) return false;
  const t = x as Record<string, unknown>;
  return (
    typeof t.id === 'number' &&
    typeof t.line === 'number' &&
    typeof t.seg === 'number' &&
    net.segments[t.seg]?.line === t.line &&
    typeof t.fraction === 'number' &&
    typeof t.eta === 'number' &&
    typeof t.key === 'string' &&
    typeof t.n === 'number' &&
    typeof t.unseen === 'number'
  );
}

export class Tracker {
  private readonly trains = new Map<number, Train>();
  private nextId = 1;
  private lastNow: number | null = null;
  /** Lines updated by a scoped update since the last full one → when. */
  private readonly lineNow = new Map<number, number>();

  readonly net: Network;

  constructor(net: Network) {
    this.net = net;
  }

  save(): TrackerState {
    return {
      net: this.net.hash,
      nextId: this.nextId,
      lastNow: this.lastNow,
      lineNow: [...this.lineNow],
      trains: [...this.trains.values()].map((t) => ({ ...t })),
    };
  }

  /** The trains now, by id (the objects themselves: read, don't change them). */
  current(): Train[] {
    return [...this.trains.values()].sort((a, b) => a.id - b.id);
  }

  /** One train by id, or null when it is not running (read, don't change it). */
  train(id: number): Readonly<Train> | null {
    return this.trains.get(id) ?? null;
  }

  /** When the line was last updated (epoch ms), null before its first update. */
  lineTime(line: number): number | null {
    return this.lineNow.get(line) ?? this.lastNow;
  }

  /** A tracker from saved state; a fresh one if the state is for another network build or broken. */
  static restore(net: Network, state: unknown): Tracker {
    const tr = new Tracker(net);
    if (typeof state !== 'object' || state === null) return tr;
    const s = state as Partial<Record<keyof TrackerState, unknown>>;
    if (s.net !== net.hash || !Array.isArray(s.trains)) return tr;
    for (const t of s.trains) if (isTrain(net, t)) tr.trains.set(t.id, { ...t });
    const maxId = Math.max(0, ...tr.trains.keys());
    tr.nextId = Math.max(typeof s.nextId === 'number' ? s.nextId : 1, maxId + 1);
    tr.lastNow = typeof s.lastNow === 'number' ? s.lastNow : null;
    if (Array.isArray(s.lineNow)) {
      for (const e of s.lineNow as unknown[]) {
        if (!Array.isArray(e)) continue;
        const [line, at] = e as unknown[];
        if (typeof line === 'number' && typeof at === 'number' && net.lines[line] !== undefined)
          tr.lineNow.set(line, at);
      }
    }
    return tr;
  }

  /**
   * One poll. With `lines`, only those lines' trains are updated, from their
   * trips (SPEC §4.4); other trips are ignored and other trains left as they were.
   */
  update(trips: readonly Trip[], now: number, lines?: ReadonlySet<number>): TrackResult {
    const net = this.net;
    const inScope = (line: number): boolean => lines === undefined || lines.has(line);
    const scoped = lines === undefined ? trips : trips.filter((t) => lines.has(t.line));
    // Skipped-station arrivals reach back to the line's own last update.
    const sinceOf = (line: number): number => Math.min(this.lineTime(line) ?? now, now);
    const since = new Map<number, number>();
    const sinceFor = (line: number): number => {
      let t = since.get(line);
      if (t === undefined) {
        t = sinceOf(line);
        since.set(line, t);
      }
      return t;
    };
    for (const t of this.trains.values()) if (inScope(t.line)) sinceFor(t.line);
    if (lines === undefined) {
      this.lastNow = now;
      this.lineNow.clear();
    } else {
      for (const line of lines) this.lineNow.set(line, now);
    }

    // Memory for resolve, by trip key (vehicle ids only: `#n` keys of trains
    // without one change as trains come and go).
    const byKey = new Map<string, Train>();
    for (const t of this.trains.values())
      if (t.vehicle !== null && inScope(t.line)) byKey.set(t.key, t);
    const memory = (key: string): ResolveMemory | null => {
      const t = byKey.get(key);
      return t ? { prevN: t.n, seg: t.uncertain ? null : t.seg } : null;
    };
    const { placed, pending, unresolved } = locate(scoped, net, now, memory);

    const gone: number[] = [];
    const arrivals: Arrival[] = [];
    const matched = this.match(placed, inScope);

    for (const [loc, { train, rel }] of matched) {
      if (rel.kind === 'reverse') {
        this.turnedBack(train, now, sinceFor(train.line), arrivals);
        this.end(train, gone);
        this.add(loc);
      } else {
        this.advance(train, loc, rel, now, sinceFor(train.line), arrivals);
      }
    }

    // Trains this poll didn't place.
    const used = new Set([...matched.values()].map((m) => m.train));
    const listed = new Set(
      pending.filter((t) => t.vehicle !== null).map((t) => vehicleKey(t.line, t.vehicle ?? '')),
    );
    for (const train of [...this.trains.values()]) {
      if (used.has(train) || !this.trains.has(train.id) || !inScope(train.line)) continue;
      this.unplaced(train, listed, now, sinceFor(train.line), gone, arrivals);
    }

    // New trains; one leaving a terminus replaces a train held there.
    for (const loc of placed) {
      if (matched.has(loc)) continue;
      if (loc.atStart) this.release(loc, gone);
      this.add(loc);
    }

    return {
      trains: [...this.trains.values()].sort((a, b) => a.id - b.id),
      gone,
      arrivals,
      pending: pending.length,
      unresolved: unresolved.length,
    };
  }

  /** Placements → the trains they continue, cheapest continuation first. */
  private match(
    placed: readonly Located[],
    inScope: (line: number) => boolean,
  ): Map<Located, { train: Train; rel: Relation }> {
    const net = this.net;
    // Trains by line and vehicle; trains without a vehicle id under ''.
    const groups = new Map<string, Train[]>();
    for (const t of this.trains.values()) {
      if (!inScope(t.line)) continue;
      const key = vehicleKey(t.line, t.vehicle ?? '');
      const list = groups.get(key);
      if (list) list.push(t);
      else groups.set(key, [t]);
    }

    const pairs: { loc: Located; train: Train; rel: Relation; cost: number }[] = [];
    for (const loc of placed) {
      const { trip } = loc;
      const hasVehicle = trip.vehicle !== null;
      const candidates = groups.get(vehicleKey(trip.line, trip.vehicle ?? '')) ?? [];
      for (const train of candidates) {
        const rel = relation(net, train.seg, loc.seg);
        const c = score(net, rel, train, loc.seg, hasVehicle);
        if (c === null) continue;
        const moved = !hasVehicle && train.dest !== trip.dest ? DEST_CHANGE : 0;
        pairs.push({ loc, train, rel, cost: c + moved - (train.key === trip.key ? 0.1 : 0) });
      }
    }
    pairs.sort((a, b) => a.cost - b.cost);
    const out = new Map<Located, { train: Train; rel: Relation }>();
    const used = new Set<Train>();
    for (const p of pairs) {
      if (out.has(p.loc) || used.has(p.train)) continue;
      out.set(p.loc, { train: p.train, rel: p.rel });
      used.add(p.train);
    }
    return out;
  }

  private add(loc: Located): Train {
    const { trip } = loc;
    const train: Train = {
      id: this.nextId++,
      line: trip.line,
      key: trip.key,
      vehicle: trip.vehicle,
      dest: trip.dest,
      seg: loc.seg,
      fraction: loc.fraction,
      eta: loc.eta,
      arrive: loc.arrive,
      n: loc.n,
      uncertain: loc.uncertain,
      unseen: 0,
      dwellSince: null,
      loc: trip.loc,
    };
    this.trains.set(train.id, train);
    return train;
  }

  private end(train: Train, gone: number[]): void {
    this.trains.delete(train.id);
    gone.push(train.id);
  }

  private advance(
    train: Train,
    loc: Located,
    rel: Relation,
    now: number,
    since: number,
    arrivals: Arrival[],
  ): void {
    const { trip } = loc;
    train.key = trip.key;
    train.vehicle = trip.vehicle;
    train.dest = trip.dest;
    train.loc = trip.loc;
    train.unseen = 0;
    train.dwellSince = null;
    train.uncertain = loc.uncertain;
    if (rel.kind === 'behind') {
      // Never backwards: wait where it was.
      train.eta = -1;
      return;
    }
    if (rel.kind === 'same') {
      let arrive = loc.arrive;
      if (arrive !== null && train.arrive !== null) {
        arrive = train.arrive + SMOOTHING * (arrive - train.arrive);
      }
      const runS = this.net.segments[loc.seg]?.runS ?? 0;
      const pos = arrive === null ? loc : place(runS, arrive, now);
      if (pos.fraction < train.fraction) train.eta = -1;
      else {
        train.fraction = pos.fraction;
        train.eta = pos.eta;
      }
      train.arrive = arrive;
      train.n = loc.n;
      return;
    }
    if (rel.kind === 'ahead') this.passed(train, rel.path, loc, now, since, arrivals);
    train.seg = loc.seg;
    train.fraction = loc.fraction;
    train.eta = loc.eta;
    train.arrive = loc.arrive;
    train.n = loc.n;
  }

  /**
   * Arrivals at the stations between a train's last segment and `path`'s last:
   * the first when it was due there, the last when it left for the new
   * segment, the ones between by share of the run time.
   */
  private passed(
    train: Train,
    path: number[],
    loc: Located,
    now: number,
    since: number,
    arrivals: Arrival[],
  ): void {
    const segs = path.map((s) => this.net.segments[s]);
    const runNew = segs.at(-1)?.runS ?? 0;
    const t0 = Math.min(Math.max(train.arrive ?? now, since), now);
    const t1 = Math.min(Math.max(now - loc.fraction * runNew * 1000, t0), now);
    const runs = segs.slice(0, -1).map((s) => s?.runS ?? 0);
    const total = runs.reduce((a, b) => a + b, 0);
    let done = 0;
    segs.forEach((s, i) => {
      if (!s) return;
      const share = total > 0 ? done / total : 0;
      arrivals.push({
        train: train.id,
        line: train.line,
        station: s.from,
        // The path starts after the train's own segment, so each step completes the one before.
        seg: i === 0 ? train.seg : (path[i - 1] ?? train.seg),
        at: Math.round(t0 + (t1 - t0) * share),
      });
      done += runs[i] ?? 0;
    });
  }

  /** A train this poll didn't place: held at a terminus, held while listed, or stale. */
  private unplaced(
    train: Train,
    listed: ReadonlySet<string>,
    now: number,
    since: number,
    gone: number[],
    arrivals: Arrival[],
  ): void {
    if (train.dwellSince !== null) {
      if (now - train.dwellSince > MAX_DWELL_MS) this.end(train, gone);
      return;
    }
    const to = this.net.segments[train.seg]?.to;
    const terminus = to !== undefined && this.endsAt(train, to);
    const near =
      train.fraction >= 1 || (train.arrive !== null && train.arrive - now <= DWELL_NEAR_MS);
    if (terminus && near) {
      arrivals.push({
        train: train.id,
        line: train.line,
        station: to,
        seg: train.seg,
        at: Math.min(Math.max(train.arrive ?? now, since), now),
      });
      train.fraction = 1;
      train.eta = -1;
      train.unseen = 0;
      train.dwellSince = now;
      return;
    }
    if (train.vehicle !== null && listed.has(vehicleKey(train.line, train.vehicle))) {
      // Still listed, just too far off to place: it waits.
      train.unseen = 0;
      train.eta = -1;
      return;
    }
    train.unseen++;
    if (train.unseen >= MAX_UNSEEN) {
      this.end(train, gone);
      return;
    }
    if (train.arrive !== null) {
      const pos = place(this.net.segments[train.seg]?.runS ?? 0, train.arrive, now);
      if (pos.fraction >= train.fraction) {
        train.fraction = pos.fraction;
        train.eta = pos.eta;
      }
    }
  }

  /** Whether `train` ends its run at `station`: the end of its line, or where it is bound. */
  private endsAt(train: Train, station: number): boolean {
    return (
      this.net.ends[train.line]?.has(station) === true ||
      (train.dest !== null && sameStop(this.net, station, train.dest))
    );
  }

  /**
   * A train now listed the other way along its segment turned back at the
   * station ahead: it arrived there first, if that is where it was bound or the
   * end of its line (anywhere else, a flip is noise, not a run). A train held at
   * the platform already has its arrival.
   */
  private turnedBack(train: Train, now: number, since: number, arrivals: Arrival[]): void {
    const to = this.net.segments[train.seg]?.to;
    if (to === undefined || train.dwellSince !== null || !this.endsAt(train, to)) return;
    arrivals.push({
      train: train.id,
      line: train.line,
      station: to,
      seg: train.seg,
      at: Math.min(Math.max(train.arrive ?? now, since), now),
    });
  }

  /** A trip leaving a terminus releases the train held there longest (FIFO). */
  private release(loc: Located, gone: number[]): void {
    let oldest: Train | null = null;
    for (const t of this.trains.values()) {
      if (t.line !== loc.trip.line || t.dwellSince === null) continue;
      const to = this.net.segments[t.seg]?.to;
      if (to === undefined || !sameStop(this.net, to, loc.n)) continue;
      if (!oldest || t.dwellSince < (oldest.dwellSince ?? Infinity)) oldest = t;
    }
    if (oldest) this.end(oldest, gone);
  }
}
