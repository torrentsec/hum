// The simulation core: individual passengers in typed arrays, time stepped by
// the second. Each passenger follows a fixed route of legs. At a platform they
// queue; a calling train first lets its riders off, then boards from the queue
// up to its remaining capacity (random or first-come order among those it
// takes where they are going); the rest are left behind (docs/MODELS.md §5).

import { WALK } from './params.ts';
import { Rng } from './rng.ts';
import type { Trips } from './demand.ts';
import type { SimNetwork } from './network.ts';
import type { Route, Router } from './router.ts';
import type { TrainRun } from './trains.ts';

export type Boarding = 'random' | 'fifo';

export interface SimOptions {
  /** Start of the clock (seconds after midnight): the first trip's earliest entry. */
  fromS: number;
  /** Hard stop: passengers still travelling are counted as stranded. */
  endS: number;
  boarding: Boarding;
  /** Width of the station bins for footfall and occupancy, seconds. */
  binS: number;
  seed: number;
}

/** One train call, after alighting and boarding. */
export interface StopRow {
  train: number;
  /** Stop position in the train's calling list. */
  k: number;
  t: number;
  alighted: number;
  boarded: number;
  /** Passengers the train would have taken but had no room for. */
  leftBehind: number;
  /** On board as the train leaves. */
  load: number;
  /** Waiting at the platform when the train arrived, and after it left. */
  queueBefore: number;
  queueAfter: number;
}

export interface StationBins {
  bins: number;
  binS: number;
  fromS: number;
  /** Station-major: index s * bins + b. */
  entries: Float64Array;
  exits: Float64Array;
  interchanges: Float64Array;
  /** Mean number of people waiting on the station's platforms (minute samples). */
  occupancy: Float64Array;
}

export interface Journeys {
  origin: Int32Array;
  dest: Int32Array;
  enter: Int32Array;
  /** −1 while unfinished at the end, −2 when no route. */
  exit: Int32Array;
  /** Times left behind on a platform. */
  denied: Uint16Array;
  /** Seconds spent waiting on platforms. */
  wait: Int32Array;
  legs: Uint8Array;
}

export interface SimCounts {
  trips: number;
  unrouted: number;
  completed: number;
  stranded: number;
  leftBehind: number;
  /** Riders whose train ended before their stop, put back on the platform there. */
  carriedToEnd: number;
  /** Highest load / capacity seen on any train. */
  maxLoadFactor: number;
}

export interface SimResult {
  trains: TrainRun[];
  stops: StopRow[];
  stations: StationBins;
  journeys: Journeys;
  counts: SimCounts;
}

/** Growable list of passenger ids. */
class IdList {
  data: Int32Array = new Int32Array(8);
  length = 0;

