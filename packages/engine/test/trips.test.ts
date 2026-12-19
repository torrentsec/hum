import { describe, expect, it } from 'vitest';
import { loadNetwork } from '../src/network.ts';
import { buildTrips } from '../src/trips.ts';
import { makeNetwork, pred, st, T0 } from './helpers.ts';

const line = {
  id: 'l',
  patterns: [
    { stops: ['A', 'B', 'C', 'D', 'E'], dir: 'outbound' as const },
    { stops: ['E', 'D', 'C', 'B', 'A'], dir: 'inbound' as const },
  ],
};

describe('buildTrips', () => {
  const net = loadNetwork(makeNetwork([line]));
  const ids = (stations: number[]) => stations.map((s) => net.stations[s]?.id);

  it('makes one trip of one train, soonest stop first', () => {
    const trips = buildTrips(
      [
        pred(net, 'l', 'C', 180, { dest: 'E' }),
        pred(net, 'l', 'B', 60, { dest: 'E' }),
        pred(net, 'l', 'D', 300, { dest: 'E' }),
      ],
      net,
    );
    expect(trips).toHaveLength(1);
    expect(trips[0]?.key).toBe('l:101:E');
    expect(trips[0]?.stops.map((s) => ids(s.stations))).toEqual([['B'], ['C'], ['D']]);
    expect(trips[0]?.stops[0]?.eta).toBe(T0 + 60_000);
  });

  it('keeps one train whose ETAs are a few seconds out of order', () => {
    const trips = buildTrips(
      [
        pred(net, 'l', 'B', 60, { dest: 'E' }),
        pred(net, 'l', 'C', 150, { dest: 'E' }),
        pred(net, 'l', 'D', 140, { dest: 'E' }),
        pred(net, 'l', 'E', 260, { dest: 'E' }),
      ],
      net,
    );
    expect(trips.map((t) => t.stops.map((s) => ids(s.stations)[0]))).toEqual([
      ['B', 'C', 'D', 'E'],
    ]);
  });

  it('drops a train listed a second time without its vehicle id', () => {
    const trips = buildTrips(
      [
        pred(net, 'l', 'C', 60, { dest: 'E' }),
        pred(net, 'l', 'D', 180, { dest: 'E' }),
        pred(net, 'l', 'C', 65, { dest: 'E', vehicle: null }),
        pred(net, 'l', 'D', 300, { dest: 'E', vehicle: null }),
      ],
      net,
    );
    expect(trips.map((t) => t.key)).toEqual(['l:101:E']);
  });

  it('chains towards a destination no pattern reaches', () => {
    // Trains reversing at a terminus may already show where they go after the
    // next reversal (Northern line at Battersea Power Station).
    const other = loadNetwork(
      makeNetwork([
        { id: 'm', patterns: [{ stops: ['P', 'Q', 'R'] }, { stops: ['R', 'Q', 'S'] }] },
      ]),
    );
    const trips = buildTrips(
      [pred(other, 'm', 'P', 60, { dest: 'S' }), pred(other, 'm', 'Q', 180, { dest: 'S' })],
      other,
    );
    expect(trips).toHaveLength(1);
  });

  it('keeps one train listed on two platforms as one stop', () => {
    const trips = buildTrips(
      [
        pred(net, 'l', 'B', 70, { platform: 'Platform 2' }),
        pred(net, 'l', 'B', 60, { platform: 'Platform 1' }),
        pred(net, 'l', 'C', 180),
      ],
      net,
    );
    expect(trips).toHaveLength(1);
    expect(trips[0]?.stops.map((s) => ids(s.stations))).toEqual([['B'], ['C']]);
    expect(trips[0]?.stops[0]?.eta).toBe(T0 + 60_000);
    expect(trips[0]?.platform).toBe('Platform 1');
  });

  it('splits two trains that share a vehicle id', () => {
    // One train approaches D then E; the other, 2 stops behind, B then C.
    const trips = buildTrips(
      [
        pred(net, 'l', 'D', 30),
        pred(net, 'l', 'B', 60),
        pred(net, 'l', 'E', 150),
        pred(net, 'l', 'C', 180),
      ],
      net,
    );
    expect(trips.map((t) => t.stops.map((s) => ids(s.stations)[0]))).toEqual([
      ['D', 'E'],
      ['B', 'C'],
    ]);
    expect(new Set(trips.map((t) => t.key)).size).toBe(2);
  });

  it('splits by destination', () => {
    const trips = buildTrips(
      [pred(net, 'l', 'B', 60, { dest: 'E' }), pred(net, 'l', 'C', 180, { dest: 'D' })],
      net,
    );
    expect(trips).toHaveLength(2);
  });

  it('chains predictions without a vehicle id by their timing', () => {
    const x = { vehicle: null, dest: 'E', direction: 'outbound' as const };
    const trips = buildTrips(
      [
        pred(net, 'l', 'A', 60, x),
        pred(net, 'l', 'B', 180, x),
        pred(net, 'l', 'C', 300, x),
        pred(net, 'l', 'B', 100, x),
        pred(net, 'l', 'C', 220, x),
      ],
      net,
    );
    expect(trips.map((t) => t.stops.map((s) => (s.eta - T0) / 1000))).toEqual([
      [60, 180, 300],
      [100, 220],
    ]);
    expect(trips.every((t) => t.vehicle === null)).toBe(true);
  });

  it('lets a loop revisit a station within one trip', () => {
    const loop = loadNetwork(
      makeNetwork([{ id: 'c', patterns: [{ stops: ['A', 'B', 'C', 'D', 'B', 'E'] }] }]),
    );
    const trips = buildTrips(
      [
        pred(loop, 'c', 'B', 60),
        pred(loop, 'c', 'C', 180),
        pred(loop, 'c', 'D', 300),
        pred(loop, 'c', 'B', 420),
        pred(loop, 'c', 'E', 540),
      ],
      loop,
    );
    expect(trips).toHaveLength(1);
    expect(trips[0]?.stops).toHaveLength(5);
  });

  it('starts a new trip when a station repeats without a loop', () => {
    const trips = buildTrips([pred(net, 'l', 'B', 60), pred(net, 'l', 'B', 400)], net);
    expect(trips).toHaveLength(2);
  });

  it('merges a stop listed under two sibling ids', () => {
    // As at Liverpool Street: one Elizabeth line train under 910GLIVST and 910GLIVSTLL.
    const sib = loadNetwork(
      makeNetwork(
        [
          {
            id: 'x',
            patterns: [{ stops: ['A', 'X2', 'C'] }, { stops: ['Z', 'X1', 'Y'] }],
          },
        ],
        { X1: 'HUBX', X2: 'HUBX' },
      ),
    );
    const trips = buildTrips(
      [pred(sib, 'x', 'X1', 60), pred(sib, 'x', 'X2', 65), pred(sib, 'x', 'C', 185)],
      sib,
    );
    expect(trips).toHaveLength(1);
    expect(trips[0]?.stops[0]?.stations.sort()).toEqual([st(sib, 'X1'), st(sib, 'X2')].sort());
  });
});
