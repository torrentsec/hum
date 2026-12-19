import { describe, expect, it } from 'vitest';
import { loadNetwork, segmentOf } from '../src/network.ts';
import { makeNetwork, realNetworkFile } from './helpers.ts';

describe('loadNetwork', () => {
  // A line with a branch at B: A–B–C and A–B–D, both directions.
  const net = loadNetwork(
    makeNetwork([
      {
        id: 'l',
        patterns: [
          { stops: ['A', 'B', 'C'] },
          { stops: ['C', 'B', 'A'] },
          { stops: ['A', 'B', 'D'] },
        ],
      },
      { id: 'm', patterns: [{ stops: ['B', 'E'] }] },
    ]),
  );

  it('indexes stops per line, segments by pair and what follows each segment', () => {
    expect([...(net.stops[0]?.keys() ?? [])]).toEqual(['A', 'B', 'C', 'D']);
    expect([...(net.stops[1]?.keys() ?? [])]).toEqual(['B', 'E']);
    const ab = segmentOf(net, 0, 0, 1);
    const bc = segmentOf(net, 0, 1, 2);
    const bd = segmentOf(net, 0, 1, 3);
    const ba = segmentOf(net, 0, 1, 0);
    expect([ab, bc, bd, ba].every((s) => s !== undefined)).toBe(true);
    expect(segmentOf(net, 1, 0, 1)).toBeUndefined();
    // After A→B a train can go on to C or D, or back to A (the reverse runs from B too).
    expect([...(net.next[ab ?? -1] ?? [])].sort()).toEqual([bc, bd, ba].sort());
    expect([...(net.starts[0] ?? [])]).toEqual([0, 2]);
    expect([...(net.ends[0] ?? [])]).toEqual([2, 0, 3]);
    expect(net.linePatterns).toEqual([[0, 1, 2], [3]]);
  });

  it('loads the committed network file', () => {
    const real = loadNetwork(realNetworkFile());
    const northern = real.lineIdx.get('northern') ?? -1;
    expect(real.stops[northern]?.has('940GZZLUCTN')).toBe(true); // Camden Town
    expect(
      real.segments.every(
        (s, i) => real.segByPair[s.line]?.get(`${String(s.from)}>${String(s.to)}`) === i,
      ),
    ).toBe(true);
  });
});
