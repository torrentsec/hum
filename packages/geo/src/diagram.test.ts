import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildDiagram, type DiagramFile } from './diagram.ts';
import type { NetworkFile } from './network.ts';
import { route } from './schematic.ts';

const read = (name: string): unknown =>
  JSON.parse(
    readFileSync(new URL(`../../../apps/web/public/geo/${name}`, import.meta.url), 'utf8'),
  );

describe('route', () => {
  it('goes in strokes at multiples of 45°, with at most one bend', () => {
    expect(route([0, 0], [4, 0], 0)).toEqual([
      [0, 0],
      [4, 0],
    ]);
    expect(route([0, 0], [5, 2], 0)).toEqual([
      [0, 0],
      [2, 2],
      [5, 2],
    ]);
    expect(route([0, 0], [5, 2], 1)).toEqual([
      [0, 0],
      [3, 0],
      [5, 2],
    ]);
  });
});

describe('buildDiagram', () => {
  // A small cross: line 0 runs A–B–C–D, line 1 B–C–E beside it for a stop.
  const at = [
    [-0.2, 51.5],
    [-0.15, 51.5],
    [-0.1, 51.5],
    [-0.05, 51.52],
    [-0.05, 51.47],
  ];
  const pairs = [
    [0, 0, 1],
    [0, 1, 2],
    [0, 2, 3],
    [1, 1, 2],
    [1, 2, 4],
  ];
  const net = {
    hash: 'abc',
    stations: at.map(([lon, lat], i) => ({ id: String(i), lon, lat })),
    segments: pairs.flatMap(([line, from, to]) => [
      { line, from, to },
      { line, from: to, to: from },
    ]),
    patterns: [
      { line: 0, stations: [0, 1, 2, 3] },
      { line: 1, stations: [1, 2, 4] },
    ],
  } as unknown as NetworkFile;
  const build = () => buildDiagram(net, [0, 1, 2, 3, 4], { steps: 3000, seed: 1 }).file;

  it('repeats exactly, and gives both directions one piece of track', () => {
    const d = build();
    expect(build()).toEqual(d);
    expect(d.segs).toHaveLength(10);
    for (let i = 0; i < 10; i += 2) {
      expect(d.segs[i]?.[0]).toBe(d.segs[i + 1]?.[0]);
      expect(d.segs[i]?.[1]).not.toBe(d.segs[i + 1]?.[1]);
    }
  });

  it('draws lines on the same track side by side', () => {
    const d = build();
    const mid = (seg: number): number[] => {
      const g = d.geoms[d.segs[seg]?.[0] ?? -1] ?? [];
      return g.slice(2, 4);
    };
    expect(mid(2)).not.toEqual(mid(6)); // B–C on line 0 and on line 1
  });
});

describe('diagram.v1.json', () => {
  const net = read('network.v1.json') as NetworkFile;
  const d = read('diagram.v1.json') as DiagramFile;

  it('is built from the current network, with every station and segment placed', () => {
    expect(d.net).toBe(net.hash); // else: pnpm --filter @hum/geo build:diagram
    expect(d.stations).toHaveLength(net.stations.length);
    expect(d.segs).toHaveLength(net.segments.length);
    expect(d.segs.every(([g]) => (d.geoms[g]?.length ?? 0) >= 4)).toBe(true);
  });

  it('starts and ends every piece of track by its own stations', () => {
    const far = net.segments.filter((s, i) => {
      const [g, rev] = d.segs[i] ?? [0, 0];
      const geom = d.geoms[g] ?? [];
      const ends = [geom.slice(0, 2), geom.slice(-2)];
      const [from, to] = rev ? [ends[1], ends[0]] : ends;
      const off = (p: number[] | undefined, st: number): number =>
        Math.hypot(
          ((p?.[0] ?? 0) - (d.stations[st]?.[0] ?? 0)) * 0.62,
          (p?.[1] ?? 0) - (d.stations[st]?.[1] ?? 0),
        );
      return off(from, s.from) > 0.004 || off(to, s.to) > 0.004;
    });
    expect(far).toEqual([]);
  });
});
