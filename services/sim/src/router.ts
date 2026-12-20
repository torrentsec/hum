// Route choice. `Router` is the seam for the Phase 6 router; until it exists,
// `LeastTimeRouter` picks the least generalised time path: access, half the
// platform's headway as wait, ride time, and walk + wait + a change penalty at
// each interchange (docs/MODELS.md §5). One fixed route per OD pair: no
// route-choice spread and no en-route re-routing yet (a known stand-in limit).

import { CHANGE_PENALTY_S, WALK } from './params.ts';
import type { SimNetwork } from './network.ts';

export interface Leg {
  line: number;
  dir: number;
  from: number;
  to: number;
  /** Platform id at `from`. */
  platform: number;
}

export interface Route {
  legs: Leg[];
  /** Generalised cost in seconds (the stand-in's units). */
  cost: number;
}

export interface Router {
  /** Null when `d` is unreachable from `o` or in the same interchange complex. */
  route(o: number, d: number): Route | null;
  /** Generalised cost, Infinity when unreachable. */
  cost(o: number, d: number): number;
}

/** Seconds between trains at each platform, by platform id; Infinity where nothing calls. */
export type Headways = Float64Array;

interface Tree {
  dist: Float64Array;
  pred: Int32Array;
}

export class LeastTimeRouter implements Router {
  private readonly sim: SimNetwork;
  private readonly P: number;
  private readonly S: number;
  // CSR adjacency over nodes: ride(p) = p, wait(p) = P + p, station(s) = 2P + s.
  private readonly start: Int32Array;
  private readonly to: Int32Array;
  private readonly w: Float64Array;
  private readonly members = new Map<number, number[]>();
  private readonly trees = new Map<number, Tree>();
  private readonly cache = new Map<number, Route | null>();

  constructor(sim: SimNetwork, headways: Headways) {
    this.sim = sim;
    const P = sim.platforms.length;
    const S = sim.stationCount;
    this.P = P;
    this.S = S;
    const N = 2 * P + S;
    const edges: [number, number, number][] = [];

    // Ride along each pattern; the fastest pattern sets the edge cost.
    const ride = new Map<number, number>();
    for (const pat of sim.patterns) {
      for (let k = 0; k + 1 < pat.stations.length; k++) {
        const a = sim.platform(pat.stations[k] ?? 0, pat.line, pat.dir);
        const b = sim.platform(pat.stations[k + 1] ?? 0, pat.line, pat.dir);
        const t = (pat.offsets[k + 1] ?? 0) - (pat.offsets[k] ?? 0);
        const key = a * P + b;
        const old = ride.get(key);
        if (old === undefined || t < old) ride.set(key, t);
      }
    }
    for (const [key, t] of ride) edges.push([Math.floor(key / P), key % P, t]);

    for (let s = 0; s < S; s++) {
      const g = sim.group[s] ?? s;
      const list = this.members.get(g) ?? [];
      list.push(s);
      this.members.set(g, list);
    }
    const platformsByGroup = new Map<number, number[]>();
    sim.platforms.forEach((pl, p) => {
      // Board: half the headway, if anything calls here.
      const h = headways[p] ?? Infinity;
      if (Number.isFinite(h)) edges.push([P + p, p, h / 2]);
      // Alight to the station.
      edges.push([p, 2 * P + pl.station, 0]);
      const g = sim.group[pl.station] ?? pl.station;
      const list = platformsByGroup.get(g) ?? [];
      list.push(p);
      platformsByGroup.set(g, list);
    });
    // Change: station → any platform of the same complex.
    for (let s = 0; s < S; s++) {
      for (const p of platformsByGroup.get(sim.group[s] ?? s) ?? []) {
        const at = sim.platforms[p]?.station ?? s;
        edges.push([2 * P + s, P + p, sim.walk(s, at) + CHANGE_PENALTY_S]);
      }
    }

    const start = new Int32Array(N + 1);
    for (const [a] of edges) start[a + 1] = (start[a + 1] ?? 0) + 1;
    for (let i = 0; i < N; i++) start[i + 1] = (start[i + 1] ?? 0) + (start[i] ?? 0);
    const fill = start.slice(0, N);
    this.to = new Int32Array(edges.length);
    this.w = new Float64Array(edges.length);
    for (const [a, b, c] of edges) {
      const i = fill[a] ?? 0;
      fill[a] = i + 1;
      this.to[i] = b;
      this.w[i] = c;
    }
    this.start = start;
  }

  cost(o: number, d: number): number {
    if (this.sim.sameGroup(o, d)) return Infinity;
    const { dist } = this.tree(o);
    let best = Infinity;
    for (const s of this.groupOf(d)) best = Math.min(best, dist[2 * this.P + s] ?? Infinity);
    return best;
  }

  route(o: number, d: number): Route | null {
    const key = o * this.S + d;
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    const r = this.build(o, d);
    this.cache.set(key, r);
    return r;
  }

