// The schematic as a file for the web app (docs/SPEC.md §6.6): the network's
// stations and segments, placed by `schematic.ts` and drawn with lines that share
// track side by side. Same indexes as the network file it was built from.

import type { NetworkFile } from './network.ts';
import { anneal, GAP, lengthOf, type Graph, type Point } from './schematic.ts';

export interface DiagramFile {
  v: 1;
  /** Hash of the network file its indexes belong to. */
  net: string;
  /** Per station, [lon, lat]: a place on the drawing, not on Earth. */
  stations: Point[];
  /** Flat `[lon, lat, …]`, as in the network file. */
  geoms: number[][];
  /** Per segment, its geometry and whether that runs `to → from` (0 or 1). */
  segs: [geom: number, rev: number][];
}

/** Degrees of longitude per grid cell: stations come out about as far apart as in inner London. */
const CELL = 0.0066;
/** Where the drawing's middle goes. */
const MIDDLE: Point = [-0.1, 51.5];
/** Distance between two lines side by side, in grid cells. */
const LANE = 0.22;
/** How much the busy centre is opened up before the layout starts. */
const SPREAD = GAP * 10.5;

interface Chain {
  a: number;
  b: number;
  mid: number[];
  lines: number[];
}

const pairKey = (a: number, b: number): string =>
  a < b ? `${String(a)}-${String(b)}` : `${String(b)}-${String(a)}`;

/** Stops joined by track, as complexes: `home` gives each station's. */
function chainsOf(net: NetworkFile, home: ArrayLike<number>): Chain[] {
  const lines = new Map<string, Set<number>>();
  const next = new Map<number, Set<number>>();
  for (const s of net.segments) {
    const a = home[s.from] ?? -1;
    const b = home[s.to] ?? -1;
    if (a === b) continue;
    const key = pairKey(a, b);
    lines.set(key, (lines.get(key) ?? new Set()).add(s.line));
    next.set(a, (next.get(a) ?? new Set()).add(b));
    next.set(b, (next.get(b) ?? new Set()).add(a));
  }
  const on = (a: number, b: number): number[] =>
    [...(lines.get(pairKey(a, b)) ?? [])].sort((x, y) => x - y);
  // A junction: not simply between two stops, or where the lines change.
  const junctions = new Set<number>();
  for (const [k, around] of next) {
    const [x, y] = [...around];
    if (around.size !== 2 || x === undefined || y === undefined) junctions.add(k);
    else if (on(k, x).join() !== on(k, y).join()) junctions.add(k);
  }
  for (;;) {
    const out: Chain[] = [];
    const used = new Set<string>();
    for (const j of junctions) {
      for (const first of next.get(j) ?? []) {
        if (used.has(pairKey(j, first))) continue;
        used.add(pairKey(j, first));
        const mid: number[] = [];
        let prev = j;
        let cur = first;
        while (!junctions.has(cur)) {
          mid.push(cur);
          const onward = [...(next.get(cur) ?? [])].find((x) => x !== prev);
          if (onward === undefined) break;
          used.add(pairKey(cur, onward));
          prev = cur;
          cur = onward;
        }
        out.push({ a: j, b: cur, mid, lines: on(j, first) });
      }
    }
    // A loop back to its own start needs corners to go round by.
    const loops = out.filter((c) => c.a === c.b);
    if (loops.length === 0) return out;
    for (const c of loops)
      for (const k of [1, 2]) {
        const corner = c.mid[Math.floor((k * c.mid.length) / 3)];
        if (corner !== undefined) junctions.add(corner);
      }
  }
}

/** Unit left-hand normal of the stroke p → q. */
function normal(p: Point, q: Point): Point {
  const l = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
  return [-(q[1] - p[1]) / l, (q[0] - p[0]) / l];
}

/** Where a lane `a` off one stroke meets the lane `b` off the next (normals n, m), from their corner. */
function joint(n: Point, a: number, m: Point, b: number): Point {
  const det = n[0] * m[1] - n[1] * m[0];
  if (Math.abs(det) > 0.3) {
    const x = (a * m[1] - b * n[1]) / det;
    const y = (b * n[0] - a * m[0]) / det;
    if (Math.hypot(x, y) < 6 * LANE) return [x, y];
  }
  return [(n[0] * a + m[0] * b) / 2, (n[1] * a + m[1] * b) / 2];
}

export interface DiagramOptions {
  steps: number;
  seed: number;
}

/**
 * Lays the network out. `home` maps each station to its complex, so an
 * interchange is one point.
 */
