// Network file → GeoJSON for the static line layers (docs/SPEC.md §11). Pure.
// One feature per line (its distinct geometries, as a MultiLineString) and one
// point per station, so MapLibre draws each line in one pass; one label and a
// few thin links per station complex.

import { complexes } from '@hum/engine';
import type { Mode, NetStation, NetworkFile } from '@hum/geo';
import type { FeatureCollection, LineString, MultiLineString, Point, Position } from 'geojson';

export interface LineProps {
  id: string;
  mode: Mode;
  colour: string;
  /** Colour of the soft glow under the line: the line colour, or a neutral grey for near-black lines. */
  glow: string;
  /** Its light edge, or '' (most lines have none). */
  edge: string;
  /** Draw order: lower first. Tube on top. */
  order: number;
}

export interface StationProps {
  id: string;
  name: string;
  /** The complex's name on its primary stop, "" on its other stops: one label per station. */
  label: string;
}

export interface LinkProps {
  /** An Elizabeth line stop reaching a second station (drawn dashed), not stops of one hub. */
  reach: boolean;
}

const ORDER: Readonly<Record<Mode, number>> = {
  tram: 0,
  overground: 1,
  dlr: 2,
  'elizabeth-line': 3,
  tube: 4,
};

/** Relative luminance (WCAG) of `#rrggbb`. */
export function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

/** A black line (Northern) would vanish on the dark map: it keeps its colour and glows grey. */
const DARK_LINE_GLOW = '#8a9099';
/** …and is drawn with a light edge, so its own black shows. */
const DARK_LINE_EDGE = '#c3cad2';

/** The line's glow colour, also used for its train dots. */
export function glowColour(colour: string): string {
  return luminance(colour) < 0.02 ? DARK_LINE_GLOW : colour;
}

/** The edge drawn round a line too dark to see on the map (Northern), or null. */
export function edgeColour(colour: string): string | null {
  return luminance(colour) < 0.02 ? DARK_LINE_EDGE : null;
}

/** A flat `[lon, lat, …]` geometry as GeoJSON positions. */
export function positions(flat: readonly number[]): Position[] {
  const out: Position[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push([flat[i] ?? 0, flat[i + 1] ?? 0]);
  return out;
}

export function linesGeoJson(net: NetworkFile): FeatureCollection<MultiLineString, LineProps> {
  const geomsByLine = net.lines.map(() => new Set<number>());
  for (const seg of net.segments) geomsByLine[seg.line]?.add(seg.geom);
  const features = net.lines.map((line, li) => ({
    type: 'Feature' as const,
    properties: {
      id: line.id,
      mode: line.mode,
      colour: line.colour,
      glow: glowColour(line.colour),
      edge: edgeColour(line.colour) ?? '',
      order: ORDER[line.mode],
    },
    geometry: {
      type: 'MultiLineString' as const,
      coordinates: [...(geomsByLine[li] ?? [])].map((g) => positions(net.geoms[g] ?? [])),
    },
  }));
  features.sort((a, b) => a.properties.order - b.properties.order);
  return { type: 'FeatureCollection', features };
}

export function stationsGeoJson(net: NetworkFile): FeatureCollection<Point, StationProps> {
  const { list, home } = complexes(net.stations);
  return {
    type: 'FeatureCollection',
    features: net.stations.map((s, i) => {
      const c = list[home[i] ?? -1];
      const label = !c ? s.name : c.members[0] === i ? c.name : '';
      return {
        type: 'Feature' as const,
        properties: { id: s.id, name: s.name, label },
        geometry: { type: 'Point' as const, coordinates: [s.lon, s.lat] },
      };
    }),
  };
}

/** Squared distance on a local flat projection, fine for stops a few hundred metres apart. */
function dist2(a: NetStation, b: NetStation): number {
  const k = Math.cos((a.lat * Math.PI) / 180);
  return ((a.lon - b.lon) * k) ** 2 + (a.lat - b.lat) ** 2;
}

/**
 * Links between the stops of each station complex: the shortest tree over a
 * hub's stops (so Liverpool Street's three read as one station), and a dashed
 * link from a station to the Elizabeth line stop its platforms reach.
 */
export function linksGeoJson(net: NetworkFile): FeatureCollection<LineString, LinkProps> {
  const st = net.stations;
  const { list, home } = complexes(st);
  const features: FeatureCollection<LineString, LinkProps>['features'] = [];
  const link = (a: NetStation, b: NetStation, reach: boolean): void => {
    features.push({
      type: 'Feature',
      properties: { reach },
      geometry: {
        type: 'LineString',
        coordinates: [
          [a.lon, a.lat],
          [b.lon, b.lat],
        ],
      },
    });
  };
  list.forEach((c, ci) => {
    const own = c.members.filter((m) => home[m] === ci);
    // Prim's tree over the hub's own stops (a handful at most).
    const inTree = own.slice(0, 1);
    const rest = own.slice(1);
    while (rest.length > 0) {
      let best = { d: Infinity, from: -1, k: -1 };
      for (const a of inTree) {
        const sa = st[a];
        rest.forEach((b, k) => {
          const sb = st[b];
          const d = sa && sb ? dist2(sa, sb) : Infinity;
          if (d < best.d) best = { d, from: a, k };
        });
      }
      const [to] = best.k < 0 ? rest.splice(0, 1) : rest.splice(best.k, 1);
      if (to === undefined) break;
      const a = st[best.from];
      const b = st[to];
      if (a && b) link(a, b, false);
      inTree.push(to);
    }
    const primary = st[c.members[0] ?? -1];
    for (const m of c.members) {
      const s = st[m];
      if (home[m] !== ci && primary && s) link(primary, s, true);
    }
  });
  return { type: 'FeatureCollection', features };
}
