// Where a train is drawn: a point at fraction `f` along a directed segment's
// geometry, and the forward paths between segments that let a dot glide on
// instead of jumping (docs/SPEC.md §11). Built once per network file.

import type { NetworkFile } from '@hum/geo';

/** Farthest a dot glides forward to reach its new segment before it cross-fades instead. */
export const MAX_GLIDE_HOPS = 4;

export class Tracks {
  readonly net: NetworkFile;
  /** Segment length in metres (≥ 1). */
  readonly length: Float64Array;
  /** Onward segments of the same line, without turning straight back. */
  readonly next: number[][];
  private readonly cumulative = new Map<number, Float64Array>();

  constructor(net: NetworkFile) {
    this.net = net;
    const n = net.segments.length;
    this.length = new Float64Array(n);
    const leaving = new Map<string, number[]>();
    net.segments.forEach((s, i) => {
      this.length[i] = Math.max(1, s.m);
      const key = `${String(s.line)}:${String(s.from)}`;
      leaving.set(key, [...(leaving.get(key) ?? []), i]);
    });
    this.next = net.segments.map((s) =>
      (leaving.get(`${String(s.line)}:${String(s.to)}`) ?? []).filter(
        (j) => net.segments[j]?.to !== s.from,
      ),
    );
  }

  /** The network's coordinates changed (map ↔ diagram): forget what was measured on the old ones. */
  moved(): void {
    this.cumulative.clear();
  }

  /** Writes `[lon, lat]` at fraction `f` (0..1) of segment `seg` into `out[at]`, `out[at + 1]`. */
  pointAt(seg: number, f: number, out: Float32Array, at: number): void {
    const s = this.net.segments[seg];
    const g = s ? this.net.geoms[s.geom] : undefined;
    if (!s || !g || g.length < 2) {
      out[at] = 0;
      out[at + 1] = 0;
      return;
    }
    const cum = this.cumulativeOf(s.geom, g);
    const u = Math.min(1, Math.max(0, s.rev ? 1 - f : f));
    const target = u * (cum[cum.length - 1] ?? 0);
    // Last vertex whose distance is ≤ target.
    let lo = 0;
    let hi = cum.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((cum[mid] ?? 0) <= target) lo = mid;
      else hi = mid - 1;
    }
    const i = Math.min(lo, cum.length - 2);
    const d0 = cum[i] ?? 0;
    const span = (cum[i + 1] ?? d0) - d0;
    const t = span > 0 ? (target - d0) / span : 0;
    const x0 = g[2 * i] ?? 0;
    const y0 = g[2 * i + 1] ?? 0;
    out[at] = x0 + ((g[2 * i + 2] ?? x0) - x0) * t;
    out[at + 1] = y0 + ((g[2 * i + 3] ?? y0) - y0) * t;
  }

  /**
   * Segments from `from` to `to` going forward (both included), or null when
   * `to` is not reachable within `MAX_GLIDE_HOPS`. Breadth-first: the fewest hops.
   */
  forwardPath(from: number, to: number): number[] | null {
    if (from === to) return [from];
    const prev = new Map<number, number>([[from, -1]]);
    let frontier = [from];
    for (let hop = 0; hop < MAX_GLIDE_HOPS && frontier.length > 0; hop++) {
      const nextFrontier: number[] = [];
      for (const s of frontier) {
        for (const n of this.next[s] ?? []) {
          if (prev.has(n)) continue;
          prev.set(n, s);
          if (n === to) {
            const path = [n];
            for (let p = s; p !== -1; p = prev.get(p) ?? -1) path.push(p);
            return path.reverse();
          }
          nextFrontier.push(n);
        }
      }
      frontier = nextFrontier;
    }
    return null;
  }

  /** Cumulative planar distance along a geometry (longitude scaled by cos(latitude)). */
  private cumulativeOf(geom: number, g: number[]): Float64Array {
    let cum = this.cumulative.get(geom);
    if (cum) return cum;
    const n = g.length / 2;
    cum = new Float64Array(n);
    const k = Math.cos(((g[1] ?? 51.5) * Math.PI) / 180);
    for (let i = 1; i < n; i++) {
      const dx = ((g[2 * i] ?? 0) - (g[2 * i - 2] ?? 0)) * k;
      const dy = (g[2 * i + 1] ?? 0) - (g[2 * i - 1] ?? 0);
      cum[i] = (cum[i - 1] ?? 0) + Math.hypot(dx, dy);
    }
    this.cumulative.set(geom, cum);
    return cum;
  }
}
