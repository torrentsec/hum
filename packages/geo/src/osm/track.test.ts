import { describe, expect, it } from 'vitest';
import type { LonLat } from '../geometry.ts';
import type { LineDef } from '../tfl/lines.ts';
import type { OsmRail, OsmRoute, OsmWay, RailwayKind } from './overpass.ts';
import { isLineRoute, lineTrack, TrackGraph } from './track.ts';

const TUBE: LineDef = {
  id: 'test',
  mode: 'tube',
  name: 'Hammersmith & City',
  colour: '#000000',
  colourChecked: true,
};

// Two stations about 690 m apart on 51.5° N; 0.001° of latitude is about 111 m.
const A: LonLat = [-0.1, 51.5];
const B: LonLat = [-0.09, 51.5];

/** A way along `lat` from lon x0 to x1 in steps of 0.001°, node ids from `firstNode`. */
function way(
  id: number,
  kind: RailwayKind,
  x0: number,
  x1: number,
  lat: number,
  firstNode: number,
): OsmWay {
  const n = Math.round(Math.abs(x1 - x0) / 0.001);
  const step = (x1 - x0) / n;
  const geometry = Array.from({ length: n + 1 }, (_, i): LonLat => [x0 + i * step, lat]);
  return { id, kind, nodes: geometry.map((_, i) => firstNode + i), geometry };
}

const route = (ways: number[]): OsmRoute => ({
  id: 1,
  route: 'subway',
  ref: 'Hammersmith & City',
  name: 'Hammersmith & City line: Barking → Hammersmith',
  network: '',
  ways,
});

function routeOn(ways: OsmWay[], own: number[], a = A, b = B) {
  const rail: OsmRail = { ways, routes: [route(own)], skipped: 0 };
  return new TrackGraph(rail).route(lineTrack(rail, TUBE), a, b);
}

describe('isLineRoute', () => {
  const r = (over: Partial<OsmRoute>): OsmRoute => ({ ...route([]), ...over });
  it('matches by ref or by "<name> line" and by mode for DLR and trams', () => {
    expect(isLineRoute(TUBE, r({}))).toBe(true);
    expect(isLineRoute(TUBE, r({ ref: '', name: 'Hammersmith and City line: x' }))).toBe(true);
    expect(isLineRoute(TUBE, r({ ref: 'Circle', name: 'Circle line: x' }))).toBe(false);
    const dlr: LineDef = { ...TUBE, mode: 'dlr', name: 'DLR' };
    expect(
      isLineRoute(dlr, r({ route: 'light_rail', ref: 'B-L', name: 'DLR: Bank → Lewisham' })),
    ).toBe(true);
    expect(isLineRoute(dlr, r({ route: 'subway', name: 'DLR: Bank → Lewisham' }))).toBe(false);
    const tram: LineDef = { ...TUBE, mode: 'tram', name: 'Tram' };
    expect(
      isLineRoute(
        tram,
        r({ route: 'tram', ref: '4', name: 'London Trams: Elmers End → Wimbledon' }),
      ),
    ).toBe(true);
  });
});

describe('TrackGraph.route', () => {
  it("keeps to the line's own track over a nearer parallel one", () => {
    const other = way(2, 'rail', -0.101, -0.089, 51.5, 100); // through both stations
    const own = way(1, 'subway', -0.101, -0.089, 51.50045, 200); // 50 m north
    const cut = routeOn([other, own], [1]);
    expect(cut).not.toBeNull();
    expect(cut?.path.every(([, lat]) => lat === 51.50045)).toBe(true);
    expect(cut?.snapA).toBeCloseTo(50, -1);
    expect(cut?.path[0]?.[0]).toBeCloseTo(-0.1, 6);
    expect(cut?.path.at(-1)?.[0]).toBeCloseTo(-0.09, 6);
  });

  it('bridges a gap in the relation over track of a kind the line runs on', () => {
    const w1 = way(1, 'subway', -0.101, -0.096, 51.5, 100);
    const w2 = way(2, 'rail', -0.096, -0.093, 51.5, 105); // shares node 105 with w1
    const w3 = way(3, 'subway', -0.093, -0.089, 51.5, 108); // shares node 108 with w2
    const cut = routeOn([w1, w2, w3], [1, 3]);
    expect(cut?.path[0]).toEqual([-0.1, 51.5]);
    expect(cut?.path.at(-1)?.[0]).toBeCloseTo(-0.09, 9);
  });

  it('never runs a tube line over tram track', () => {
    const w1 = way(1, 'subway', -0.101, -0.096, 51.5, 100);
    const w2 = way(2, 'tram', -0.096, -0.093, 51.5, 105);
    const w3 = way(3, 'subway', -0.093, -0.089, 51.5, 108);
    expect(routeOn([w1, w2, w3], [1, 3])).toBeNull();
  });

  it('refuses a path much longer than the straight line', () => {
    // A 2 km loop north between two stations 690 m apart.
    const up = way(1, 'subway', -0.1, -0.1, 51.5, 100);
    up.geometry = [A, [-0.1, 51.52], [-0.09, 51.52], B];
    up.nodes = [100, 101, 102, 103];
    expect(routeOn([up], [1])).toBeNull();
  });

  it('cuts straight along one edge when both stations snap to it', () => {
    const long: OsmWay = {
      id: 1,
      kind: 'subway',
      nodes: [1, 2],
      geometry: [
        [-0.11, 51.5],
        [-0.08, 51.5],
      ],
    };
    const cut = routeOn([long], [1]);
    expect(cut?.path).toHaveLength(2);
    expect(cut?.path[0]?.[0]).toBeCloseTo(-0.1, 9);
    expect(cut?.path[1]?.[0]).toBeCloseTo(-0.09, 9);
  });

  it('finds nothing when a station is far from all track', () => {
    const own = way(1, 'subway', -0.101, -0.089, 51.5, 100);
    expect(routeOn([own], [1], A, [-0.09, 51.52])).toBeNull();
  });
});
