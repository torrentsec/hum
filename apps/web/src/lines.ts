// Network file → GeoJSON for the static line layers (docs/SPEC.md §11). Pure.
// One feature per line (its distinct geometries, as a MultiLineString) and one
// point per station, so MapLibre draws each line in one pass.

import type { Mode, NetworkFile } from '@hum/geo';
import type { FeatureCollection, MultiLineString, Point, Position } from 'geojson';

export interface LineProps {
  id: string;
  mode: Mode;
  colour: string;
  /** Colour of the soft glow under the line: the line colour, or a neutral grey for near-black lines. */
  glow: string;
  /** Draw order: lower first. Tube on top. */
  order: number;
}

export interface StationProps {
  id: string;
  name: string;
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

/** The line's glow colour, also used for its train dots. */
export function glowColour(colour: string): string {
  return luminance(colour) < 0.02 ? DARK_LINE_GLOW : colour;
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
  return {
    type: 'FeatureCollection',
    features: net.stations.map((s) => ({
      type: 'Feature' as const,
      properties: { id: s.id, name: s.name },
      geometry: { type: 'Point' as const, coordinates: [s.lon, s.lat] },
    })),
  };
}
