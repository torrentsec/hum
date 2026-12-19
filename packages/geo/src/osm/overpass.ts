// Parses an Overpass API JSON response (scripts/fetch-osm.ts) into rail ways and
// route relations. Data © OpenStreetMap contributors, ODbL (docs/SPEC.md §9).

import type { LonLat } from '../geometry.ts';

export type RailwayKind = 'rail' | 'subway' | 'light_rail' | 'tram';
const KINDS: ReadonlySet<string> = new Set<RailwayKind>(['rail', 'subway', 'light_rail', 'tram']);

export interface OsmWay {
  id: number;
  kind: RailwayKind;
  /** OSM node ids; ways that share a node id are joined there. */
  nodes: number[];
  /** One point per node. */
  geometry: LonLat[];
}

export interface OsmRoute {
  id: number;
  /** The relation's route tag: subway, train, light_rail or tram. */
  route: string;
  ref: string;
  name: string;
  network: string;
  /** Member way ids, in relation order. */
  ways: number[];
}

export interface OsmRail {
  ways: OsmWay[];
  routes: OsmRoute[];
  /** Elements dropped for a malformed or incomplete shape. */
  skipped: number;
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const str = (x: unknown): string => (typeof x === 'string' ? x : '');

function parseWay(el: Obj): OsmWay | null {
  const tags = isObj(el.tags) ? el.tags : {};
  const kind = str(tags.railway);
  if (typeof el.id !== 'number' || !KINDS.has(kind)) return null;
  if (!Array.isArray(el.nodes) || !Array.isArray(el.geometry)) return null;
  if (el.nodes.length < 2 || el.nodes.length !== el.geometry.length) return null;
  const nodes: number[] = [];
  const geometry: LonLat[] = [];
  for (let i = 0; i < el.nodes.length; i++) {
    const id: unknown = el.nodes[i];
    const g: unknown = el.geometry[i];
    if (typeof id !== 'number' || !isObj(g)) return null;
    if (typeof g.lon !== 'number' || typeof g.lat !== 'number') return null;
    nodes.push(id);
    geometry.push([g.lon, g.lat]);
  }
  return { id: el.id, kind: kind as RailwayKind, nodes, geometry };
}

function parseRoute(el: Obj): OsmRoute | null {
  const tags = isObj(el.tags) ? el.tags : {};
  if (typeof el.id !== 'number' || !Array.isArray(el.members)) return null;
  const ways: number[] = [];
  for (const m of el.members as unknown[]) {
    if (isObj(m) && m.type === 'way' && typeof m.ref === 'number') ways.push(m.ref);
  }
  return {
    id: el.id,
    route: str(tags.route),
    ref: str(tags.ref),
    name: str(tags.name),
    network: str(tags.network),
    ways,
  };
}

export function parseOverpass(body: unknown): OsmRail {
  if (!isObj(body) || !Array.isArray(body.elements)) {
    throw new Error('overpass: expected an object with an elements array');
  }
  const out: OsmRail = { ways: [], routes: [], skipped: 0 };
  for (const el of body.elements as unknown[]) {
    if (!isObj(el)) {
      out.skipped++;
      continue;
    }
    if (el.type === 'way') {
      const way = parseWay(el);
      if (way) out.ways.push(way);
      else out.skipped++;
    } else if (el.type === 'relation') {
      const route = parseRoute(el);
      if (route) out.routes.push(route);
      else out.skipped++;
    }
  }
  return out;
}
