// The network's line and station layers, drawn over the basemap (docs/SPEC.md §11):
// a wide, blurred, faint underlay for the glow and a thin core on top.

import type { NetworkFile } from '@hum/geo';
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl';
import { heatGeoJson, HEAT_COLOURS, type Heat } from './live/heat.ts';
import { linesGeoJson, linksGeoJson, stationsGeoJson } from './lines.ts';
import { COLOURS } from './style.ts';

const zoomed = (...stops: number[]): ['interpolate', ['linear'], ['zoom'], ...number[]] => [
  'interpolate',
  ['linear'],
  ['zoom'],
  ...stops,
];

/** Line opacities, shown and hidden by the line filter (SPEC §11): a hidden line stays as a faint trace. */
const OPACITY = {
  'line-glow': { shown: 0.3, hidden: 0 },
  'line-heat': { shown: 0.85, hidden: 0 },
  'line-core': { shown: 0.95, hidden: 0.12 },
} as const;

/** A paint value for a layer's opacity: one number when no line is hidden. */
export function lineOpacity(
  layer: keyof typeof OPACITY,
  hidden: readonly string[],
): number | ['case', ['in', ['get', 'id'], ['literal', string[]]], number, number] {
  const { shown, hidden: faded } = OPACITY[layer];
  if (hidden.length === 0) return shown;
  return ['case', ['in', ['get', 'id'], ['literal', [...hidden]]], faded, shown];
}

/** Fades the hidden lines' track; their trains are left out by the live layer. */
export function setHiddenLines(map: MapLibreMap, hidden: readonly string[]): void {
  for (const layer of ['line-glow', 'line-heat', 'line-core'] as const) {
    if (map.getLayer(layer))
      map.setPaintProperty(layer, 'line-opacity', lineOpacity(layer, hidden));
  }
}

/** Replaces the long gaps drawn (SPEC §5.8) with the server's latest list. */
export function setHeat(map: MapLibreMap, net: NetworkFile, heat: Heat): void {
  const source = map.getSource<GeoJSONSource>('hum-heat');
  if (source) void source.setData(heatGeoJson(net, heat));
}

/** The Lines panel's "Long gaps glow warm" checkbox. */
export function showHeat(map: MapLibreMap, on: boolean): void {
  if (map.getLayer('line-heat'))
    map.setLayoutProperty('line-heat', 'visibility', on ? 'visible' : 'none');
}

export function addNetworkLayers(map: MapLibreMap, net: NetworkFile): void {
  map.addSource('hum-lines', { type: 'geojson', data: linesGeoJson(net) });
  map.addSource('hum-heat', { type: 'geojson', data: heatGeoJson(net, []) });
  map.addSource('hum-stations', { type: 'geojson', data: stationsGeoJson(net) });
  map.addSource('hum-station-links', { type: 'geojson', data: linksGeoJson(net) });

  const lineLayout = {
    'line-cap': 'round' as const,
    'line-join': 'round' as const,
    'line-sort-key': ['get', 'order'] as ['get', string],
  };
  map.addLayer({
    id: 'line-glow',
    type: 'line',
    source: 'hum-lines',
    layout: lineLayout,
    paint: {
      'line-color': ['get', 'glow'],
      'line-width': zoomed(9, 5, 12, 9, 15, 18),
      'line-blur': zoomed(9, 4, 12, 7, 15, 14),
      'line-opacity': OPACITY['line-glow'].shown,
    },
  });
  // Long gaps: a warm glow over the line's own, under its core (SPEC §5.8).
  map.addLayer({
    id: 'line-heat',
    type: 'line',
    source: 'hum-heat',
    layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': ['get', 'level'] },
    paint: {
      'line-color': [
        'match',
        ['get', 'level'],
        1,
        HEAT_COLOURS[0],
        2,
        HEAT_COLOURS[1],
        HEAT_COLOURS[2],
      ],
      'line-width': zoomed(9, 7, 12, 13, 15, 24),
      'line-blur': zoomed(9, 4, 12, 7, 15, 14),
      'line-opacity': OPACITY['line-heat'].shown,
    },
  });
  map.addLayer({
    id: 'line-core',
    type: 'line',
    source: 'hum-lines',
    layout: lineLayout,
    paint: {
      'line-color': ['get', 'colour'],
      'line-width': zoomed(9, 1.1, 12, 2, 15, 4),
      'line-opacity': OPACITY['line-core'].shown,
    },
  });
  // Stops of one station complex, joined by a soft line under their dots.
  const link = {
    type: 'line' as const,
    source: 'hum-station-links',
    minzoom: 12,
    layout: { 'line-cap': 'round' as const },
  };
  const linkPaint = {
    'line-color': '#c9d1d9',
    'line-opacity': zoomed(12, 0.2, 14, 0.45),
    'line-width': zoomed(12, 1, 14, 2, 16, 3),
  };
  map.addLayer({
    ...link,
    id: 'station-link',
    filter: ['!', ['get', 'reach']],
    paint: linkPaint,
  });
  map.addLayer({
    ...link,
    id: 'station-reach',
    filter: ['get', 'reach'],
    layout: { 'line-cap': 'butt' }, // round caps would close up the dashes
    // Fainter: it spans a few hundred metres, and must not read as track.
    paint: {
      ...linkPaint,
      'line-opacity': zoomed(12, 0.12, 14, 0.3),
      'line-width': zoomed(12, 1, 16, 2),
      'line-dasharray': [2, 2],
    },
  });
  map.addLayer({
    id: 'station',
    type: 'circle',
    source: 'hum-stations',
    minzoom: 11,
    paint: {
      'circle-color': '#c9d1d9',
      'circle-opacity': zoomed(11, 0.35, 14, 0.7),
      'circle-radius': zoomed(11, 1.2, 14, 2.8, 16, 4),
    },
  });
  map.addLayer({
    id: 'station-name',
    type: 'symbol',
    source: 'hum-stations',
    minzoom: 13.5,
    layout: {
      'text-field': ['get', 'label'],
      'text-font': ['Noto Sans Regular'],
      'text-size': 11,
      'text-offset': [0, 0.9],
      'text-anchor': 'top',
      'text-optional': true,
    },
    paint: {
      'text-color': '#8b949e',
      'text-halo-color': COLOURS.background,
      'text-halo-width': 1.2,
    },
  });
}
