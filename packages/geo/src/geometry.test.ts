import { describe, expect, it } from 'vitest';
import {
  cumulative,
  haversine,
  pathLength,
  projections,
  round5,
  simplify,
  slice,
  type LonLat,
} from './geometry.ts';

// A straight east-west line along latitude 51.5, about 69.4 m per 0.001° of longitude.
const M_PER_MILLIDEG = haversine([0, 51.5], [0.001, 51.5]);
const east = (n: number): LonLat[] =>
  Array.from({ length: n }, (_, i): LonLat => [i * 0.001, 51.5]);

describe('haversine', () => {
  it('measures metres on the sphere', () => {
    // High Barnet to Morden, the figure the api-scout probe cross-checked.
    expect(haversine([-0.194298, 51.650541], [-0.194839, 51.402142])).toBeCloseTo(27_621, -1);
    expect(M_PER_MILLIDEG).toBeGreaterThan(69);
    expect(M_PER_MILLIDEG).toBeLessThan(70);
  });
});

describe('projections', () => {
  it('projects onto the nearest edge with its measure along the line', () => {
    const line = east(5);
    const cum = cumulative(line);
    const [p] = projections(line, cum, [0.0025, 51.5001], 50);
    expect(p?.index).toBe(2);
    expect(p?.t).toBeCloseTo(0.5, 3);
    expect(p?.measure).toBeCloseTo(2.5 * M_PER_MILLIDEG, 0);
    expect(p?.distance).toBeCloseTo(11.1, 0);
  });

  it('returns one candidate per pass when a line passes a point twice', () => {
    // Out east along 51.5, up, and back west along 51.5001 (11 m north).
    const line: LonLat[] = [...east(4), [0.003, 51.5001], [0, 51.5001]];
    const cum = cumulative(line);
    const found = projections(line, cum, [0.0015, 51.50005], 20);
    expect(found).toHaveLength(2);
    expect(found.map((p) => p.index)).toEqual([1, 4]);
  });

  it('finds nothing beyond the tolerance', () => {
    const line = east(3);
    expect(projections(line, cumulative(line), [0.001, 51.51], 150)).toEqual([]);
  });
});

describe('slice', () => {
  it('cuts the path between two measures, either way round', () => {
    const line = east(5);
    const cum = cumulative(line);
    const m = (x: number): number => x * M_PER_MILLIDEG;
    const forward = slice(line, cum, m(0.5), m(2.5));
    expect(forward.map(([lon]) => round5(lon))).toEqual([0.0005, 0.001, 0.002, 0.0025]);
    const back = slice(line, cum, m(2.5), m(0.5));
    expect(back).toEqual([...forward].reverse());
    expect(pathLength(forward)).toBeCloseTo(m(2), 3);
  });

  it('keeps a degenerate cut as two points', () => {
    const line = east(3);
    const cum = cumulative(line);
    expect(slice(line, cum, 10, 10)).toHaveLength(2);
  });
});

describe('simplify', () => {
  it('drops points within the tolerance and keeps the ends and real bends', () => {
    const wobble: LonLat[] = [
      [0, 51.5],
      [0.001, 51.50001], // ≈ 1 m off the chord
      [0.002, 51.5],
      [0.002, 51.501], // a real corner
      [0.003, 51.501],
    ];
    expect(simplify(wobble, 3)).toEqual([
      [0, 51.5],
      [0.002, 51.5],
      [0.002, 51.501],
      [0.003, 51.501],
    ]);
  });
});

describe('round5', () => {
  it('rounds to 5 decimal places (about 1 m)', () => {
    expect(round5(-0.1942984)).toBe(-0.1943);
    expect(round5(51.6505415)).toBe(51.65054);
  });
});
