import { describe, expect, it } from 'vitest';
import { loadNetwork, sameStop, type Network } from '../src/network.ts';
import { legs, prepareTravel, type Leg } from '../src/travel.ts';
import { makeNetwork, realNetworkFile } from './helpers.ts';

/** The first implementation of `legs` (a scan of every pattern per call), kept as the reference. */
function reference(net: Network, line: number, a: number, b: number, dest: number | null): Leg[] {
  const cum = (pi: number): number[] => {
    const out = [0];
    let sum = 0;
    for (const seg of net.patterns[pi]?.segs ?? []) {
      sum += net.segments[seg]?.runS ?? 0;
      out.push(sum);
    }
    return out;
  };
  const reaches = (to: number): boolean =>
    (net.linePatterns[line] ?? []).some((pi) => {
      const stations = net.patterns[pi]?.stations ?? [];
      const i = stations.indexOf(a);
      return i >= 0 && stations.slice(i).some((s) => sameStop(net, s, to));
    });
  const found = new Map<string, Leg>();
  const to = dest !== null && reaches(dest) ? dest : null;
  for (const pi of net.linePatterns[line] ?? []) {
    const stations = net.patterns[pi]?.stations ?? [];
    const c = cum(pi);
    for (let i = 0; i < stations.length; i++) {
      if (stations[i] !== a) continue;
      const j = stations.indexOf(b, i + 1);
      if (j <= i) continue;
      if (to !== null && !stations.slice(j).some((s) => sameStop(net, s, to))) continue;
      const leg = { t: (c[j] ?? 0) - (c[i] ?? 0), hops: j - i, fromStart: i === 0 };
      found.set(`${String(leg.t)}/${String(leg.hops)}/${String(leg.fromStart)}`, leg);
    }
  }
  return [...found.values()].sort((x, y) => x.hops - y.hops || x.t - y.t);
}

/** Every station of the line, its termini and a few stations off it as destinations. */
function cases(net: Network, line: number): { a: number; b: number; dest: number | null }[] {
  const on = [
    ...new Set((net.linePatterns[line] ?? []).flatMap((pi) => net.patterns[pi]?.stations ?? [])),
  ];
  const dests = [
    null,
    ...(net.ends[line] ?? []),
    ...on.filter((_, k) => k % 11 === 5),
    net.stations.length - 1,
  ];
  const out: { a: number; b: number; dest: number | null }[] = [];
  for (const a of on) for (const b of on) for (const dest of dests) out.push({ a, b, dest });
  return out;
}

describe('legs', () => {
  it('matches the reference on every line of the real network', () => {
    const net = loadNetwork(realNetworkFile());
    let checked = 0;
    for (let line = 0; line < net.lines.length; line++) {
      for (const { a, b, dest } of cases(net, line)) {
        const want = reference(net, line, a, b, dest);
        expect(legs(net, line, a, b, dest), `${String(line)} ${String(a)}>${String(b)}`).toEqual(
          want,
        );
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(50_000);
  }, 30_000);

  it('matches the reference with sibling stops, loops and a revisited station', () => {
    const net = loadNetwork(
      makeNetwork(
        [
          {
            id: 'l',
            patterns: [
              { stops: ['A', 'B', 'C', 'D', 'B', 'E'] },
              { stops: ['E', 'B', 'D', 'C', 'B', 'A'] },
              { stops: ['A', 'B', 'C', 'X'] },
            ],
          },
        ],
        { X: 'hub', D: 'hub' },
      ),
    );
    for (const { a, b, dest } of cases(net, 0)) {
      expect(legs(net, 0, a, b, dest)).toEqual(reference(net, 0, a, b, dest));
    }
  });

  it('answers repeat calls from the memo', () => {
    const net = loadNetwork(realNetworkFile());
    prepareTravel(net);
    const [a = 0, b = 0, c = 0] = net.patterns[net.linePatterns[1]?.[0] ?? 0]?.stations ?? [];
    const first = legs(net, 1, a, b, c);
    expect(first.length).toBeGreaterThan(0);
    expect(legs(net, 1, a, b, c)).toBe(first);
    expect(legs(net, 1, b, a, null)).toBe(legs(net, 1, b, a, null));
  });
});
