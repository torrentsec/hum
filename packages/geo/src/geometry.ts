// Polyline helpers for the network build (docs/SPEC.md §6.1). Pure.
// Distances are metres on a sphere; local work (projection, simplification) uses
// an equirectangular plane, which is accurate to well under 1 m at London's scale.

export type LonLat = readonly [lon: number, lat: number];

const R = 6_371_008.8;
const RAD = Math.PI / 180;

export function haversine(a: LonLat, b: LonLat): number {
  const dLat = (b[1] - a[1]) * RAD;
  const dLon = (b[0] - a[0]) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Cumulative metres at each vertex (first is 0). */
export function cumulative(line: readonly LonLat[]): number[] {
  const out = [0];
  for (let i = 1; i < line.length; i++) {
    out.push((out[i - 1] ?? 0) + haversine(line[i - 1] as LonLat, line[i] as LonLat));
  }
  return out;
}

export function pathLength(line: readonly LonLat[]): number {
  return cumulative(line).at(-1) ?? 0;
}

/** Projects to metres on a plane centred on `origin`. */
function planar(origin: LonLat): (p: LonLat) => [number, number] {
  const kx = Math.cos(origin[1] * RAD) * R * RAD;
  const ky = R * RAD;
  return (p) => [(p[0] - origin[0]) * kx, (p[1] - origin[1]) * ky];
}

export interface Projection {
  /** Edge index: the point lies between vertex `index` and `index + 1`. */
  index: number;
  /** Position along that edge, 0–1. */
  t: number;
  /** Metres from the start of the line. */
  measure: number;
  /** Metres from the point to the line. */
  distance: number;
}

/**
 * Where `p` projects onto the line, within `toleranceM`. A line that passes the
 * point more than once (a loop, an out-and-back) gives one candidate per pass:
 * the closest edge of each run of consecutive edges within the tolerance.
 */
export function projections(
  line: readonly LonLat[],
  cum: readonly number[],
  p: LonLat,
  toleranceM: number,
): Projection[] {
  const toPlane = planar(p);
  const out: Projection[] = [];
  let best: Projection | null = null;
  for (let i = 0; i + 1 < line.length; i++) {
    const [ax, ay] = toPlane(line[i] as LonLat);
    const [bx, by] = toPlane(line[i + 1] as LonLat);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
    const distance = Math.hypot(ax + t * dx, ay + t * dy);
    if (distance <= toleranceM) {
      const a = cum[i] ?? 0;
      const measure = a + t * ((cum[i + 1] ?? a) - a);
      if (!best || distance < best.distance) best = { index: i, t, measure, distance };
    } else if (best) {
      out.push(best);
      best = null;
    }
  }
  if (best) out.push(best);
  return out;
}

function pointAt(line: readonly LonLat[], cum: readonly number[], measure: number): LonLat {
  let i = 0;
  while (i + 2 < line.length && (cum[i + 1] ?? 0) < measure) i++;
  const a = line[i] as LonLat;
  const b = line[i + 1] ?? a;
  const ma = cum[i] ?? 0;
  const len = (cum[i + 1] ?? ma) - ma;
  const t = len === 0 ? 0 : Math.max(0, Math.min(1, (measure - ma) / len));
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

/** The part of the line between two measures, reversed when `from > to`. Always ≥ 2 points. */
export function slice(
  line: readonly LonLat[],
  cum: readonly number[],
  from: number,
  to: number,
): LonLat[] {
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  const out: LonLat[] = [pointAt(line, cum, lo)];
  for (let i = 0; i < line.length; i++) {
    const m = cum[i] ?? 0;
    if (m > lo && m < hi) out.push(line[i] as LonLat);
  }
  out.push(pointAt(line, cum, hi));
  return from > to ? out.reverse() : out;
}

/** Douglas–Peucker with a tolerance in metres. Keeps both ends. */
export function simplify(line: readonly LonLat[], toleranceM: number): LonLat[] {
  if (line.length <= 2) return [...line];
  const toPlane = planar(line[0] as LonLat);
  const xy = line.map(toPlane);
  const keep = new Uint8Array(line.length);
  keep[0] = 1;
  keep[line.length - 1] = 1;
  const stack: [number, number][] = [[0, line.length - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop() as [number, number];
    const [ax, ay] = xy[first] as [number, number];
    const [bx, by] = xy[last] as [number, number];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy);
    let worst = -1;
    let worstD = toleranceM;
    for (let i = first + 1; i < last; i++) {
      const [px, py] = xy[i] as [number, number];
      const d =
        len === 0 ? Math.hypot(px - ax, py - ay) : Math.abs(dy * (px - ax) - dx * (py - ay)) / len;
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push([first, worst], [worst, last]);
    }
  }
  return line.filter((_, i) => keep[i] === 1);
}

/** 5 decimal places: about 1 m. */
export function round5(x: number): number {
  return Math.round(x * 1e5) / 1e5;
}
