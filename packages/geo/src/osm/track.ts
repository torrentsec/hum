// Routes a line between two stations along OpenStreetMap track (docs/SPEC.md §6.1).
//
// The ways form an undirected graph joined at shared node ids. A station snaps to
// the nearest edge of each way within SNAP_M, so a big station's platform and
// main-line tracks can't crowd the line's own out; with none of its own track that
// close it may reach SNAP_OWN_M for it. A multi-source Dijkstra runs from the first
// station's snap points to the second's. Ways in the line's own route relations
// cost their length; other ways of a kind the line can run on cost
// OFF_W times their length, so a line keeps to its own tracks where lines run side
// by side but can still bridge a gap in the relations. A path much longer than the
// straight distance is refused, and the caller falls back to TfL's geometry.

import { haversine, type LonLat } from '../geometry.ts';
import { normaliseName } from '../names.ts';
import type { LineDef, Mode } from '../tfl/lines.ts';
import type { OsmRail, OsmRoute, RailwayKind } from './overpass.ts';

/** A station may sit this far from the track it snaps to. */
export const SNAP_M = 250;
/** …or, with none of its own track that close, this far from its own (Heathrow T5). */
export const SNAP_OWN_M = 600;
/** Cost per metre on a way outside the line's own route relations. */
const OFF_W = 2;
/** Cost per metre between a station and its snap point. */
const SNAP_W = 3;
/** Snaps kept per station on ways outside the line's own relations (one per way). */
const MAX_OTHER_SNAPS = 32;
/** A path longer than LONG_RATIO × the straight distance + LONG_SLACK_M is refused. */
const LONG_RATIO = 2;
const LONG_SLACK_M = 500;

const MODE_KINDS: Readonly<Record<Mode, readonly RailwayKind[]>> = {
  tube: ['subway', 'rail'],
  dlr: ['light_rail'],
  overground: ['rail'],
  'elizabeth-line': ['rail'],
  tram: ['tram', 'light_rail'],
};

/** Whether an OSM route relation is one of this line's services. */
export function isLineRoute(line: LineDef, r: OsmRoute): boolean {
  switch (line.mode) {
    case 'dlr':
      return r.route === 'light_rail' && /^DLR\b/.test(r.name);
    case 'tram':
      return r.route === 'tram' && /^London Trams?\b/.test(r.name);
    default: {
      const want = normaliseName(line.name);
      const name = normaliseName(r.name);
      return normaliseName(r.ref) === want || name.startsWith(`${want} line`);
    }
  }
}

export interface LineTrack {
  kinds: ReadonlySet<RailwayKind>;
  /** Way ids of the line's own route relations. */
  own: ReadonlySet<number>;
  routes: number;
}

export function lineTrack(rail: OsmRail, line: LineDef): LineTrack {
  const own = new Set<number>();
  let routes = 0;
  for (const r of rail.routes) {
    if (!isLineRoute(line, r)) continue;
    routes++;
    for (const w of r.ways) own.add(w);
  }
  return { kinds: new Set(MODE_KINDS[line.mode]), own, routes };
}

export interface TrackCut {
  /** From the first station's snap point to the second's. */
  path: LonLat[];
  /** Metres from each station to its snap point. */
  snapA: number;
  snapB: number;
}

interface Snap {
  edge: number;
  /** Position along the edge from its `a` end, 0..1. */
  t: number;
  d: number;
  q: LonLat;
}

const M_PER_DEG_LAT = 111_195;
const CELL_DEG = 0.003;

/** A binary min-heap of node indexes keyed by cost. */
class Heap {
  private readonly nodes: number[] = [];
  private readonly costs: number[] = [];
  get size(): number {
    return this.nodes.length;
  }
  peekCost(): number {
    return this.costs[0] ?? Infinity;
  }
  push(node: number, cost: number): void {
    let i = this.nodes.length;
    this.nodes.push(node);
    this.costs.push(cost);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if ((this.costs[p] ?? 0) <= cost) break;
      this.nodes[i] = this.nodes[p] ?? 0;
      this.costs[i] = this.costs[p] ?? 0;
      i = p;
    }
    this.nodes[i] = node;
    this.costs[i] = cost;
  }
  pop(): { node: number; cost: number } {
    const top = { node: this.nodes[0] ?? -1, cost: this.costs[0] ?? Infinity };
    const node = this.nodes.pop() ?? 0;
    const cost = this.costs.pop() ?? 0;
    const n = this.nodes.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        let mc = cost;
        if (l < n && (this.costs[l] ?? 0) < mc) {
          m = l;
          mc = this.costs[l] ?? 0;
        }
        if (r < n && (this.costs[r] ?? 0) < mc) m = r;
        if (m === i) break;
        this.nodes[i] = this.nodes[m] ?? 0;
        this.costs[i] = this.costs[m] ?? 0;
        i = m;
      }
      this.nodes[i] = node;
      this.costs[i] = cost;
    }
    return top;
  }
}