export function buildDiagram(
  net: NetworkFile,
  home: ArrayLike<number>,
  { steps, seed }: DiagramOptions,
): { file: DiagramFile; cost: number } {
  const chains = chainsOf(net, home);
  const ids = [...new Set(chains.flatMap((c) => [c.a, c.b]))];
  const index = new Map(ids.map((id, i) => [id, i]));
  const ix = (id: number): number => index.get(id) ?? -1;

  // Start from the real places, with distances from the centre squeezed as they grow.
  const first = new Map<number, { lon: number; lat: number }>();
  net.stations.forEach((s, i) => {
    const h = home[i] ?? -1;
    if (!first.has(h)) first.set(h, s);
  });
  const start = ids.map((id): Point => {
    const s = first.get(id) ?? { lon: 0, lat: 0 };
    const x = (s.lon + 0.12) * 69.3;
    const y = (s.lat - 51.512) * 111.3;
    const r = Math.hypot(x, y) || 1e-6;
    const k = (SPREAD * Math.log(1 + r / 2.2)) / r;
    return [x * k, -y * k];
  });

  const chainAt = new Map<string, number>();
  chains.forEach((c, i) => {
    const seq = [c.a, ...c.mid, c.b];
    seq.slice(1).forEach((to, k) => chainAt.set(pairKey(seq[k] ?? -1, to), i));
  });
  const through = new Map<string, Graph['through'][number]>();
  for (const p of net.patterns) {
    const seq = p.stations.map((s) => home[s] ?? -1).filter((x, i, all) => x !== all[i - 1]);
    for (let k = 1; k + 1 < seq.length; k++) {
      const at = seq[k] ?? -1;
      const a = chainAt.get(pairKey(seq[k - 1] ?? -1, at));
      const b = chainAt.get(pairKey(at, seq[k + 1] ?? -1));
      if (!index.has(at) || a === undefined || b === undefined || a === b) continue;
      const key = [Math.min(a, b), Math.max(a, b), at, p.line].join();
      through.set(key, { a, b, node: ix(at) });
    }
  }
  const layout = anneal(
    {
      at: start,
      chains: chains.map((c) => ({ a: ix(c.a), b: ix(c.b), n: c.mid.length + 1 })),
      through: [...through.values()],
    },
    steps,
    seed,
  );

  // Which side of a chain its lanes count from: kept the same as lines run on from
  // one chain to the next, so they do not swap places at a junction.
  const side = new Map<number, number>();
  const links = [...through.values()].sort(
    (p, q) => shared(chains, q.a, q.b) - shared(chains, p.a, p.b),
  );
  const forward = (i: number, node: number): number => (ix(chains[i]?.a ?? -1) === node ? 1 : -1);
  for (let i = 0; i < chains.length; i++) {
    if (side.has(i)) continue;
    side.set(i, 1);
    for (let grew = true; grew;) {
      grew = false;
      for (const t of links) {
        for (const [from, to] of [
          [t.a, t.b],
          [t.b, t.a],
        ] as const) {
          const s = side.get(from);
          if (s === undefined || side.has(to)) continue;
          side.set(to, -s * forward(from, t.node) * forward(to, t.node));
          grew = true;
        }
      }
    }
  }
  /** A line's distance to the left of a chain, going from `a` to `b`. */
  const lane = (i: number, line: number): number => {
    const all = chains[i]?.lines ?? [];
    return LANE * (side.get(i) ?? 1) * (all.indexOf(line) - (all.length - 1) / 2);
  };

  // Per junction and line: how far off its middle the line's lanes meet.
  const ends = new Map<string, { n: Point; off: number }[]>();
  const endKey = (node: number, line: number): string => `${String(node)}:${String(line)}`;
  chains.forEach((c, i) => {
    const r = layout.routes[i] ?? [];
    const [p, q] = [r[0], r[1]];
    const [u, v] = [r[r.length - 2], r[r.length - 1]];
    if (!p || !q || !u || !v) return;
    for (const line of c.lines) {
      const off = lane(i, line);
      // Both as if leaving the junction, so left is the same side for all.
      for (const [id, n, o] of [
        [c.a, normal(p, q), off],
        [c.b, normal(v, u), -off],
      ] as const) {
        const key = endKey(id, line);
        ends.set(key, [...(ends.get(key) ?? []), { n, off: o }]);
      }
    }
  });
  const meeting = (id: number, line: number): Point => {
    const all = ends.get(endKey(id, line)) ?? [];
    const [p, q] = all;
    if (all.length === 2 && p && q) return joint(p.n, p.off, q.n, q.off);
    const sum = all.reduce<Point>((s, e) => [s[0] + e.n[0] * e.off, s[1] + e.n[1] * e.off], [0, 0]);
    return [sum[0] / (all.length || 1), sum[1] / (all.length || 1)];
  };

  const xs = layout.at.map((p) => p[0]);
  const ys = layout.at.map((p) => p[1]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const mercator = (lat: number): number =>
    (Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) * 180) / Math.PI;
  const round = (v: number): number => Math.round(v * 1e5) / 1e5;
  /** Square on the map: Mercator, so an angle of 45° stays one. */
  const place = (p: Point): Point => {
    const y = mercator(MIDDLE[1]) - (p[1] - cy) * CELL;
    const lat = (Math.atan(Math.exp((y * Math.PI) / 180)) * 360) / Math.PI - 90;
    return [round(MIDDLE[0] + (p[0] - cx) * CELL), round(lat)];
  };

  const geoms: number[][] = [];
  /** `line:from-to` (complexes) → its geometry and the complex it starts at. */
  const drawn = new Map<string, { geom: number; from: number }>();
  const spot = new Map<number, Point>();
  chains.forEach((c, i) => {
    const r = layout.routes[i] ?? [];
    const seq = [c.a, ...c.mid, c.b];
    const total = lengthOf(r);
    const gaps = seq.length - 1;
    const cum = [0];
    for (let k = 1; k < r.length; k++)
      cum.push((cum[k - 1] ?? 0) + lengthOf(r.slice(k - 1, k + 1)));
    seq.forEach((id, k) => {
      const p = along(r, cum, (total * k) / gaps, 0);
      spot.set(id, p);
    });
    for (const line of c.lines) {
      const off = lane(i, line);
      for (let k = 0; k < gaps; k++) {
        const d0 = (total * k) / gaps;
        const d1 = (total * (k + 1)) / gaps;
        const pts: Point[] = [];
        // At a junction the lane eases in from where the line's lanes meet.
        const ease = Math.min(0.7, (d1 - d0) / 3);
        const from = seq[k] ?? -1;
        const to = seq[k + 1] ?? -1;
        if (k === 0) {
          const m = meeting(c.a, line);
          const p = r[0] ?? [0, 0];
          pts.push([p[0] + m[0], p[1] + m[1]], along(r, cum, ease, off));
        } else pts.push(along(r, cum, d0, off));
        for (let j = 1; j + 1 < r.length; j++) {
          const d = cum[j] ?? 0;
          if (d <= d0 + 1e-6 || d >= d1 - 1e-6) continue;
          pts.push(along(r, cum, d, off));
        }
        if (k === gaps - 1) {
          const m = meeting(c.b, line);
          const p = r[r.length - 1] ?? [0, 0];
          pts.push(along(r, cum, total - ease, off), [p[0] + m[0], p[1] + m[1]]);
        } else pts.push(along(r, cum, d1, off));
        drawn.set(`${String(line)}:${pairKey(from, to)}`, { geom: geoms.length, from });
        geoms.push(pts.flatMap(place));
      }
    }
  });

  const stations = net.stations.map((_, i): Point => place(spot.get(home[i] ?? -1) ?? [cx, cy]));
  const segs = net.segments.map((s): [number, number] => {
    const a = home[s.from] ?? -1;
    const b = home[s.to] ?? -1;
    const g = drawn.get(`${String(s.line)}:${pairKey(a, b)}`);
    if (g) return [g.geom, g.from === a ? 0 : 1];
    // Track between two stops of one complex: a point.
    const p = stations[s.from] ?? MIDDLE;
    geoms.push([...p, ...p]);
    return [geoms.length - 1, 0];
  });
  return { file: { v: 1, net: net.hash, stations, geoms, segs }, cost: layout.cost };
}

/** Lines two chains have in common. */
function shared(chains: readonly Chain[], a: number, b: number): number {
  const other = new Set(chains[b]?.lines);
  return (chains[a]?.lines ?? []).filter((l) => other.has(l)).length;
}

/** The point `d` along a route, `off` to its left; on a corner, where the two lanes meet. */
function along(r: readonly Point[], cum: readonly number[], d: number, off: number): Point {
  let k = 1;
  while (k < r.length - 1 && (cum[k] ?? 0) < d - 1e-6) k++;
  const p = r[k - 1] ?? [0, 0];
  const q = r[k] ?? p;
  const n = normal(p, q);
  const after = r[k + 1];
  if (after && Math.abs((cum[k] ?? 0) - d) < 1e-6) {
    const j = joint(n, off, normal(q, after), off);
    return [q[0] + j[0], q[1] + j[1]];
  }
  const span = (cum[k] ?? 0) - (cum[k - 1] ?? 0) || 1;
  const u = (d - (cum[k - 1] ?? 0)) / span;
  return [p[0] + (q[0] - p[0]) * u + n[0] * off, p[1] + (q[1] - p[1]) * u + n[1] * off];
}
