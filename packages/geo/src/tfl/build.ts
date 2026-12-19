// Builds the TfL part of the network from Route/Sequence responses
// (docs/SPEC.md §6.1). Pure: the script does the fetching and writing.
//
// Segments are the directed pairs of consecutive stops in every stop sequence and
// ordered route. Each pair's geometry is cut from the line's lineStrings between
// the two stops' projections (within 150 m), choosing the shortest cut over all
// lineStrings; without one it falls back to a straight line, and says so.

import {
  cumulative,
  haversine,
  pathLength,
  projections,
  round5,
  simplify,
  slice,
  type LonLat,
} from '../geometry.ts';
import { cleanName } from '../names.ts';
import type { NetLine, NetPattern, NetSegment, NetStation } from '../network.ts';
import type { LineDef, Mode } from './lines.ts';
import type { RouteSequence, SeqStop } from './route-sequence.ts';

/** A stop may sit this far from its lineString (SPEC §6.1). */
export const SNAP_M = 150;
const SIMPLIFY_M = 3;
/** A cut that ends further than this from its station is extended to the station point. */
const JOIN_M = 20;
/** A cut longer than this multiple of the straight distance (and over 1 km) is reported. */
const DETOUR_RATIO = 2.5;

/** Fallback speeds including dwell, km/h (SPEC §6.4). */
const SPEED_KMH: Readonly<Record<Mode, number>> = {
  tube: 33,
  dlr: 30,
  overground: 40,
  'elizabeth-line': 50,
  tram: 20,
};

export interface LineInput {
  line: LineDef;
  data: RouteSequence;
}

export interface BuildReport {
  /** Segments drawn straight because no lineString passes both stops. */
  straight: { line: string; from: string; to: string; m: number }[];
  /** Cuts much longer than the straight distance. */
  detours: { line: string; from: string; to: string; m: number; straightM: number }[];
  /** Routes dropped because a stop is in no stop sequence. */
  skippedRoutes: { line: string; name: string; missing: string[] }[];
  uncheckedColours: string[];
}

export interface TflNetwork {
  lines: NetLine[];
  stations: NetStation[];
  segments: NetSegment[];
  geoms: number[][];
  patterns: NetPattern[];
  report: BuildReport;
}

interface Poly {
  pts: LonLat[];
  cum: number[];
}

interface Cut {
  path: LonLat[];
  m: number;
  straight: boolean;
}

function cutBetween(polys: readonly Poly[], a: LonLat, b: LonLat): Cut {
  let best: { poly: Poly; from: number; to: number; d: number; da: number; db: number } | null =
    null;
  for (const poly of polys) {
    const as = projections(poly.pts, poly.cum, a, SNAP_M);
    if (as.length === 0) continue;
    const bs = projections(poly.pts, poly.cum, b, SNAP_M);
    for (const pa of as) {
      for (const pb of bs) {
        const d = Math.abs(pb.measure - pa.measure);
        if (d < 1) continue;
        if (!best || d < best.d) {
          best = { poly, from: pa.measure, to: pb.measure, d, da: pa.distance, db: pb.distance };
        }
      }
    }
  }
  if (!best) return { path: [a, b], m: haversine(a, b), straight: true };
  // Where the station sits off the drawn track, run the cut on to the station
  // point, so a train's path ends at the station's dot.
  const path = slice(best.poly.pts, best.poly.cum, best.from, best.to);
  if (best.da > JOIN_M) path.unshift(a);
  if (best.db > JOIN_M) path.push(b);
  return { path, m: pathLength(path), straight: false };
}

function flatten(path: readonly LonLat[]): number[] {
  const out: number[] = [];
  for (const [lon, lat] of path) {
    const x = round5(lon);
    const y = round5(lat);
    if (out.length >= 2 && out[out.length - 2] === x && out[out.length - 1] === y) continue;
    out.push(x, y);
  }
  if (out.length === 2) out.push(out[0] ?? 0, out[1] ?? 0);
  return out;
}

function reverseFlat(flat: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = flat.length - 2; i >= 0; i -= 2) out.push(flat[i] ?? 0, flat[i + 1] ?? 0);
  return out;
}