export class TrackGraph {
  private readonly lon: number[] = [];
  private readonly lat: number[] = [];
  /** Per edge: end nodes, way id, way kind, length in metres. */
  private readonly ea: number[] = [];
  private readonly eb: number[] = [];
  private readonly eWay: number[] = [];
  private readonly eKind: RailwayKind[] = [];
  private readonly eLen: number[] = [];
  /** Edges at each node. */
  private readonly adj: number[][] = [];
  private readonly grid = new Map<string, number[]>();
  /** Search state, reset after each route through `touched`. */
  private readonly dist: number[] = [];
  private readonly prev: number[] = [];
  private readonly touched: number[] = [];

  constructor(rail: OsmRail) {
    const index = new Map<number, number>();
    const node = (id: number, p: LonLat): number => {
      let i = index.get(id);
      if (i === undefined) {
        i = this.lon.length;
        index.set(id, i);
        this.lon.push(p[0]);
        this.lat.push(p[1]);
        this.adj.push([]);
        this.dist.push(Infinity);
        this.prev.push(-1);
      }
      return i;
    };
    for (const way of rail.ways) {
      let last = -1;
      way.nodes.forEach((id, k) => {
        const p = way.geometry[k] as LonLat;
        const cur = node(id, p);
        if (last >= 0 && last !== cur) this.addEdge(last, cur, way.id, way.kind);
        last = cur;
      });
    }
  }

  get nodeCount(): number {
    return this.lon.length;
  }

  get edgeCount(): number {
    return this.ea.length;
  }

  private pt(i: number): LonLat {
    return [this.lon[i] ?? 0, this.lat[i] ?? 0];
  }

