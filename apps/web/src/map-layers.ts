// The network's line and station layers, drawn over the basemap (docs/SPEC.md §11):
// a wide, blurred, faint underlay for the glow and a thin core on top.

import type { NetworkFile } from '@hum/geo';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { linesGeoJson, stationsGeoJson } from './lines.ts';
import { COLOURS } from './style.ts';

const zoomed = (...stops: number[]): ['interpolate', ['linear'], ['zoom'], ...number[]] => [
  'interpolate',
  ['linear'],
  ['zoom'],
  ...stops,
];

export function addNetworkLayers(map: MapLibreMap, net: NetworkFile): void {
  map.addSource('hum-lines', { type: 'geojson', data: linesGeoJson(net) });
  map.addSource('hum-stations', { type: 'geojson', data: stationsGeoJson(net) });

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
      'line-opacity': 0.3,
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
      'line-opacity': 0.95,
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
      'text-field': ['get', 'name'],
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
