// Parses `GET /Line/{id}/Route/Sequence/all` (tfl-api skill, docs/SPEC.md §6.1)
// into the few fields the build needs. Pure. Throws a clear error on a body of
// the wrong shape: this runs at build time, where failing loudly is right.

import type { LonLat } from '../geometry.ts';

export interface SeqStop {
  id: string;
  name: string;
  lon: number;
  lat: number;
  /** `topMostParentId` when it differs from `id` (a hub grouping several modes). */
  parent: string | null;
}

export interface StopSequence {
  direction: string;
  serviceType: string;
  stops: SeqStop[];
}

export interface OrderedRoute {
  name: string;
  serviceType: string;
  naptanIds: string[];
}

export interface RouteSequence {
  lineId: string;
  lineStrings: LonLat[][];
  sequences: StopSequence[];
  routes: OrderedRoute[];
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(o: Obj, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== 'string') throw new Error(`${where}: ${key} is not a string`);
  return v;
}

function num(o: Obj, key: string, where: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new Error(`${where}: ${key} is not a number`);
  }
  return v;
}

function arr(o: Obj, key: string, where: string): unknown[] {
  const v = o[key];
  if (!Array.isArray(v)) throw new Error(`${where}: ${key} is not an array`);
  return v;
}

/** Each lineString is JSON text: `[[[lon,lat],…]]`, possibly several parts. */
function parseLineString(text: unknown, where: string): LonLat[][] {
  if (typeof text !== 'string') throw new Error(`${where}: lineString is not a string`);
  const parts: unknown = JSON.parse(text);
  if (!Array.isArray(parts)) throw new Error(`${where}: lineString is not an array`);
  return parts.map((part, i) => {
    if (!Array.isArray(part)) throw new Error(`${where}[${i}]: part is not an array`);
    return part.map((p): LonLat => {
      if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number') {
        throw new Error(`${where}[${i}]: bad coordinate`);
      }
      return [p[0], p[1]];
    });
  });
}

export function parseRouteSequence(body: unknown): RouteSequence {
  if (!isObj(body)) throw new Error('route sequence: not an object');
  const lineId = str(body, 'lineId', 'route sequence');
  const where = `route sequence ${lineId}`;
  const lineStrings = arr(body, 'lineStrings', where)
    .flatMap((t, i) => parseLineString(t, `${where} lineStrings[${i}]`))
    .filter((l) => l.length >= 2);
  const sequences = arr(body, 'stopPointSequences', where).map((s, i): StopSequence => {
    const w = `${where} stopPointSequences[${i}]`;
    if (!isObj(s)) throw new Error(`${w}: not an object`);
    return {
      direction: str(s, 'direction', w),
      serviceType: str(s, 'serviceType', w),
      stops: arr(s, 'stopPoint', w).map((p, j): SeqStop => {
        const wp = `${w}.stopPoint[${j}]`;
        if (!isObj(p)) throw new Error(`${wp}: not an object`);
        const id = str(p, 'id', wp);
        const top = p['topMostParentId'];
        return {
          id,
          name: str(p, 'name', wp),
          lon: num(p, 'lon', wp),
          lat: num(p, 'lat', wp),
          parent: typeof top === 'string' && top !== '' && top !== id ? top : null,
        };
      }),
    };
  });
  const routes = arr(body, 'orderedLineRoutes', where).map((r, i): OrderedRoute => {
    const w = `${where} orderedLineRoutes[${i}]`;
    if (!isObj(r)) throw new Error(`${w}: not an object`);
    return {
      name: str(r, 'name', w),
      serviceType: str(r, 'serviceType', w),
      naptanIds: arr(r, 'naptanIds', w).map((id, j) => {
        if (typeof id !== 'string') throw new Error(`${w}.naptanIds[${j}]: not a string`);
        return id;
      }),
    };
  });
  return { lineId, lineStrings, sequences, routes };
}
