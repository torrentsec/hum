import { describe, expect, it } from 'vitest';
import { haversine, type LonLat } from '../geometry.ts';
import { buildTflNetwork, type LineInput } from './build.ts';
import type { LineDef } from './lines.ts';
import type { RouteSequence, SeqStop } from './route-sequence.ts';

const LINE: LineDef = {
  id: 'testline',
  mode: 'tube',
  name: 'Test',
  colour: '#000000',
  colourChecked: true,
};

const stop = (id: string, lon: number, lat = 51.5): SeqStop => ({
  id,
  name: `${id} Underground Station`,
  lon,
  lat,
  parent: null,
});

// A straight track east along 51.5 with stops A (0), B (0.01), C (0.02).
const A = stop('A', 0);
const B = stop('B', 0.01);
const C = stop('C', 0.02);
const track: LonLat[] = Array.from({ length: 21 }, (_, i): LonLat => [i * 0.001, 51.5]);

function input(over: Partial<RouteSequence> = {}): LineInput {
  return {
    line: LINE,
    data: {
      lineId: LINE.id,
      lineStrings: [track],
      sequences: [
        { direction: 'outbound', serviceType: 'Regular', stops: [A, B, C] },
        { direction: 'inbound', serviceType: 'Regular', stops: [C, B, A] },
      ],
      routes: [
        { name: 'A  &harr;  C ', serviceType: 'Regular', naptanIds: ['A', 'B', 'C'] },
        { name: 'C &harr; A', serviceType: 'Regular', naptanIds: ['C', 'B', 'A'] },
        { name: 'C &harr; B', serviceType: 'Night', naptanIds: ['C', 'B'] },
      ],
      ...over,
    },
  };
}

