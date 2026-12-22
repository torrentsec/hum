// The network's line and station layers, drawn over the basemap (docs/SPEC.md §11):
// a wide, blurred, faint underlay for the glow and a thin core on top.

import type { NetworkFile } from '@hum/geo';
import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl';
import { heatGeoJson, HEAT_COLOURS, type Heat } from './live/heat.ts';
import { linesGeoJson, linksGeoJson, stationsGeoJson } from './lines.ts';
import { COLOURS } from './style.ts';
import type { View } from './ui/view.ts';

const zoomed = (...stops: number[]): ['interpolate', ['linear'], ['zoom'], ...number[]] => [
  'interpolate',
  ['linear'],
  ['zoom'],
  ...stops,
];

/** Line widths per view: the diagram's lines are bolder, as it has no map under them. */
const CORE_WIDTH = {
  map: zoomed(9, 1.1, 12, 2, 15, 4),
  diagram: zoomed(9, 1.2, 11, 2.6, 13, 5, 15, 8),
};
const EDGE_WIDTH = {
  map: zoomed(9, 2.6, 12, 4.2, 15, 6.8),
  diagram: zoomed(9, 2.4, 11, 4.4, 13, 7.4, 15, 11),
};

/** Line opacities, shown and hidden by the line filter (SPEC §11): a hidden line stays as a faint trace. */
const OPACITY = {
  'line-glow': { shown: 0.3, hidden: 0 },
  'line-heat': { shown: 0.85, hidden: 0 },
  'line-edge': { shown: 0.9, hidden: 0.08 },
  'line-core': { shown: 0.95, hidden: 0.12 },
} as const;

const STATION_OPACITY = zoomed(11, 0.35, 14, 0.7);
const STATION_RADIUS = zoomed(11, 1.2, 14, 2.8, 16, 4);
const STATION_DIAGRAM = zoomed(8, 0.8, 10, 1.6, 12, 3.2, 15, 5.5);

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
  for (const layer of ['line-glow', 'line-heat', 'line-edge', 'line-core'] as const) {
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

/** Redraws everything after the network's coordinates changed, dressed for the view (SPEC §11). */
export function drawView(map: MapLibreMap, net: NetworkFile, view: View): void {
  const diagram = view === 'diagram';
  const set = (id: string, data: Parameters<GeoJSONSource['setData']>[0]): void => {
    void map.getSource<GeoJSONSource>(id)?.setData(data);
  };
  set('hum-lines', linesGeoJson(net));
  set('hum-stations', stationsGeoJson(net));
  set('hum-station-links', linksGeoJson(net));
  // The streets and the river are of the real map only.
  for (const layer of map.getStyle().layers)
    if ('source' in layer && layer.source === 'openmaptiles')
      map.setLayoutProperty(layer.id, 'visibility', diagram ? 'none' : 'visible');
  map.setPaintProperty('line-core', 'line-width', CORE_WIDTH[view]);
  map.setPaintProperty('line-edge', 'line-width', EDGE_WIDTH[view]);
  map.setLayerZoomRange('station', diagram ? 8 : 11, 24);
  map.setPaintProperty('station', 'circle-opacity', diagram ? 0.85 : STATION_OPACITY);
  map.setPaintProperty('station', 'circle-radius', diagram ? STATION_DIAGRAM : STATION_RADIUS);
  map.setLayerZoomRange('station-name', diagram ? 10.2 : 13.5, 24);
  // Names go wherever there is room round a stop on the diagram, below it on the map.
  map.setLayoutProperty(
    'station-name',
    'text-variable-anchor',
    diagram ? ['top-left', 'bottom-left', 'top-right', 'bottom-right', 'left', 'right'] : undefined,
  );
  map.setLayoutProperty('station-name', 'text-radial-offset', diagram ? 0.8 : undefined);
  map.setPaintProperty('station-name', 'text-color', diagram ? '#b4bec9' : '#8b949e');
  map.setLayoutProperty('station-name', 'text-justify', diagram ? 'auto' : undefined);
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
  // A black line would vanish on the dark map: a light edge on both sides of it.
  map.addLayer({
    id: 'line-edge',
    type: 'line',
    source: 'hum-lines',
    filter: ['!=', ['get', 'edge'], ''],
    layout: lineLayout,
    paint: {
      'line-color': ['get', 'edge'],
      'line-width': EDGE_WIDTH.map,
      'line-opacity': OPACITY['line-edge'].shown,
    },
  });
  map.addLayer({
    id: 'line-core',
    type: 'line',
    source: 'hum-lines',
    layout: lineLayout,
    paint: {
      'line-color': ['get', 'colour'],
      'line-width': CORE_WIDTH.map,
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
      'circle-opacity': STATION_OPACITY,
      'circle-radius': STATION_RADIUS,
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