const byId = <T extends { id: string }>(a: T, b: T): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function buildTflNetwork(inputs: readonly LineInput[]): TflNetwork {
  const report: BuildReport = {
    straight: [],
    detours: [],
    skippedRoutes: [],
    uncheckedColours: [],
  };

  // Stations: every stop of every sequence, one per NaPTAN id, sorted by id.
  const stops = new Map<string, { stop: SeqStop; lines: Set<number> }>();
  inputs.forEach(({ data }, li) => {
    for (const seq of data.sequences) {
      for (const stop of seq.stops) {
        const known = stops.get(stop.id);
        if (known) known.lines.add(li);
        else stops.set(stop.id, { stop, lines: new Set([li]) });
      }
    }
  });
  const stations: NetStation[] = [...stops.values()]
    .map(({ stop, lines }): NetStation => {
      const s: NetStation = {
        id: stop.id,
        name: cleanName(stop.name),
        lon: round5(stop.lon),
        lat: round5(stop.lat),
        lines: [...lines].sort((x, y) => x - y),
      };
      if (stop.parent !== null) s.parent = stop.parent;
      return s;
    })
    .sort(byId);
  const stationIdx = new Map(stations.map((s, i) => [s.id, i]));
  const at = (i: number): LonLat => {
    const s = stations[i] as NetStation;
    return [s.lon, s.lat];
  };

  const lines: NetLine[] = inputs.map(({ line }) => {
    if (!line.colourChecked) report.uncheckedColours.push(line.id);
    return { id: line.id, mode: line.mode, name: line.name, colour: line.colour };
  });

  const segments: NetSegment[] = [];
  const segIdx = new Map<string, number>();
  const geoms: number[][] = [];
  const geomIdx = new Map<string, number>();
  const patterns: NetPattern[] = [];
  const patternKeys = new Set<string>();

  inputs.forEach(({ line, data }, li) => {
    const polys: Poly[] = data.lineStrings.map((pts) => ({ pts, cum: cumulative(pts) }));
    const speed = SPEED_KMH[line.mode] / 3.6;
    // Unordered pair → the geometry, stored in the direction it was first cut.
    const pairGeom = new Map<string, { geom: number; from: number; m: number }>();
    const dirs = new Map<string, Set<string>>();

    const segment = (from: number, to: number): number => {
      const key = `${String(li)}|${String(from)}|${String(to)}`;
      const known = segIdx.get(key);
      if (known !== undefined) return known;
      const pair = from < to ? `${String(from)}|${String(to)}` : `${String(to)}|${String(from)}`;
      let g = pairGeom.get(pair);
      if (!g) {
        const a = at(from);
        const b = at(to);
        const cut = cutBetween(polys, a, b);
        const fromId = (stations[from] as NetStation).id;
        const toId = (stations[to] as NetStation).id;
        const m = Math.round(cut.m);
        if (cut.straight) report.straight.push({ line: line.id, from: fromId, to: toId, m });
        const straightM = Math.round(haversine(a, b));
        if (!cut.straight && m > 1000 && m > DETOUR_RATIO * straightM) {
          report.detours.push({ line: line.id, from: fromId, to: toId, m, straightM });
        }
        const flat = flatten(simplify(cut.path, SIMPLIFY_M));
        const fwdKey = flat.join(',');
        const revKey = reverseFlat(flat).join(',');
        let geom = geomIdx.get(fwdKey);
        let geomFrom = from;
        if (geom === undefined) {
          const shared = geomIdx.get(revKey);
          if (shared === undefined) {
            geom = geoms.length;
            geoms.push(flat);
            geomIdx.set(fwdKey, geom);
          } else {
            geom = shared;
            geomFrom = to;
          }
        }
        g = { geom, from: geomFrom, m };
        pairGeom.set(pair, g);
      }
      const idx = segments.length;
      segments.push({
        line: li,
        from,
        to,
        geom: g.geom,
        rev: g.from !== from,
        m: g.m,
        runS: Math.max(1, Math.round(g.m / speed)),
      });
      segIdx.set(key, idx);
      return idx;
    };

    for (const seq of data.sequences) {
      const ids = seq.stops.map((s) => stationIdx.get(s.id) ?? -1);
      for (let i = 0; i + 1 < ids.length; i++) {
        const a = ids[i] ?? -1;
        const b = ids[i + 1] ?? -1;
        if (a < 0 || b < 0 || a === b) continue;
        segment(a, b);
        const key = `${String(a)}|${String(b)}`;
        const set = dirs.get(key) ?? new Set<string>();
        set.add(seq.direction);
        dirs.set(key, set);
      }
    }

    for (const route of data.routes) {
      const name = cleanName(route.name);
      const missing = route.naptanIds.filter((id) => !stationIdx.has(id));
      if (missing.length > 0) {
        report.skippedRoutes.push({ line: line.id, name, missing: [...new Set(missing)] });
        continue;
      }
      const ids = route.naptanIds.map((id) => stationIdx.get(id) ?? -1);
      const path = ids.filter((id, i) => i === 0 || id !== ids[i - 1]);
      const night = route.serviceType === 'Night';
      const key = `${String(li)}|${String(night)}|${path.join(',')}`;
      if (patternKeys.has(key) || path.length < 2) continue;
      patternKeys.add(key);
      let inbound = 0;
      let outbound = 0;
      const segs: number[] = [];
      for (let i = 0; i + 1 < path.length; i++) {
        const a = path[i] ?? -1;
        const b = path[i + 1] ?? -1;
        segs.push(segment(a, b));
        const d = dirs.get(`${String(a)}|${String(b)}`);
        if (d?.has('inbound')) inbound++;
        if (d?.has('outbound')) outbound++;
      }
      const dir = inbound > outbound ? 'inbound' : outbound > inbound ? 'outbound' : '';
      patterns.push({ line: li, dir, name, night, stations: path, segs });
    }
  });

  return { lines, stations, segments, geoms, patterns, report };
}
