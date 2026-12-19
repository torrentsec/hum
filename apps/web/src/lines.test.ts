import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { linesGeoJson, luminance, stationsGeoJson } from './lines.ts';

const net: NetworkFile = {
  v: 1,
  hash: 'test',
  sources: [],
  licence: 'ODbL-1.0',
  attribution: [],
  lines: [
    { id: 'northern', mode: 'tube', name: 'Northern', colour: '#000000' },
    { id: 'tram', mode: 'tram', name: 'Tram', colour: '#84B817' },
  ],
  stations: [
    { id: 'A', name: 'Alpha', lon: 0, lat: 51.5, lines: [0] },
    { id: 'B', name: 'Beta', lon: 0.01, lat: 51.5, lines: [0, 1] },
  ],
  segments: [
    { line: 0, from: 0, to: 1, geom: 0, rev: false, m: 694, runS: 76 },
    { line: 0, from: 1, to: 0, geom: 0, rev: true, m: 694, runS: 76 },
    { line: 1, from: 1, to: 0, geom: 0, rev: true, m: 694, runS: 125 },
  ],
  geoms: [[0, 51.5, 0.01, 51.5]],
  patterns: [],
  aliases: {},
};

describe('linesGeoJson', () => {
  it('draws each geometry once per line, tube last, and gives black lines a grey glow', () => {
    const fc = linesGeoJson(net);
    expect(fc.features.map((f) => f.properties.id)).toEqual(['tram', 'northern']);
    const northern = fc.features[1];
    expect(northern?.geometry.coordinates).toEqual([
      [
        [0, 51.5],
        [0.01, 51.5],
      ],
    ]);
    expect(northern?.properties).toMatchObject({ colour: '#000000', glow: '#8a9099' });
    expect(fc.features[0]?.properties.glow).toBe('#84B817');
  });
});

describe('stationsGeoJson', () => {
  it('has one point per station', () => {
    expect(stationsGeoJson(net).features.map((f) => f.geometry.coordinates)).toEqual([
      [0, 51.5],
      [0.01, 51.5],
    ]);
  });
});

describe('luminance', () => {
  it('follows the WCAG formula', () => {
    expect(luminance('#000000')).toBe(0);
    expect(luminance('#FFFFFF')).toBeCloseTo(1, 6);
    expect(luminance('#808080')).toBeCloseTo(0.2159, 3);
  });
});
