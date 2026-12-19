// Test helpers: synthetic networks, the real network file, recorded fixtures.
// The engine itself does no I/O; only tests read files.

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import type { Mode, NetPattern, NetSegment, NetStation, NetworkFile } from '@hum/geo';
import type { Network } from '../src/network.ts';
import type { Prediction } from '../src/normalise.ts';

export interface TestPattern {
  stops: string[];
  dir?: 'inbound' | 'outbound' | '';
  night?: boolean;
  name?: string;
}

export interface TestLine {
  id: string;
  mode?: Mode;
  patterns: TestPattern[];
}

/** Every synthetic segment's run time. */
export const TEST_RUN_S = 120;

/**
 * A network whose stations are the stop names (id = name), laid out 0.01° apart
 * east of 0°E 51.5°N in order of first use, with straight segments of TEST_RUN_S.
 * `parents` gives stations a hub id (stops TfL lists under two ids).
 */
export function makeNetwork(
  lines: TestLine[],
  parents: Readonly<Record<string, string>> = {},
): NetworkFile {
  const names: string[] = [];
  for (const l of lines)
    for (const p of l.patterns) for (const s of p.stops) if (!names.includes(s)) names.push(s);
  const stationIdx = new Map(names.map((n, i) => [n, i]));
  const stations: NetStation[] = names.map((name, i) => {
    const parent = parents[name];
    return {
      id: name,
      name,
      lon: i * 0.01,
      lat: 51.5,
      lines: [],
      ...(parent === undefined ? {} : { parent }),
    };
  });
  const segments: NetSegment[] = [];
  const geoms: number[][] = [];
  const patterns: NetPattern[] = [];
  lines.forEach((line, li) => {
    const segKey = new Map<string, number>();
    for (const p of line.patterns) {
      const ids = p.stops.map((s) => stationIdx.get(s) ?? -1);
      const segs: number[] = [];
      for (const id of ids) {
        const st = stations[id];
        if (st && !st.lines.includes(li)) st.lines.push(li);
      }
      for (let i = 0; i + 1 < ids.length; i++) {
        const from = ids[i] ?? -1;
        const to = ids[i + 1] ?? -1;
        const key = `${String(from)}>${String(to)}`;
        let seg = segKey.get(key);
        if (seg === undefined) {
          seg = segments.length;
          const a = stations[from] as NetStation;
          const b = stations[to] as NetStation;
          geoms.push([a.lon, a.lat, b.lon, b.lat]);
          segments.push({
            line: li,
            from,
            to,
            geom: geoms.length - 1,
            rev: false,
            m: 694,
            runS: TEST_RUN_S,
          });
          segKey.set(key, seg);
        }
        segs.push(seg);
      }
      patterns.push({
        line: li,
        dir: p.dir ?? '',
        name: p.name ?? `${p.stops[0] ?? ''} ↔ ${p.stops.at(-1) ?? ''}`,
        night: p.night ?? false,
        stations: ids,
        segs,
      });
    }
  });
  return {
    v: 1,
    hash: 'test',
    sources: [],
    licence: 'ODbL-1.0',
    attribution: [],
    lines: lines.map((l) => ({ id: l.id, mode: l.mode ?? 'tube', name: l.id, colour: '#000000' })),
    stations,
    segments,
    geoms,
    patterns,
    aliases: {},
  };
}

/** The committed network file the web app serves. */
export function realNetworkFile(): NetworkFile {
  const url = new URL('../../../apps/web/public/geo/network.v1.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8')) as NetworkFile;
}

export interface FixtureFrame {
  /** The tick this response belongs to (one frame per mode per tick). */
  t: string;
  mode: string;
  status: number;
  /** When the body finished arriving, on the capturing machine's clock. */
  receivedAt: string;
  /** HTTP `Date` header. */
  date: string;
  age: number;
  data: unknown[];
}

export interface Fixture {
  meta: Record<string, string>;
  frames: FixtureFrame[];
}

/** A fixture under test/fixtures/, plain or gzipped, e.g. `tfl-arrivals/x--20261219T1542Z.json.gz`. */
export function loadFixture(path: string): Fixture {
  const raw = readFileSync(new URL(`./fixtures/${path}`, import.meta.url));
  const text = path.endsWith('.gz') ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  return JSON.parse(text) as Fixture;
}

/** The fixture's ticks in order, each with its frames (one per mode). */
export function ticks(fixture: Fixture): { t: number; frames: FixtureFrame[] }[] {
  const byT = new Map<string, FixtureFrame[]>();
  for (const f of fixture.frames) byT.set(f.t, [...(byT.get(f.t) ?? []), f]);
  return [...byT].map(([t, frames]) => ({ t: Date.parse(t), frames }));
}

/** Test clock: 2026-12-19 12:00:00Z. */
export const T0 = Date.parse('2026-12-19T12:00:00Z');

/**
 * A normalised prediction on a synthetic network: `station` and `dest` by name,
 * `inS` seconds after T0.
 */
export function pred(
  net: Network,
  line: string,
  station: string,
  inS: number,
  over: Partial<Omit<Prediction, 'line' | 'station' | 'dest' | 'eta'>> & { dest?: string } = {},
): Prediction {
  const li = net.lineIdx.get(line);
  if (li === undefined) throw new Error(`no line ${line}`);
  const stops = net.stops[li];
  const st = stops?.get(station);
  if (st === undefined) throw new Error(`no station ${station} on ${line}`);
  const { dest, ...rest } = over;
  return {
    line: li,
    vehicle: '101',
    station: st,
    eta: T0 + inS * 1000,
    dest: dest === undefined ? null : (stops?.get(dest) ?? null),
    platform: null,
    direction: null,
    loc: null,
    ...rest,
  };
}

/** Station index by id on a network. */
export function st(net: Network, id: string): number {
  const i = net.stations.findIndex((s) => s.id === id);
  if (i < 0) throw new Error(`no station ${id}`);
  return i;
}

/** A tfl arrivals record with the fields the engine reads. */
export function arrival(over: Record<string, unknown>): Record<string, unknown> {
  return {
    lineId: 'l',
    vehicleId: '101',
    naptanId: 'B',
    platformName: 'Eastbound - Platform 1',
    direction: 'outbound',
    destinationNaptanId: 'D',
    currentLocation: '',
    timestamp: '2026-12-19T12:00:00Z',
    expectedArrival: '2026-12-19T12:01:00Z',
    ...over,
  };
}