  push(v: number): void {
    if (this.length === this.data.length) {
      const next = new Int32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[this.length++] = v;
  }
}

export function simulate(
  sim: SimNetwork,
  router: Router,
  trains: TrainRun[],
  trips: Trips,
  opts: SimOptions,
): SimResult {
  const rng = new Rng(opts.seed ^ 0x5eed);
  const S = sim.stationCount;
  const n = trips.length;
  const T0 = opts.fromS;
  const T = Math.max(1, opts.endS - T0);

  // Routes, interned per OD pair.
  const routes: Route[] = [];
  const routeIds = new Map<number, number>();
  const routeOf = new Int32Array(n);
  const leg = new Uint8Array(n);
  const exit = new Int32Array(n).fill(-1);
  const denied = new Uint16Array(n);
  const wait = new Int32Array(n);
  const waitFrom = new Int32Array(n);
  const legs = new Uint8Array(n);
  const next = new Int32Array(n).fill(-1);
  const head = new Int32Array(T + 1).fill(-1);
  let unrouted = 0;

  const bins = Math.ceil(T / opts.binS);
  const stations: StationBins = {
    bins,
    binS: opts.binS,
    fromS: T0,
    entries: new Float64Array(S * bins),
    exits: new Float64Array(S * bins),
    interchanges: new Float64Array(S * bins),
    occupancy: new Float64Array(S * bins),
  };
  const bin = (s: number, t: number): number =>
    s * bins + Math.min(bins - 1, Math.max(0, Math.floor((t - T0) / opts.binS)));

  const schedule = (a: number, t: number): void => {
    if (t > opts.endS) return;
    const i = Math.max(0, t - T0);
    next[a] = head[i] ?? -1;
    head[i] = a;
  };

  for (let a = 0; a < n; a++) {
    const o = trips.origin[a] ?? 0;
    const d = trips.dest[a] ?? 0;
    const key = o * S + d;
    let id = routeIds.get(key);
    if (id === undefined) {
      const r = router.route(o, d);
      id = r ? routes.push(r) - 1 : -1;
      routeIds.set(key, id);
    }
    routeOf[a] = id;
    const enter = trips.enter[a] ?? T0;
    const r = routes[id];
    if (!r) {
      exit[a] = -2;
      unrouted++;
      continue;
    }
    legs[a] = r.legs.length;
    const first = r.legs[0];
    const at = first?.from ?? o;
    const idx = bin(o, enter);
    stations.entries[idx] = (stations.entries[idx] ?? 0) + 1;
    schedule(a, enter + WALK.access + (at === o ? 0 : WALK.sameHub));
  }

  // Platform queues and the trains' riders.
  const queues: IdList[] = sim.platforms.map(() => new IdList());
  const ensureQueue = (p: number): IdList => {
    let q = queues[p];
    if (!q) {
      q = new IdList();
      queues[p] = q;
    }
    return q;
  };
  const riders: IdList[] = trains.map(() => new IdList());
  const load = new Int32Array(trains.length);

  // Last calling position of each station, per distinct calling list.
  const reachCache = new Map<number[], Int16Array>();
  const reachOf = (t: TrainRun): Int16Array => {
    let r = reachCache.get(t.stations);
    if (!r) {
      r = new Int16Array(S).fill(-1);
      t.stations.forEach((s, k) => {
        if (r) r[s] = k;
      });
      reachCache.set(t.stations, r);
    }
    return r;
  };
  const trainReach = trains.map(reachOf);
  const trainPlatform = trains.map((t) => t.stations.map((s) => sim.platform(s, t.line, t.dir)));
  while (queues.length < sim.platforms.length) queues.push(new IdList());

  // Calls in time order.
  const callT: number[] = [];
  const callTrain: number[] = [];
  const callK: number[] = [];
  trains.forEach((t, i) => {
    t.times.forEach((x, k) => {
      if (x < T0 || x > opts.endS) return;
      callT.push(x);
      callTrain.push(i);
      callK.push(k);
    });
  });
  const order = Array.from(callT.keys()).sort(
    (a, b) => (callT[a] ?? 0) - (callT[b] ?? 0) || (callTrain[a] ?? 0) - (callTrain[b] ?? 0),
  );

  const stops: StopRow[] = [];
  let leftBehindTotal = 0;
  let carried = 0;
  let maxLf = 0;
  let completed = 0;
  const pick: number[] = [];

  const legOf = (a: number): Route['legs'][number] | undefined =>
    routes[routeOf[a] ?? -1]?.legs[leg[a] ?? 0];

  const call = (ti: number, k: number, t: number): void => {
    const train = trains[ti];
    const list = riders[ti];
    const reach = trainReach[ti];
    if (!train || !list || !reach) return;
    const s = train.stations[k] ?? -1;
    const last = k === train.stations.length - 1;
    const platform = trainPlatform[ti]?.[k] ?? -1;

    // Alight.
    let alighted = 0;
    let keep = 0;
    for (let i = 0; i < list.length; i++) {
      const a = list.data[i] ?? 0;
      const l = legOf(a);
      if (l && l.to !== s && !last) {
        list.data[keep++] = a;
        continue;
      }
      alighted++;
      if (!l || l.to !== s) {
        // The train ends short of their stop: back to the platform to wait for the next.
        carried++;
        waitFrom[a] = t;
        ensureQueue(platform).push(a);
        continue;
      }
      const nextLeg = (leg[a] ?? 0) + 1;
      if (nextLeg >= (legs[a] ?? 0)) {
        exit[a] = t;
        completed++;
        const idx = bin(s, t);
        stations.exits[idx] = (stations.exits[idx] ?? 0) + 1;
        continue;
      }
      leg[a] = nextLeg;
      const nl = legOf(a);
      const idx = bin(s, t);
      stations.interchanges[idx] = (stations.interchanges[idx] ?? 0) + 1;
      const walk =
        nl?.from === s && nl.line === train.line ? WALK.samePlatform : sim.walk(s, nl?.from ?? s);
      schedule(a, t + walk);
    }
    list.length = keep;
    let onBoard = keep;

    // Board.
    const q = queues[platform];
    const queueBefore = q?.length ?? 0;
    let boarded = 0;
    let left = 0;
    if (q && !last && q.length > 0) {
      let space = Math.max(0, train.cap - onBoard);
      pick.length = 0;
      let rest = 0;
      for (let i = 0; i < q.length; i++) {
        const a = q.data[i] ?? 0;
        const l = legOf(a);
        const fits = l !== undefined && (reach[l.to] ?? -1) > k;
        if (!fits) {
          q.data[rest++] = a;
          continue;
        }
        if (opts.boarding === 'fifo') {
          if (space > 0) {
            space--;
            list.push(a);
            wait[a] = (wait[a] ?? 0) + (t - (waitFrom[a] ?? t));
            boarded++;
          } else {
            denied[a] = (denied[a] ?? 0) + 1;
            left++;
            q.data[rest++] = a;
          }
        } else {
          pick.push(a);
        }
      }
      if (opts.boarding === 'random') {
        // Partial Fisher–Yates: the first `space` of `pick` board.
        const take = Math.min(space, pick.length);
        for (let i = 0; i < take; i++) {
          const j = i + rng.int(pick.length - i);
          const x = pick[i] ?? 0;
          pick[i] = pick[j] ?? 0;
          pick[j] = x;
        }
        for (let i = 0; i < pick.length; i++) {
          const a = pick[i] ?? 0;
          if (i < take) {
            list.push(a);
            wait[a] = (wait[a] ?? 0) + (t - (waitFrom[a] ?? t));
            boarded++;
          } else {
            denied[a] = (denied[a] ?? 0) + 1;
            left++;
            q.data[rest++] = a;
          }
        }
      }
      q.length = rest;
      onBoard += boarded;
    }
    leftBehindTotal += left;
    load[ti] = onBoard;
    maxLf = Math.max(maxLf, onBoard / Math.max(1, train.cap));
    stops.push({
      train: ti,
      k,
      t,
      alighted,
      boarded,
      leftBehind: left,
      load: onBoard,
      queueBefore,
      queueAfter: q?.length ?? 0,
    });
  };

  // Station → platforms, for occupancy samples.
  const stationPlatforms: number[][] = Array.from({ length: S }, () => []);
  sim.platforms.forEach((p, i) => stationPlatforms[p.station]?.push(i));

  let ci = 0;
  for (let i = 0; i <= T; i++) {
    const t = T0 + i;
    // Passengers reaching a platform this second.
    for (let a = head[i] ?? -1; a !== -1; a = next[a] ?? -1) {
      const l = legOf(a);
      if (!l) continue;
      waitFrom[a] = t;
      ensureQueue(l.platform).push(a);
    }
    // Trains calling this second.
    while (ci < order.length) {
      const c = order[ci] ?? 0;
      if ((callT[c] ?? 0) !== t) break;
      call(callTrain[c] ?? 0, callK[c] ?? 0, t);
      ci++;
    }
    // Minute samples of people waiting, per station.
    if (i % 60 === 0) {
      const w = 60 / opts.binS;
      for (let s = 0; s < S; s++) {
        let sum = 0;
        for (const p of stationPlatforms[s] ?? []) sum += queues[p]?.length ?? 0;
        if (sum > 0) {
          const idx = bin(s, t);
          stations.occupancy[idx] = (stations.occupancy[idx] ?? 0) + sum * w;
        }
      }
    }
  }

  return {
    trains,
    stops,
    stations,
    journeys: {
      origin: trips.origin,
      dest: trips.dest,
      enter: trips.enter,
      exit,
      denied,
      wait,
      legs,
    },
    counts: {
      trips: n,
      unrouted,
      completed,
      stranded: n - unrouted - completed,
      leftBehind: leftBehindTotal,
      carriedToEnd: carried,
      maxLoadFactor: maxLf,
    },
  };
}
