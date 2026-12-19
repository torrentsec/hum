// The basemap: a dark, label-light style over OpenFreeMap's vector tiles
// (OpenMapTiles schema; docs/SPEC.md §11). Self-hosted here as code, so its
// colours sit next to the line layers'. The basemap's own railways are hidden:
// the only rail lines on the map are ours.

import type { StyleSpecification } from 'maplibre-gl';

export const COLOURS = {
  background: '#0b0e13',
  water: '#0f1823',
  green: '#0e1411',
  building: '#11151b',
  roadMajor: '#1b2029',
  roadMinor: '#151a21',
  label: '#5d6773',
  waterLabel: '#34485e',
} as const;

const TILES = 'https://tiles.openfreemap.org';
const FONT = ['Noto Sans Regular'];

export function baseStyle(): StyleSpecification {
  return {
    version: 8,
    name: 'hum-dark',
    glyphs: `${TILES}/fonts/{fontstack}/{range}.pbf`,
    sources: {
      openmaptiles: { type: 'vector', url: `${TILES}/planet` },
    },
    layers: [
      { id: 'background', type: 'background', paint: { 'background-color': COLOURS.background } },
      {
        id: 'park',
        type: 'fill',
        source: 'openmaptiles',
        'source-layer': 'park',
        paint: { 'fill-color': COLOURS.green, 'fill-opacity': 0.8 },
      },
      {
        id: 'landcover-green',
        type: 'fill',
        source: 'openmaptiles',
        'source-layer': 'landcover',
        filter: ['in', ['get', 'class'], ['literal', ['grass', 'wood']]],
        paint: { 'fill-color': COLOURS.green, 'fill-opacity': 0.6 },
      },
      {
        id: 'water',
        type: 'fill',
        source: 'openmaptiles',
        'source-layer': 'water',
        paint: { 'fill-color': COLOURS.water },
      },
      {
        id: 'building',
        type: 'fill',
        source: 'openmaptiles',
        'source-layer': 'building',
        minzoom: 14,
        paint: { 'fill-color': COLOURS.building },
      },
      {
        id: 'road-minor',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'transportation',
        minzoom: 12,
        filter: ['in', ['get', 'class'], ['literal', ['tertiary', 'minor', 'service']]],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': COLOURS.roadMinor,
          'line-width': ['interpolate', ['linear'], ['zoom'], 12, 0.5, 16, 4],
        },
      },
      {
        id: 'road-major',
        type: 'line',
        source: 'openmaptiles',
        'source-layer': 'transportation',
        filter: [
          'in',
          ['get', 'class'],
          ['literal', ['motorway', 'trunk', 'primary', 'secondary']],
        ],
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': COLOURS.roadMajor,
          'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.4, 12, 1.2, 16, 6],
        },
      },
      {
        id: 'water-name',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'water_name',
        minzoom: 11,
        layout: {
          'text-field': ['get', 'name:en'],
          'text-font': FONT,
          'text-size': 11,
          'text-letter-spacing': 0.2,
          'symbol-placement': 'line',
        },
        paint: { 'text-color': COLOURS.waterLabel },
      },
      {
        id: 'place',
        type: 'symbol',
        source: 'openmaptiles',
        'source-layer': 'place',
        filter: ['in', ['get', 'class'], ['literal', ['city', 'town', 'suburb']]],
        layout: {
          'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']],
          'text-font': FONT,
          'text-size': ['interpolate', ['linear'], ['zoom'], 9, 10, 14, 13],
          'text-letter-spacing': 0.08,
          'text-padding': 8,
        },
        paint: {
          'text-color': COLOURS.label,
          'text-halo-color': COLOURS.background,
          'text-halo-width': 1.2,
        },
      },
    ],
  };
}
