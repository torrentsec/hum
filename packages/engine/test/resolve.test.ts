import { describe, expect, it } from 'vitest';
import { loadNetwork, segmentOf, type Network } from '../src/network.ts';
import { resolve } from '../src/resolve.ts';
import { buildTrips, type Trip } from '../src/trips.ts';
import { makeNetwork, pred, st, T0, type TestLine } from './helpers.ts';

function trip(net: Network, line: string, stops: [string, number][], over = {}): Trip {
  const trips = buildTrips(
    stops.map(([s, t]) => pred(net, line, s, t, over)),
    net,
  );
  expect(trips).toHaveLength(1);
  return trips[0] as Trip;
}

function seg(net: Network, line: string, from: string, to: string): number | undefined {
  return segmentOf(net, net.lineIdx.get(line) ?? -1, st(net, from), st(net, to));
}

const plain: TestLine = {
  id: 'l',
  patterns: [{ stops: ['A', 'B', 'C', 'D', 'E'], dir: 'outbound' }],
};

// Two branches joining at J, like the Northern line at Camden Town.
const branches: TestLine = {
  id: 'n',
  patterns: [
    { stops: ['C2', 'C1', 'J', 'B', 'A'], dir: 'inbound' },
    { stops: ['D2', 'D1', 'J', 'B', 'A'], dir: 'inbound' },
  ],
};

// Branches that differ on both sides of K: the future stops decide.
const crossing: TestLine = {
  id: 'm',
  patterns: [{ stops: ['Q1', 'X', 'K', 'C9'] }, { stops: ['Q2', 'Y', 'K', 'D9'] }],
};

const loopLine: TestLine = { id: 'c', patterns: [{ stops: ['A', 'B', 'C', 'D', 'B', 'E'] }] };

describe('resolve', () => {
  const net = loadNetwork(makeNetwork([plain, branches, crossing, loopLine]));

  it('places a train between the station before N and N', () => {
    const r = resolve(
      trip(net, 'l', [
        ['C', 60],
        ['D', 180],
        ['E', 300],
      ]),
      net,
      T0,
      null,
    );
    expect(r?.seg).toBe(seg(net, 'l', 'B', 'C'));
    expect(r?.uncertain).toBe(false);
    expect(r?.atStart).toBe(false);
  });

  it('holds a train whose next station starts the pattern on the first segment', () => {
    const r = resolve(
      trip(net, 'l', [
        ['A', 60],
        ['B', 180],
      ]),
      net,
      T0,
      null,
    );
    expect(r?.seg).toBe(seg(net, 'l', 'A', 'B'));
    expect(r?.atStart).toBe(true);
  });

  it('uses the future stops to pick a branch', () => {
    expect(
      resolve(
        trip(net, 'm', [
          ['K', 60],
          ['C9', 180],
        ]),
        net,
        T0,
        null,
      )?.seg,
    ).toBe(seg(net, 'm', 'X', 'K'));
    expect(
      resolve(
        trip(net, 'm', [
          ['K', 60],
          ['D9', 180],
        ]),
        net,
        T0,
        null,
      )?.seg,
    ).toBe(seg(net, 'm', 'Y', 'K'));
  });

  describe('after a junction, where the future stops agree', () => {
    const stops: [string, number][] = [
      ['J', 60],
      ['B', 180],
      ['A', 300],
    ];

    it('is uncertain with nothing else to go on', () => {
      const r = resolve(trip(net, 'n', stops), net, T0, null);
      expect(r?.uncertain).toBe(true);
      expect([seg(net, 'n', 'C1', 'J'), seg(net, 'n', 'D1', 'J')]).toContain(r?.seg);
    });

    it("takes the branch from last poll's next station", () => {
      const r = resolve(trip(net, 'n', stops), net, T0, { prevN: st(net, 'D1') });
      expect(r?.seg).toBe(seg(net, 'n', 'D1', 'J'));
      expect(r?.uncertain).toBe(false);
    });

    it('takes the branch named in currentLocation', () => {
      const between = resolve(trip(net, 'n', stops, { loc: 'Between C1 and J' }), net, T0, null);
      expect(between?.seg).toBe(seg(net, 'n', 'C1', 'J'));
      expect(between?.uncertain).toBe(false);
      const left = resolve(trip(net, 'n', stops, { loc: 'Left D1' }), net, T0, null);
      expect(left?.seg).toBe(seg(net, 'n', 'D1', 'J'));
    });
  });

  it('picks the occurrence of a revisited station that fits the future stops', () => {
    expect(
      resolve(
        trip(net, 'c', [
          ['B', 60],
          ['E', 180],
        ]),
        net,
        T0,
        null,
      )?.seg,
    ).toBe(seg(net, 'c', 'D', 'B'));
    expect(
      resolve(
        trip(net, 'c', [
          ['B', 60],
          ['C', 180],
        ]),
        net,
        T0,
        null,
      )?.seg,
    ).toBe(seg(net, 'c', 'A', 'B'));
  });

  it('starts a journey at N when its timing rules out a train running through', () => {
    // Some journeys start at B, others run A → B → C (like Elizabeth line
    // trains at Paddington). B is listed at a placeholder ETA in the past.
    const origin = loadNetwork(
      makeNetwork([
        {
          id: 'e',
          mode: 'elizabeth-line',
          patterns: [{ stops: ['A', 'B', 'C'] }, { stops: ['B', 'C'] }],
        },
      ]),
    );
    const at = (stops: [string, number][]) => resolve(trip(origin, 'e', stops), origin, T0, null);
    // C is 20 min off: no train left B for it ≈ 50 s ago.
    const starts = at([
      ['B', -50],
      ['C', 1200],
    ]);
    expect(starts).toMatchObject({ atStart: true, uncertain: false, fits: true });
    // C is near: running through from A or leaving B, nothing tells.
    expect(
      at([
        ['B', -50],
        ['C', 100],
      ])?.uncertain,
    ).toBe(true);
    // Only B listed: a journey not under way yet.
    expect(at([['B', -50]])).toMatchObject({ atStart: true, uncertain: false });
  });

  it('flags a next station too far off for the run to it', () => {
    const r = resolve(
      trip(net, 'l', [
        ['C', 900],
        ['D', 1020],
      ]),
      net,
      T0,
      null,
    );
    expect(r).toMatchObject({ seg: seg(net, 'l', 'B', 'C'), fits: false });
  });

  it('picks the sibling id that the pattern uses', () => {
    const sib = loadNetwork(
      makeNetwork(
        [{ id: 'x', patterns: [{ stops: ['A', 'X2', 'C'] }, { stops: ['Z', 'X1', 'Y'] }] }],
        {
          X1: 'HUBX',
          X2: 'HUBX',
        },
      ),
    );
    const r = resolve(
      trip(sib, 'x', [
        ['X1', 60],
        ['X2', 65],
        ['C', 185],
      ]),
      sib,
      T0,
      null,
    );
    expect(r?.n).toBe(st(sib, 'X2'));
    expect(r?.seg).toBe(seg(sib, 'x', 'A', 'X2'));
  });
});
