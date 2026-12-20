// Gap heat on the map (docs/SPEC.md §5.8): the server's list of segments where
// the gap since the last train is well above what the timetable plans, as
// GeoJSON for a warm glow under the line core. Pure.

import type { NetworkFile } from '@hum/geo';
import type { FeatureCollection, LineString } from 'geojson';
import { positions } from '../lines.ts';

/** Amber, orange, red: levels 1 to 3. */
export const HEAT_COLOURS = ['#f2b84b', '#f2843a', '#e5484d'] as const;

export type Heat = [seg: number, level: number][];

export interface HeatProps {
  /** The line's id, so the line filter's opacity applies as on the track. */
  id: string;
  level: number;
}

/** A message's list, keeping only pairs that name a segment and a level 1–3 (older servers send none). */
export function readHeat(raw: unknown, net: NetworkFile): Heat {
  if (!Array.isArray(raw)) return [];
  const out: Heat = [];
  for (const e of raw as unknown[]) {
    if (!Array.isArray(e)) continue;
    const [seg, level] = e as unknown[];
    if (
      typeof seg === 'number' &&
      typeof level === 'number' &&
      Number.isInteger(seg) &&
      seg >= 0 &&
      seg < net.segments.length &&
      (level === 1 || level === 2 || level === 3)
    )
      out.push([seg, level]);
  }
  return out;
}

export function sameHeat(a: Heat, b: Heat): boolean {
  return (
    a.length === b.length &&
    a.every(([s, l], i) => {
      const o = b[i];
      return o !== undefined && o[0] === s && o[1] === l;
    })
  );
}

/**
 * One feature per line and track geometry, at the highest level on it: both
 * directions share a geometry, and one glow drawn twice would look hotter.
 */
export function heatGeoJson(
  net: NetworkFile,
  heat: Heat,
): FeatureCollection<LineString, HeatProps> {
  const top = new Map<string, { line: number; geom: number; level: number }>();
  for (const [seg, level] of heat) {
    const s = net.segments[seg];
    if (!s) continue;
    const key = `${String(s.line)}:${String(s.geom)}`;
    const had = top.get(key);
    if (!had || level > had.level) top.set(key, { line: s.line, geom: s.geom, level });
  }
  return {
    type: 'FeatureCollection',
    features: [...top.values()].map(({ line, geom, level }) => ({
      type: 'Feature' as const,
      properties: { id: net.lines[line]?.id ?? '', level },
      geometry: { type: 'LineString' as const, coordinates: positions(net.geoms[geom] ?? []) },
    })),
  };
}