  private addEdge(a: number, b: number, way: number, kind: RailwayKind): void {
    const e = this.ea.length;
    this.ea.push(a);
    this.eb.push(b);
    this.eWay.push(way);
    this.eKind.push(kind);
    this.eLen.push(haversine(this.pt(a), this.pt(b)));
    this.adj[a]?.push(e);
    this.adj[b]?.push(e);
    const x0 = Math.floor(Math.min(this.lon[a] ?? 0, this.lon[b] ?? 0) / CELL_DEG);
    const x1 = Math.floor(Math.max(this.lon[a] ?? 0, this.lon[b] ?? 0) / CELL_DEG);
    const y0 = Math.floor(Math.min(this.lat[a] ?? 0, this.lat[b] ?? 0) / CELL_DEG);
    const y1 = Math.floor(Math.max(this.lat[a] ?? 0, this.lat[b] ?? 0) / CELL_DEG);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = `${String(x)},${String(y)}`;
        const cell = this.grid.get(key);
        if (cell) cell.push(e);
        else this.grid.set(key, [e]);
      }
    }
  }

  private usable(e: number, track: LineTrack): boolean {
    const way = this.eWay[e] ?? 0;
    return track.own.has(way) || track.kinds.has(this.eKind[e] ?? 'rail');
  }

  private weight(e: number, track: LineTrack): number {
    return (this.eLen[e] ?? 0) * (track.own.has(this.eWay[e] ?? 0) ? 1 : OFF_W);
  }

  /** The nearest usable edge of each way near p, nearest first. */
  private snaps(p: LonLat, track: LineTrack): Snap[] {
    const kx = M_PER_DEG_LAT * Math.cos((p[1] * Math.PI) / 180);
    const ky = M_PER_DEG_LAT;
    const reach = Math.ceil(SNAP_OWN_M / kx / CELL_DEG);
    const cx = Math.floor(p[0] / CELL_DEG);
    const cy = Math.floor(p[1] / CELL_DEG);
    const seen = new Set<number>();
    const byWay = new Map<number, Snap>();
    let ownNear = false;
    for (let x = cx - reach; x <= cx + reach; x++) {
      for (let y = cy - reach; y <= cy + reach; y++) {
        for (const e of this.grid.get(`${String(x)},${String(y)}`) ?? []) {
          if (seen.has(e)) continue;
          seen.add(e);
          if (!this.usable(e, track)) continue;
          const way = this.eWay[e] ?? 0;
          const a = this.pt(this.ea[e] ?? 0);
          const b = this.pt(this.eb[e] ?? 0);
          const ax = (a[0] - p[0]) * kx;
          const ay = (a[1] - p[1]) * ky;
          const dx = (b[0] - a[0]) * kx;
          const dy = (b[1] - a[1]) * ky;
          const len2 = dx * dx + dy * dy;
          const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len2));
          const d = Math.hypot(ax + t * dx, ay + t * dy);
          if (d > (track.own.has(way) ? SNAP_OWN_M : SNAP_M)) continue;
          const known = byWay.get(way);
          if (known && known.d <= d) continue;
          if (d <= SNAP_M && track.own.has(way)) ownNear = true;
          const q: LonLat = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
          byWay.set(way, { edge: e, t, d, q });
        }
      }
    }
    // Every snap on the line's own track is kept; the cap applies to the others only.
    const own: Snap[] = [];
    const others: Snap[] = [];
    for (const [way, snap] of byWay) {
      if (!track.own.has(way)) others.push(snap);
      else if (snap.d <= SNAP_M || !ownNear) own.push(snap);
    }
    others.sort((s, u) => s.d - u.d);
    return [...own, ...others.slice(0, MAX_OTHER_SNAPS)];
  }

  /** The cheapest path between two stations on this line's track, or null. */
  route(track: LineTrack, a: LonLat, b: LonLat): TrackCut | null {
    const from = this.snaps(a, track);
    const to = this.snaps(b, track);
    if (from.length === 0 || to.length === 0) return null;
    const straight = haversine(a, b);
    const limit = (LONG_RATIO * straight + LONG_SLACK_M) * OFF_W + 2 * SNAP_OWN_M * SNAP_W;

    // Finishing costs: reaching node n, then along part of a snapped edge to b.
    const finish = new Map<number, { snap: Snap; cost: number }[]>();
    const addFinish = (n: number, snap: Snap, cost: number): void => {
      const list = finish.get(n);
      if (list) list.push({ snap, cost });
      else finish.set(n, [{ snap, cost }]);
    };
    for (const s of to) {
      const w = this.weight(s.edge, track);
      addFinish(this.ea[s.edge] ?? 0, s, s.t * w + s.d * SNAP_W);
      addFinish(this.eb[s.edge] ?? 0, s, (1 - s.t) * w + s.d * SNAP_W);
    }

    let best: { cost: number; end: number; startSnap: Snap | null; endSnap: Snap } | null = null;
    // Both stations snapped to the same edge: no graph search needed between them.
    for (const s of from) {
      for (const u of to) {
        if (s.edge !== u.edge) continue;
        const cost = Math.abs(u.t - s.t) * this.weight(s.edge, track) + (s.d + u.d) * SNAP_W;
        if (!best || cost < best.cost) best = { cost, end: -1, startSnap: s, endSnap: u };
      }
    }

    const heap = new Heap();
    const seedOf = new Map<number, Snap>();
    const seed = (n: number, cost: number, s: Snap): void => {
      if (cost >= (this.dist[n] ?? Infinity)) return;
      if ((this.dist[n] ?? Infinity) === Infinity) this.touched.push(n);
      this.dist[n] = cost;
      this.prev[n] = -1;
      seedOf.set(n, s);
      heap.push(n, cost);
    };
    for (const s of from) {
      const w = this.weight(s.edge, track);
      seed(this.ea[s.edge] ?? 0, s.d * SNAP_W + s.t * w, s);
      seed(this.eb[s.edge] ?? 0, s.d * SNAP_W + (1 - s.t) * w, s);
    }

    while (heap.size > 0) {
      const { node, cost } = heap.pop();
      if (cost > (this.dist[node] ?? Infinity)) continue;
      if (cost >= (best?.cost ?? limit)) break;
      for (const f of finish.get(node) ?? []) {
        const total = cost + f.cost;
        if (!best || total < best.cost)
          best = { cost: total, end: node, startSnap: null, endSnap: f.snap };
      }
      for (const e of this.adj[node] ?? []) {
        if (!this.usable(e, track)) continue;
        const next = this.ea[e] === node ? (this.eb[e] ?? 0) : (this.ea[e] ?? 0);
        const c = cost + this.weight(e, track);
        if (c >= (this.dist[next] ?? Infinity)) continue;
        if ((this.dist[next] ?? Infinity) === Infinity) this.touched.push(next);
        this.dist[next] = c;
        this.prev[next] = node;
        seedOf.delete(next);
        heap.push(next, c);
      }
    }

    let cut: TrackCut | null = null;
    if (best) {
      if (best.end < 0) {
        const s = best.startSnap as Snap;
        cut = { path: [s.q, best.endSnap.q], snapA: s.d, snapB: best.endSnap.d };
      } else {
        const nodes: number[] = [];
        for (let n = best.end; n >= 0; n = this.prev[n] ?? -1) nodes.push(n);
        nodes.reverse();
        const startSnap = seedOf.get(nodes[0] ?? -1);
        if (startSnap) {
          const path: LonLat[] = [startSnap.q, ...nodes.map((n) => this.pt(n)), best.endSnap.q];
          cut = { path, snapA: startSnap.d, snapB: best.endSnap.d };
        }
      }
    }
    for (const n of this.touched) {
      this.dist[n] = Infinity;
      this.prev[n] = -1;
    }
    this.touched.length = 0;

    if (!cut) return null;
    let m = 0;
    for (let i = 1; i < cut.path.length; i++) {
      m += haversine(cut.path[i - 1] as LonLat, cut.path[i] as LonLat);
    }
    return m > LONG_RATIO * straight + LONG_SLACK_M ? null : cut;
  }
}