  private build(o: number, d: number): Route | null {
    if (this.sim.sameGroup(o, d)) return null;
    const { dist, pred } = this.tree(o);
    const P = this.P;
    let end = -1;
    let best = Infinity;
    for (const s of this.groupOf(d)) {
      const c = dist[2 * P + s] ?? Infinity;
      if (c < best) {
        best = c;
        end = 2 * P + s;
      }
    }
    if (end === -1) return null;

    // Walk back to the origin, collecting runs of ride nodes.
    const nodes: number[] = [];
    for (let n = end; n !== -1; n = pred[n] ?? -1) nodes.push(n);
    nodes.reverse();
    const legs: Leg[] = [];
    let run: number[] = [];
    const flush = (): void => {
      if (run.length >= 2) legs.push(...this.split(run));
      run = [];
    };
    for (const n of nodes) {
      if (n < P) run.push(n);
      else flush();
    }
    flush();
    if (legs.length === 0) return null;
    return { legs, cost: best };
  }

  /** Cut a ride run into legs that one train pattern serves end to end. */
  private split(run: number[]): Leg[] {
    const sim = this.sim;
    const first = sim.platforms[run[0] ?? 0];
    if (!first) return [];
    const stations = run.map((p) => sim.platforms[p]?.station ?? -1);
    const pats: number[] = [];
    sim.patterns.forEach((p, i) => {
      if (p.line === first.line && p.dir === first.dir) pats.push(i);
    });
    const legs: Leg[] = [];
    let a = 0;
    while (a < stations.length - 1) {
      const from = stations[a] ?? -1;
      let b = a + 1;
      for (let j = stations.length - 1; j > a + 1; j--) {
        const to = stations[j] ?? -1;
        if (pats.some((i) => sim.serves(i, from, to))) {
          b = j;
          break;
        }
      }
      legs.push({
        line: first.line,
        dir: first.dir,
        from,
        to: stations[b] ?? -1,
        platform: run[a] ?? -1,
      });
      a = b;
    }
    return legs;
  }

  private groupOf(s: number): number[] {
    return this.members.get(this.sim.group[s] ?? s) ?? [s];
  }

  private tree(o: number): Tree {
    const hit = this.trees.get(o);
    if (hit) return hit;
    const P = this.P;
    const N = 2 * P + this.S;
    const dist = new Float64Array(N).fill(Infinity);
    const pred = new Int32Array(N).fill(-1);
    const heap = new MinHeap();
    const g = this.sim.group[o] ?? o;
    this.sim.platforms.forEach((pl, p) => {
      if (this.sim.group[pl.station] !== g) return;
      const c = WALK.access + (pl.station === o ? 0 : WALK.sameHub);
      if (c < (dist[P + p] ?? Infinity)) {
        dist[P + p] = c;
        heap.push(P + p, c);
      }
    });
    while (heap.size > 0) {
      const n = heap.topId();
      const c = heap.pop();
      if (c > (dist[n] ?? Infinity)) continue;
      const end = this.start[n + 1] ?? 0;
      for (let i = this.start[n] ?? 0; i < end; i++) {
        const m = this.to[i] ?? 0;
        const nc = c + (this.w[i] ?? 0);
        if (nc < (dist[m] ?? Infinity)) {
          dist[m] = nc;
          pred[m] = n;
          heap.push(m, nc);
        }
      }
    }
    const tree = { dist, pred };
    this.trees.set(o, tree);
    return tree;
  }
}

/** Binary min-heap of (id, key). */
export class MinHeap {
  private readonly ids: number[] = [];
  private readonly keys: number[] = [];

  get size(): number {
    return this.ids.length;
  }

  topId(): number {
    return this.ids[0] ?? -1;
  }

  push(id: number, key: number): void {
    let i = this.ids.length;
    this.ids.push(id);
    this.keys.push(key);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const pk = this.keys[parent] ?? -Infinity;
      if (pk <= key) break;
      this.ids[i] = this.ids[parent] ?? id;
      this.keys[i] = pk;
      i = parent;
    }
    this.ids[i] = id;
    this.keys[i] = key;
  }

  /** Removes the top and returns its key. */
  pop(): number {
    const top = this.keys[0] ?? Infinity;
    const id = this.ids.pop() ?? -1;
    const key = this.keys.pop() ?? Infinity;
    const n = this.ids.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= n) break;
        const r = l + 1;
        const lk = this.keys[l] ?? Infinity;
        const rk = r < n ? (this.keys[r] ?? Infinity) : Infinity;
        const c = rk < lk ? r : l;
        const ck = Math.min(lk, rk);
        if (ck >= key) break;
        this.ids[i] = this.ids[c] ?? id;
        this.keys[i] = ck;
        i = c;
      }
      this.ids[i] = id;
      this.keys[i] = key;
    }
    return top;
  }
}
