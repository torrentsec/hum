import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { heatGeoJson, readHeat, sameHeat } from './heat.ts';

/** A line A–B–C both ways: segments 0 A>B, 1 B>C, 2 C>B, 3 B>A; geometry 0 is A–B, 1 is B–C. */
const net = {
  lines: [{ id: 'x', mode: 'tube', name: 'X', colour: '#ff0000' }],
  segments: [
    [0, 1, 0, false],
    [1, 2, 1, false],
    [2, 1, 1, true],
    [1, 0, 0, true],
  ].map(([from, to, geom, rev]) => ({ line: 0, from, to, geom, rev, m: 1000, runS: 100 })),
  geoms: [
    [0, 0, 0.01, 0],
    [0.01, 0, 0.02, 0.005],
  ],
} as unknown as NetworkFile;

describe('readHeat', () => {
  it('keeps pairs that name a segment and a level 1 to 3', () => {
    expect(
      readHeat(
        [
          [0, 1],
          [3, 3],
          [2, 2],
        ],
        net,
      ),
    ).toEqual([
      [0, 1],
      [3, 3],
      [2, 2],
    ]);
  });

  it('drops anything else: older servers send none, and a bad pair must not break the map', () => {
    expect(readHeat(undefined, net)).toEqual([]);
    expect(readHeat('x', net)).toEqual([]);
    expect(
      readHeat([[4, 1], [-1, 1], [0, 0], [0, 4], [0.5, 1], [1, 1.5], ['0', 1], null, [1]], net),
    ).toEqual([]);
  });
});

describe('sameHeat', () => {
  it('compares pairs in order', () => {
    expect(sameHeat([], [])).toBe(true);
    expect(sameHeat([[0, 1]], [[0, 1]])).toBe(true);
    expect(sameHeat([[0, 1]], [[0, 2]])).toBe(false);
    expect(sameHeat([[0, 1]], [[1, 1]])).toBe(false);
    expect(sameHeat([[0, 1]], [])).toBe(false);
  });
});

describe('heatGeoJson', () => {
  it('draws each heated stretch once, at the higher level of its two directions', () => {
    const fc = heatGeoJson(net, [
      [0, 1],
      [3, 2],
      [1, 1],
    ]);
    expect(fc.features).toHaveLength(2);
    expect(fc.features.map((f) => f.properties)).toEqual([
      { id: 'x', level: 2 },
      { id: 'x', level: 1 },
    ]);
    expect(fc.features[1]?.geometry.coordinates).toEqual([
      [0.01, 0],
      [0.02, 0.005],
    ]);
  });

  it('is empty when nothing glows', () => {
    expect(heatGeoJson(net, []).features).toEqual([]);
  });
});
