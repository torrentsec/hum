// A schematic layout of the network (docs/SPEC.md §6.6): Hum's own drawing,
// computed from the network file alone; no published diagram was used or traced.
// Every track runs at a multiple of 45° and stations are evenly spaced along it.
//
// Junctions go on a grid; the chain of stations between two junctions is one
// line with at most one bend. Simulated annealing (seeded, so a build repeats)
// trades bends, spacing, crossings and compass direction against each other.

export type Point = [number, number];

export interface GraphChain {
  a: number;
  b: number;
  /** Station gaps along it (stations between its ends + 1). */
  n: number;
}

export interface Graph {
  /** Start position of each junction, in grid units (y down). */
  at: readonly Point[];
  chains: readonly GraphChain[];
  /** Two chains one line runs through at a junction: they should line up. */
  through: readonly { a: number; b: number; node: number }[];
}

export interface Layout {
  at: Point[];
  /** Per chain, its corners from `a` to `b`. */
  routes: Point[][];
  cost: number;
}

/** Grid cells between two stations: room for bends and names. */
export const GAP = 2;

/** What each fault costs (lengths in station gaps). */
const W = {
  bend: 2.5,
  short: 56,
  long: 1.6,
  cross: 14,
  overlap: 90,
  near: 24,
  /** A line's change of direction at a junction, per 45°. */
  turn: [0, 2.2, 9, 30, 80],
  compass: 5,
  stray: 0.012,
  same: 500,
} as const;

/** mulberry32: small, seeded, repeatable. */
export function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** From `p` to `q` in one or two octilinear strokes: the diagonal first (0) or last (1). */
export function route(p: Point, q: Point, shape: number): Point[] {
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax === 0 || ay === 0 || ax === ay) return [p, q];
  const d = Math.min(ax, ay);
  const x = Math.sign(dx) * d;
  const y = Math.sign(dy) * d;
  return [p, shape === 0 ? [p[0] + x, p[1] + y] : [q[0] - x, q[1] - y], q];
}

export function lengthOf(r: readonly Point[]): number {
  let sum = 0;
  let last = r[0];
  for (const p of r) {
    if (last) sum += Math.hypot(p[0] - last[0], p[1] - last[1]);
    last = p;
  }
  return sum;
}

const cross = (o: Point, a: Point, b: Point): number =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

/** 0 apart, 1 crossing or touching at a point, 2 overlapping along a stretch. */
function meet(a: Point, b: Point, c: Point, d: Point): 0 | 1 | 2 {
  if (
    Math.max(a[0], b[0]) < Math.min(c[0], d[0]) ||
    Math.max(c[0], d[0]) < Math.min(a[0], b[0]) ||
    Math.max(a[1], b[1]) < Math.min(c[1], d[1]) ||
    Math.max(c[1], d[1]) < Math.min(a[1], b[1])
  )
    return 0;
  const c1 = cross(a, b, c);
  const c2 = cross(a, b, d);
  if (c1 === 0 && c2 === 0) {
    const k = a[0] === b[0] ? 1 : 0;
    const lo = Math.max(Math.min(a[k], b[k]), Math.min(c[k], d[k]));
    const hi = Math.min(Math.max(a[k], b[k]), Math.max(c[k], d[k]));
    return hi > lo ? 2 : 1;
  }
  return c1 * c2 <= 0 && cross(c, d, a) * cross(c, d, b) <= 0 ? 1 : 0;
}

function distance(p: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l = dx * dx + dy * dy;
  const t = l === 0 ? 0 : ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l;
  const u = Math.min(1, Math.max(0, t));
  return Math.hypot(p[0] - a[0] - u * dx, p[1] - a[1] - u * dy);
}

const same = (p: Point, q: Point): boolean => p[0] === q[0] && p[1] === q[1];
const O: Point = [0, 0];

type Bounds = [number, number, number, number];

function boundsOf(r: readonly Point[]): Bounds {
  const b: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of r) {
    b[0] = Math.min(b[0], x);
    b[1] = Math.min(b[1], y);
    b[2] = Math.max(b[2], x);
    b[3] = Math.max(b[3], y);
  }
  return b;
}

