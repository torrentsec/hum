// Builds the TfL part of the network from Route/Sequence responses
// (docs/SPEC.md §6.1). Pure: the script does the fetching and writing.
//
// Segments are the directed pairs of consecutive stops in every stop sequence and
// ordered route. Each pair's geometry follows OpenStreetMap track when a `track`
// router is given (src/osm/track.ts). Otherwise, or where it finds no path, it is
// cut from the line's lineStrings between the two stops' projections (within
// 150 m), choosing the shortest cut over all lineStrings; TfL's lineStrings join
// station points with straight lines. Without a cut it is a straight line. The
// report says which pairs fell back.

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
import type { TrackCut } from '../osm/track.ts';
import type { LineDef, Mode } from './lines.ts';
import type { RouteSequence, SeqStop } from './route-sequence.ts';

/** A stop may sit this far from its lineString (SPEC §6.1). */
export const SNAP_M = 150;
const SIMPLIFY_M = 3;
/**
 * Every geometry starts and ends exactly on its stations' points, so a train at
 * fraction 0 or 1 sits on the station dot. A path ending within JOIN_M of a station
 * has its end moved onto the point; a farther one is extended to it.
 */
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

/** Finds a station pair's path on real track, or null (src/osm/track.ts). */
export type TrackRouter = (line: LineDef, a: LonLat, b: LonLat) => TrackCut | null;

export interface BuildOptions {
  track?: TrackRouter;
}

export interface BuildReport {
  /** Station pairs drawn from OSM track. */
  osm: number;
  /** Pairs the track router found no path for, drawn from TfL's lineStrings instead. */
  osmMissing: { line: string; from: string; to: string }[];
  /** Segments drawn straight because no lineString passes both stops. */
  straight: { line: string; from: string; to: string; m: number }[];
  /** Cuts much longer than the straight distance. */
  detours: { line: string; from: string; to: string; m: number; straightM: number }[];
  /** Routes dropped because a stop is in none of the line's own stop sequences. */
  skippedRoutes: { line: string; name: string; missing: string[] }[];
  uncheckedColours: string[];
  /** Geometries with no length (both stations on one rounded point). */
  zeroLength: { line: string; from: string; to: string }[];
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
  straight: boolean;
}

/** Puts the path's ends exactly on the station points a and b (see JOIN_M). */
function endAtStations(
  path: readonly LonLat[],
  a: LonLat,
  b: LonLat,
  da: number,
  db: number,
): LonLat[] {
  const out = [...path];
  if (da > JOIN_M) out.unshift(a);
  else out[0] = a;
  if (db > JOIN_M) out.push(b);
  else out[out.length - 1] = b;
  return out;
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
  if (!best) return { path: [a, b], straight: true };
  const path = slice(best.poly.pts, best.poly.cum, best.from, best.to);
  return { path: endAtStations(path, a, b, best.da, best.db), straight: false };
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

function flatLength(flat: readonly number[]): number {
  const pts: LonLat[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) pts.push([flat[i] ?? 0, flat[i + 1] ?? 0]);
  return pathLength(pts);
}

/** "New Cross Station ↔ Highbury & Islington" → "New Cross ↔ Highbury & Islington". */
function routeName(raw: string): string {
  return cleanName(raw)
    .split('↔')
    .map((side) => cleanName(side))
    .join(' ↔ ');
}

function reverseFlat(flat: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = flat.length - 2; i >= 0; i -= 2) out.push(flat[i] ?? 0, flat[i + 1] ?? 0);
  return out;
}

const byId = <T extends { id: string }>(a: T, b: T): number =>
  a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

function fromTrack(cut: TrackCut, a: LonLat, b: LonLat): Cut {
  return { path: endAtStations(cut.path, a, b, cut.snapA, cut.snapB), straight: false };
}

export function buildTflNetwork(
  inputs: readonly LineInput[],
  options: BuildOptions = {},
): TflNetwork {
  const report: BuildReport = {
    osm: 0,
    osmMissing: [],
    straight: [],
    detours: [],
    skippedRoutes: [],
    uncheckedColours: [],
    zeroLength: [],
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
        const fromId = (stations[from] as NetStation).id;
        const toId = (stations[to] as NetStation).id;
        const onTrack = options.track?.(line, a, b) ?? null;
        if (onTrack) report.osm++;
        else if (options.track) report.osmMissing.push({ line: line.id, from: fromId, to: toId });
        const cut = onTrack ? fromTrack(onTrack, a, b) : cutBetween(polys, a, b);
        // The length of the geometry as stored, so `m` matches the drawn polyline.
        const flat = flatten(simplify(cut.path, SIMPLIFY_M));
        const m = Math.round(flatLength(flat));
        if (m === 0) report.zeroLength.push({ line: line.id, from: fromId, to: toId });
        if (cut.straight) report.straight.push({ line: line.id, from: fromId, to: toId, m });
        const straightM = Math.round(haversine(a, b));
        if (!cut.straight && m > 1000 && m > DETOUR_RATIO * straightM) {
          report.detours.push({ line: line.id, from: fromId, to: toId, m, straightM });
        }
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

    const ownStops = new Set(data.sequences.flatMap((seq) => seq.stops.map((stop) => stop.id)));
    for (const route of data.routes) {
      const name = routeName(route.name);
      const missing = route.naptanIds.filter((id) => !ownStops.has(id));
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
