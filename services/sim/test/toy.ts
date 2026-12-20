// A hand-built network for unit tests: line `toy` A–B–C–D, line `toy2` from
// C' (same interchange complex as C) to F. Two minutes between stops.

import type { NetLine, NetPattern, NetSegment, NetStation, NetworkFile } from '@hum/geo';
import type { TrainRun } from '../src/trains.ts';

export function toyNetwork(): NetworkFile {
  const stations: NetStation[] = [
    { id: 'A', name: 'A', lon: -0.3, lat: 51.5, lines: [0] },
    { id: 'B', name: 'B', lon: -0.2, lat: 51.5, lines: [0] },
    { id: 'C', name: 'C', lon: -0.1, lat: 51.5, lines: [0], parent: 'HUBC' },
    { id: 'D', name: 'D', lon: 0.0, lat: 51.5, lines: [0] },
    { id: 'C2', name: 'C', lon: -0.1, lat: 51.501, lines: [1], parent: 'HUBC' },
    { id: 'F', name: 'F', lon: -0.1, lat: 51.6, lines: [1] },
  ];
  const lines: NetLine[] = [
    { id: 'toy', mode: 'tube', name: 'Toy', colour: '#ffffff' },
    { id: 'toy2', mode: 'tube', name: 'Toy 2', colour: '#ff0000' },
  ];
  const seg = (line: number, from: number, to: number): NetSegment => ({
    line,
    from,
    to,
    geom: 0,
    rev: false,
    m: 1000,
    runS: 120,
  });
  const segments = [
    seg(0, 0, 1),
    seg(0, 1, 2),
    seg(0, 2, 3),
    seg(0, 3, 2),
    seg(0, 2, 1),
    seg(0, 1, 0),
    seg(1, 4, 5),
    seg(1, 5, 4),
  ];
  const pat = (line: number, dir: NetPattern['dir'], st: number[], segs: number[]): NetPattern => ({
    line,
    dir,
    name: st.join('-'),
    night: false,
    stations: st,
    segs,
  });
  return {
    v: 1,
    hash: 'toy',
    sources: [],
    licence: 'ODbL-1.0',
    attribution: [],
    lines,
    stations,
    segments,
    geoms: [],
    patterns: [
      pat(0, 'outbound', [0, 1, 2, 3], [0, 1, 2]),
      pat(0, 'inbound', [3, 2, 1, 0], [3, 4, 5]),
      pat(1, 'outbound', [4, 5], [6]),
      pat(1, 'inbound', [5, 4], [7]),
    ],
    aliases: {},
  };
}

/** Outbound toy trains A→D every `headway` seconds from `from` to `to`. */
export function toyTrains(from: number, to: number, headway: number, cap: number): TrainRun[] {
  const out: TrainRun[] = [];
  for (let t = from, n = 0; t <= to; t += headway, n++) {
    out.push({
      id: `toy.${n}`,
      line: 0,
      dir: 1,
      stations: [0, 1, 2, 3],
      times: [t, t + 120, t + 240, t + 360],
      cap,
      coaches: 4,
    });
  }
  return out;
}