describe('buildTflNetwork', () => {
  it('builds stations, directed segments sharing geometry, and patterns', () => {
    const net = buildTflNetwork([input()]);
    expect(net.stations.map((s) => [s.id, s.name, s.lines])).toEqual([
      ['A', 'A', [0]],
      ['B', 'B', [0]],
      ['C', 'C', [0]],
    ]);
    expect(net.segments).toHaveLength(4);
    expect(net.geoms).toHaveLength(2);
    const ab = net.segments.find((s) => s.from === 0 && s.to === 1);
    const ba = net.segments.find((s) => s.from === 1 && s.to === 0);
    expect(ab?.geom).toBe(ba?.geom);
    expect([ab?.rev, ba?.rev]).toEqual([false, true]);
    // A straight track simplifies to its two ends.
    expect(net.geoms[ab?.geom ?? -1]).toEqual([0, 51.5, 0.01, 51.5]);
    const metres = Math.round(haversine([0, 51.5], [0.01, 51.5]));
    expect(ab?.m).toBe(metres);
    expect(ab?.runS).toBe(Math.round(metres / (33 / 3.6)));
    expect(net.patterns.map((p) => [p.name, p.dir, p.night, p.stations])).toEqual([
      ['A ↔ C', 'outbound', false, [0, 1, 2]],
      ['C ↔ A', 'inbound', false, [2, 1, 0]],
      ['C ↔ B', 'inbound', true, [2, 1]],
    ]);
    expect(net.report).toEqual({
      osm: 0,
      osmMissing: [],
      straight: [],
      detours: [],
      skippedRoutes: [],
      uncheckedColours: [],
      zeroLength: [],
    });
  });

  it('draws a straight segment, and reports it, when no lineString passes a stop', () => {
    const far = stop('F', 0.03, 51.51); // ≈ 1.1 km north of the track's end
    const net = buildTflNetwork([
      input({
        sequences: [{ direction: 'outbound', serviceType: 'Regular', stops: [C, far] }],
        routes: [],
      }),
    ]);
    expect(net.report.straight).toEqual([
      {
        line: 'testline',
        from: 'C',
        to: 'F',
        m: Math.round(haversine([0.02, 51.5], [0.03, 51.51])),
      },
    ]);
  });

  it('runs a cut on to a station that sits off the track', () => {
    const off = stop('B', 0.01, 51.5003); // ≈ 33 m north of the track
    const net = buildTflNetwork([
      input({
        sequences: [{ direction: 'outbound', serviceType: 'Regular', stops: [A, off] }],
        routes: [],
      }),
    ]);
    expect(net.geoms[0]?.slice(-4)).toEqual([0.01, 51.5, 0.01, 51.5003]);
  });

  it('moves a path end within 20 m onto the station point', () => {
    const near = stop('B', 0.01, 51.5001); // ≈ 11 m north of the track
    const net = buildTflNetwork([
      input({
        sequences: [{ direction: 'outbound', serviceType: 'Regular', stops: [A, near] }],
        routes: [],
      }),
    ]);
    const g = net.geoms[0] ?? [];
    expect([g[0], g[1], g.at(-2), g.at(-1)]).toEqual([0, 51.5, 0.01, 51.5001]);
    // m is the stored polyline's own length.
    expect(g).toEqual([0, 51.5, 0.009, 51.5, 0.01, 51.5001]);
    const stored = haversine([0, 51.5], [0.009, 51.5]) + haversine([0.009, 51.5], [0.01, 51.5001]);
    expect(net.segments[0]?.m).toBe(Math.round(stored));
  });

  it('skips a route that names a stop only another line has', () => {
    const other: LineInput = {
      line: { ...LINE, id: 'other' },
      data: {
        lineId: 'other',
        lineStrings: [track],
        sequences: [{ direction: 'outbound', serviceType: 'Regular', stops: [A, B] }],
        routes: [{ name: 'A to C', serviceType: 'Regular', naptanIds: ['A', 'B', 'C'] }],
      },
    };
    const net = buildTflNetwork([input({ routes: [] }), other]);
    expect(net.patterns).toEqual([]);
    expect(net.report.skippedRoutes).toEqual([{ line: 'other', name: 'A to C', missing: ['C'] }]);
  });

  it('cleans both ends of a route name', () => {
    const net = buildTflNetwork([
      input({
        routes: [
          {
            name: 'A Rail Station &harr; C Underground Station',
            serviceType: 'Regular',
            naptanIds: ['A', 'B', 'C'],
          },
        ],
      }),
    ]);
    expect(net.patterns[0]?.name).toBe('A ↔ C');
  });

  it("reuses another line's geometry in reverse and marks the segment rev", () => {
    const backwards: LineInput = {
      line: { ...LINE, id: 'backwards' },
      data: {
        lineId: 'backwards',
        lineStrings: [track],
        sequences: [{ direction: 'inbound', serviceType: 'Regular', stops: [C, B, A] }],
        routes: [],
      },
    };
    const net = buildTflNetwork([input({ routes: [] }), backwards]);
    const bc = net.segments.find((s) => s.line === 0 && s.from === 1 && s.to === 2);
    const cb = net.segments.find((s) => s.line === 1 && s.from === 2 && s.to === 1);
    expect(bc?.rev).toBe(false);
    expect(cb?.geom).toBe(bc?.geom);
    expect(cb?.rev).toBe(true);
    expect(net.geoms).toHaveLength(2);
  });

  it('skips a route that names a stop no sequence has', () => {
    const net = buildTflNetwork([
      input({ routes: [{ name: 'A to X', serviceType: 'Regular', naptanIds: ['A', 'X'] }] }),
    ]);
    expect(net.patterns).toEqual([]);
    expect(net.report.skippedRoutes).toEqual([
      { line: 'testline', name: 'A to X', missing: ['X'] },
    ]);
  });

  it('takes geometry from the track router, joining a far station, and falls back without one', () => {
    // The router knows A–B: a bend 50 m north, ending 30 m short of B's point.
    const bend: LonLat[] = [
      [0, 51.5],
      [0.005, 51.50045],
      [0.0096, 51.5],
    ];
    const net = buildTflNetwork([input()], {
      track: (line, a, b) => {
        expect(line.id).toBe('testline');
        const ab = a[0] === 0 && b[0] === 0.01;
        const ba = a[0] === 0.01 && b[0] === 0;
        if (ab) return { path: bend, snapA: 0, snapB: 28 };
        if (ba) return { path: [...bend].reverse(), snapA: 28, snapB: 0 };
        return null;
      },
    });
    const ab = net.segments.find((s) => s.from === 0 && s.to === 1);
    expect(net.geoms[ab?.geom ?? -1]).toEqual([0, 51.5, 0.005, 51.50045, 0.0096, 51.5, 0.01, 51.5]);
    expect(ab?.m).toBeGreaterThan(Math.round(haversine([0, 51.5], [0.01, 51.5])));
    // B–C has no track path, so it comes from the lineString, and is reported once.
    expect(net.report.osm).toBe(1);
    expect(net.report.osmMissing).toEqual([{ line: 'testline', from: 'B', to: 'C' }]);
    const bc = net.segments.find((s) => s.from === 1 && s.to === 2);
    expect(net.geoms[bc?.geom ?? -1]).toEqual([0.01, 51.5, 0.02, 51.5]);
  });

  it('shares identical geometry across lines and records both lines on shared stops', () => {
    const other: LineInput = { ...input(), line: { ...LINE, id: 'other', colourChecked: false } };
    const net = buildTflNetwork([input(), other]);
    expect(net.geoms).toHaveLength(2);
    expect(net.stations[0]?.lines).toEqual([0, 1]);
    expect(net.report.uncheckedColours).toEqual(['other']);
  });
});