export function anneal(g: Graph, steps: number, seed = 1): Layout {
  const rnd = random(seed);
  const n = g.at.length;
  const m = g.chains.length;
  const at = cells(g.at);
  const shape = new Uint8Array(m);
  const touching: number[][] = g.at.map(() => []);
  g.chains.forEach((c, i) => {
    touching[c.a]?.push(i);
    touching[c.b]?.push(i);
  });
  const throughOf: number[][] = g.chains.map(() => []);
  g.through.forEach((t, i) => {
    throughOf[t.a]?.push(i);
    throughOf[t.b]?.push(i);
  });
  const node = (i: number): Point => at[i] ?? O;
  const start = (i: number): Point => g.at[i] ?? O;
  const make = (c: GraphChain, i: number): Point[] => route(node(c.a), node(c.b), shape[i] ?? 0);
  const routes = g.chains.map(make);
  /** Each route's bounds: [min x, min y, max x, max y]. */
  const boxes = routes.map(boundsOf);
  const redraw = (i: number): void => {
    const c = g.chains[i];
    if (!c) return;
    const next = make(c, i);
    routes[i] = next;
    boxes[i] = boundsOf(next);
  };
  const apart = (a: Bounds, b: Bounds, margin: number): boolean =>
    a[0] > b[2] + margin || b[0] > a[2] + margin || a[1] > b[3] + margin || b[1] > a[3] + margin;

  /** Bends, spacing and compass direction of one chain. */
  const own = (i: number): number => {
    const c = g.chains[i];
    const r = routes[i];
    if (!c || !r) return 0;
    const len = lengthOf(r) / GAP;
    if (len === 0) return W.same;
    let cost = W.bend * (r.length - 2);
    if (len < c.n) cost += W.short * c.n * (1 - len / c.n) ** 2;
    else cost += W.long * Math.max(0, len - c.n * 1.2);
    const p = node(c.a);
    const q = node(c.b);
    const s = start(c.a);
    const t = start(c.b);
    let d = Math.abs(Math.atan2(q[1] - p[1], q[0] - p[0]) - Math.atan2(t[1] - s[1], t[0] - s[0]));
    if (d > Math.PI) d = 2 * Math.PI - d;
    d /= Math.PI / 4;
    return cost + W.compass * d * d * Math.min(3, Math.sqrt(c.n));
  };

  /** Crossings and overlaps of two chains, apart from meeting at a shared end. */
  const pair = (i: number, j: number): number => {
    const a = g.chains[i];
    const b = g.chains[j];
    const ra = routes[i];
    const rb = routes[j];
    const ba = boxes[i];
    const bb = boxes[j];
    if (!a || !b || !ra || !rb || !ba || !bb || apart(ba, bb, 0)) return 0;
    const ends = [a.a, a.b].filter((e) => e === b.a || e === b.b).map(node);
    let cost = 0;
    for (let x = 1; x < ra.length; x++) {
      const p = ra[x - 1] ?? O;
      const q = ra[x] ?? O;
      for (let y = 1; y < rb.length; y++) {
        const u = rb[y - 1] ?? O;
        const v = rb[y] ?? O;
        const k = meet(p, q, u, v);
        if (k === 0) continue;
        if (k === 2) cost += W.overlap;
        else if (!ends.some((e) => (same(p, e) || same(q, e)) && (same(u, e) || same(v, e))))
          cost += W.cross;
      }
    }
    return cost;
  };

  /** A junction too close to a chain it is not on. */
  const near = (k: number, i: number): number => {
    const c = g.chains[i];
    const r = routes[i];
    const box = boxes[i];
    if (!c || !r || !box || c.a === k || c.b === k) return 0;
    const p = node(k);
    if (apart([p[0], p[1], p[0], p[1]], box, GAP)) return 0;
    let cost = 0;
    for (let x = 1; x < r.length; x++) {
      const d = distance(p, r[x - 1] ?? O, r[x] ?? O) / GAP;
      if (d < 0.99) cost += W.near * (1 - d) + (d < 0.1 ? 40 : 0);
    }
    return cost;
  };

  const heading = (i: number, k: number): number => {
    const r = routes[i] ?? [];
    const fromA = g.chains[i]?.a === k;
    const p = (fromA ? r[0] : r[r.length - 1]) ?? O;
    const q = (fromA ? r[1] : r[r.length - 2]) ?? O;
    return Math.round(Math.atan2(q[1] - p[1], q[0] - p[0]) / (Math.PI / 4));
  };
  const turn = (t: Graph['through'][number]): number => {
    const d = Math.abs(heading(t.a, t.node) - heading(t.b, t.node)) % 8;
    return W.turn[4 - Math.min(d, 8 - d)] ?? 0;
  };

  /** The cost of everything the given chains and junctions take part in. */
  const local = (list: readonly number[], moved: readonly number[]): number => {
    const inList = new Set(list);
    const isMoved = new Set(moved);
    const turns = new Set<number>();
    let cost = 0;
    for (const i of list) {
      cost += own(i);
      for (let j = 0; j < m; j++) if (j !== i && (j > i || !inList.has(j))) cost += pair(i, j);
      for (let k = 0; k < n; k++) if (!isMoved.has(k)) cost += near(k, i);
      for (const t of throughOf[i] ?? []) turns.add(t);
    }
    for (const t of turns) {
      const th = g.through[t];
      if (th) cost += turn(th);
    }
    for (const k of moved) {
      const p = node(k);
      const s = start(k);
      for (let i = 0; i < m; i++) cost += near(k, i);
      cost += (W.stray * ((p[0] - s[0]) ** 2 + (p[1] - s[1]) ** 2)) / GAP ** 2;
      for (let j = 0; j < n; j++) if (j !== k && same(node(j), p)) cost += W.same;
    }
    return cost;
  };

  const every = g.chains.map((_, i) => i);
  const nodes = g.at.map((_, i) => i);
  const pick = (k: number): number => Math.floor(rnd() * k);
  const copy = (): Point[] => at.map((p): Point => [p[0], p[1]]);
  let total = local(every, nodes);
  let best = { at: copy(), shape: shape.slice(), cost: total };

  const HOT = 40;
  const COLD = 0.15;
  for (let step = 0; step < steps; step++) {
    const temp = HOT * (COLD / HOT) ** (step / steps);
    const keep = (delta: number): boolean => delta <= 0 || rnd() < Math.exp(-delta / temp);
    const kind = rnd();
    if (kind < 0.008) {
      // Slide everything beyond a line by one: opens or closes space.
      const k = rnd() < 0.5 ? 0 : 1;
      const pivot = node(pick(n))[k];
      const by = rnd() < 0.5 ? 1 : -1;
      const beyond = rnd() < 0.5;
      const old = copy();
      for (const p of at) if (beyond ? p[k] >= pivot : p[k] < pivot) p[k] += by;
      every.forEach(redraw);
      const next = local(every, nodes);
      if (keep(next - total)) total = next;
      else {
        old.forEach((p, i) => (at[i] = p));
        every.forEach(redraw);
      }
    } else if (kind < 0.2) {
      const i = pick(m);
      const before = local([i], []);
      shape[i] = 1 - (shape[i] ?? 0);
      redraw(i);
      const delta = local([i], []) - before;
      if (keep(delta)) total += delta;
      else {
        shape[i] = 1 - (shape[i] ?? 0);
        redraw(i);
      }
    } else {
      const first = pick(n);
      const moved = [first];
      if (rnd() < 0.35) {
        // A neighbour goes along.
        const around = touching[first] ?? [];
        const c = g.chains[around[pick(around.length)] ?? -1];
        const other = c?.a === first ? c.b : c?.a;
        if (other !== undefined && other !== first) moved.push(other);
      }
      const reach = temp > 5 ? 2 * GAP : GAP;
      const dx = pick(2 * reach + 1) - reach;
      const dy = pick(2 * reach + 1) - reach;
      if (dx === 0 && dy === 0) continue;
      const list = [...new Set(moved.flatMap((k) => touching[k] ?? []))];
      const before = local(list, moved);
      const shapes = list.map((i) => shape[i] ?? 0);
      for (const k of moved) at[k] = [node(k)[0] + dx, node(k)[1] + dy];
      for (const i of list) {
        if (rnd() < 0.3) shape[i] = 1 - (shape[i] ?? 0);
        redraw(i);
      }
      const delta = local(list, moved) - before;
      if (keep(delta)) total += delta;
      else {
        for (const k of moved) at[k] = [node(k)[0] - dx, node(k)[1] - dy];
        list.forEach((i, x) => {
          shape[i] = shapes[x] ?? 0;
          redraw(i);
        });
      }
    }
    if (temp < 3 && total < best.cost - 1e-6)
      best = { at: copy(), shape: shape.slice(), cost: total };
  }
  best.at.forEach((p, i) => (at[i] = p));
  best.shape.forEach((s, i) => (shape[i] = s));
  every.forEach(redraw);
  return { at, routes, cost: local(every, nodes) };
}

/** Each start position's own grid cell: the nearest free one. */
function cells(start: readonly Point[]): Point[] {
  const taken = new Set<string>();
  return start.map(([x, y]) => {
    for (let r = 0; ; r++) {
      for (let dx = -r; dx <= r; dx++) {
        for (let dy = -r; dy <= r; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const p: Point = [Math.round(x) + dx, Math.round(y) + dy];
          const key = p.join();
          if (taken.has(key)) continue;
          taken.add(key);
          return p;
        }
      }
    }
  });
}
