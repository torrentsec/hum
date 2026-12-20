// The simulator's view of the committed network file: day patterns, platforms
// and interchange complexes (docs/MODELS.md §5).

import type { NetworkFile } from '@hum/geo';
import { DEFAULT_LINE, LINE_PARAMS, WALK, type LineParams } from './params.ts';

/** A platform group: one line, one direction, at one station stop. Queues live here. */
export interface Platform {
  station: number;
  line: number;
  dir: number;
}

export interface SimPattern {
  /** Index in the network file's `patterns`. */
  id: number;
  line: number;
  /** 0 inbound, 1 outbound; a pattern with no direction takes the one it shares most segments with. */
  dir: number;
  stations: number[];
  /** Run time to each stop from the first, seconds (the network's runS, dwell included). */
  offsets: number[];
}

export class SimNetwork {
  readonly net: NetworkFile;
  readonly patterns: SimPattern[];
  readonly lineParams: LineParams[];
  readonly platforms: Platform[] = [];
  /** Stations per hub group (a station without a hub is its own group). */
  readonly group: Int32Array;
  private readonly platformIndex = new Map<number, number>();
  /** patterns × stations: last position of the station in the pattern, or −1. */
  private readonly lastPos: Int16Array;
  private readonly firstPos: Int16Array;

  constructor(net: NetworkFile) {
    this.net = net;
    const S = net.stations.length;
    this.lineParams = net.lines.map((l) => LINE_PARAMS[l.id] ?? DEFAULT_LINE);

    const day = net.patterns.map((p, id) => ({ p, id })).filter(({ p }) => !p.night);
    const segDirs = new Map<number, number[]>();
    for (const { p } of day) {
      if (p.dir === '') continue;
      const d = p.dir === 'inbound' ? 0 : 1;
      for (const s of p.segs) {
        const v = segDirs.get(s) ?? [0, 0];
        v[d] = (v[d] ?? 0) + 1;
        segDirs.set(s, v);
      }
    }

    this.patterns = day.map(({ p, id }) => {
      let dir = p.dir === 'inbound' ? 0 : 1;
      if (p.dir === '') {
        let inb = 0;
        let out = 0;
        for (const s of p.segs) {
          const v = segDirs.get(s);
          inb += v?.[0] ?? 0;
          out += v?.[1] ?? 0;
        }
        dir = inb > out ? 0 : out > inb ? 1 : 2 + id;
      }
      const offsets = [0];
      let t = 0;
      for (const s of p.segs) {
        t += Math.max(30, net.segments[s]?.runS ?? 120);
        offsets.push(t);
      }
      return { id, line: p.line, dir, stations: p.stations, offsets };
    });

    const P = this.patterns.length;
    this.lastPos = new Int16Array(P * S).fill(-1);
    this.firstPos = new Int16Array(P * S).fill(-1);
    this.patterns.forEach((p, i) => {
      p.stations.forEach((s, k) => {
        if (this.firstPos[i * S + s] === -1) this.firstPos[i * S + s] = k;
        this.lastPos[i * S + s] = k;
      });
      for (const s of p.stations) this.platform(s, p.line, p.dir);
    });

    const hubIds = new Map<string, number>();
    this.group = new Int32Array(S);
    net.stations.forEach((s, i) => {
      if (s.parent === undefined) {
        this.group[i] = i;
        return;
      }
      const g = hubIds.get(s.parent);
      if (g === undefined) {
        hubIds.set(s.parent, i);
        this.group[i] = i;
      } else {
        this.group[i] = g;
      }
    });
  }

  get stationCount(): number {
    return this.net.stations.length;
  }

  /** The platform id for (station, line, dir), created on first use. */
  platform(station: number, line: number, dir: number): number {
    const key = (station * 64 + line) * 4096 + dir;
    let id = this.platformIndex.get(key);
    if (id === undefined) {
      id = this.platforms.length;
      this.platforms.push({ station, line, dir });
      this.platformIndex.set(key, id);
    }
    return id;
  }

  findPlatform(station: number, line: number, dir: number): number | undefined {
    return this.platformIndex.get((station * 64 + line) * 4096 + dir);
  }

  /** Whether a train of pattern `p`, now at stop position `k`, still reaches `station`. */
  reachesAfter(p: number, k: number, station: number): boolean {
    return (this.lastPos[p * this.stationCount + station] ?? -1) > k;
  }

  /** Whether pattern `p` serves `from` and later `to`. */
  serves(p: number, from: number, to: number): boolean {
    const S = this.stationCount;
    const a = this.firstPos[p * S + from] ?? -1;
    return a >= 0 && (this.lastPos[p * S + to] ?? -1) > a;
  }

  sameGroup(a: number, b: number): boolean {
    return this.group[a] === this.group[b];
  }

  /** Walk time between two stops for an interchange. */
  walk(a: number, b: number): number {
    if (a === b) return WALK.sameStation;
    return WALK.sameHub;
  }
}
