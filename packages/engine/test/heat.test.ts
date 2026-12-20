import { readFileSync } from 'node:fs';
import type { HeadwayFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import {
  bytes,
  GapHeat,
  heatLevel,
  loadHeadways,
  serviceTime,
  type Headways,
} from '../src/heat.ts';
import { loadNetwork } from '../src/network.ts';
import { makeNetwork, realNetworkFile } from './helpers.ts';

const MIN = 60_000;

describe('bytes', () => {
  it('decodes standard base64, padded or not', () => {
    const raw = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 7]);
    const b64 = Buffer.from(raw).toString('base64');
    expect([...bytes(b64)]).toEqual([...raw]);
    expect([...bytes('AAE')]).toEqual([0, 1]);
    expect(() => bytes('a*b')).toThrow(/base64/);
  });
});

describe('serviceTime', () => {
  it('counts the day from 04:00 London time, in winter and summer', () => {
    // Monday 21 Dec 2026, 08:30 GMT.
    expect(serviceTime(Date.parse('2026-12-21T08:30:00Z'))).toEqual({ day: 'monThu', min: 510 });
    // Saturday 19 Dec, 01:30: still Friday's service day.
    expect(serviceTime(Date.parse('2026-12-19T01:30:00Z'))).toEqual({ day: 'fri', min: 1530 });
    // Sunday 20 Dec 03:59 belongs to Saturday; 04:00 starts Sunday.
    expect(serviceTime(Date.parse('2026-12-20T03:59:00Z')).day).toBe('sat');
    expect(serviceTime(Date.parse('2026-12-20T04:00:00Z'))).toEqual({ day: 'sun', min: 240 });
    // Wednesday 1 July 2026, 08:30 BST.
    expect(serviceTime(Date.parse('2026-07-01T07:30:00Z'))).toEqual({ day: 'monThu', min: 510 });
  });
});

describe('heatLevel', () => {
  it('needs both the ratio and the excess over the headway', () => {
    const two = 2 * MIN;
    expect(heatLevel(3 * MIN, two)).toBe(0); // 1.5× but only 1 min over
    expect(heatLevel(4 * MIN, two)).toBe(1);
    expect(heatLevel(6 * MIN, two)).toBe(2);
    expect(heatLevel(10 * MIN, two)).toBe(3);
    const ten = 10 * MIN;
    expect(heatLevel(14 * MIN, ten)).toBe(0);
    expect(heatLevel(15 * MIN, ten)).toBe(1);
    expect(heatLevel(20 * MIN, ten)).toBe(2);
    expect(heatLevel(30 * MIN, ten)).toBe(3);
  });
});

describe('GapHeat', () => {
  // One line A–B–C both ways: segments 0 A>B, 1 B>C, 2 C>B, 3 B>A.
  const net = loadNetwork(
    makeNetwork([{ id: 'l', patterns: [{ stops: ['A', 'B', 'C'] }, { stops: ['C', 'B', 'A'] }] }]),
  );
  const segs = net.segments.length;
  /** 30 trains an hour (2 min) on every segment, 05:00–00:30 every day. */
  const hw = (): Headways => {
    const tph = new Uint8Array(segs * 24).fill(30);
    const first = new Float64Array(segs).fill(300);
    const last = new Float64Array(segs).fill(1470);
    return {
      tph: { monThu: tph, fri: tph, sat: tph, sun: tph },
      first: { monThu: first, fri: first, sat: first, sun: first },
      last: { monThu: last, fri: last, sat: last, sun: last },
    };
  };
  // Monday 21 Dec 2026, 08:00 London.
  const T = Date.parse('2026-12-21T08:00:00Z');
  const fine = () => ({ fresh: true, trains: 5 });
  const arrive = (seg: number, at: number) => ({ train: 1, line: 0, station: 0, seg, at });

  it('heats a segment by the time since its last train', () => {
    const h = new GapHeat(net, hw());
    h.answered(0, T - 60 * MIN);
    h.arrived([
      arrive(0, T - 1 * MIN),
      arrive(1, T - 5 * MIN),
      arrive(2, T - 7 * MIN),
      arrive(3, T - 12 * MIN),
    ]);
    expect(h.levels(T, fine)).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
    ]);
  });

  it('never goes back to an older arrival', () => {
    const h = new GapHeat(net, hw());
    h.answered(0, T - 60 * MIN);
    h.arrived([arrive(0, T - 1 * MIN)]);
    h.arrived([arrive(0, T - 20 * MIN)]);
    for (const s of [1, 2, 3]) h.arrived([arrive(s, T)]);
    expect(h.levels(T, fine)).toEqual([]);
  });

  it('counts from when the line first answered, never from before', () => {
    const h = new GapHeat(net, hw());
    expect(h.levels(T, fine)).toEqual([]); // never answered
    h.answered(0, T - 3 * MIN);
    h.answered(0, T); // only the first answer counts
    expect(h.levels(T, fine)).toEqual([]);
    expect(h.levels(T + 3 * MIN, fine).map(([, l]) => l)).toEqual([2, 2, 2, 2]); // 6 min
  });

  it('is calm for a stale line or one with few trains', () => {
    const h = new GapHeat(net, hw());
    h.answered(0, T - 60 * MIN);
    expect(h.levels(T, () => ({ fresh: false, trains: 5 }))).toEqual([]);
    expect(h.levels(T, () => ({ fresh: true, trains: 2 }))).toEqual([]);
    expect(h.levels(T, fine)).toHaveLength(4);
  });

  it('is calm outside the timetable and in an hour with no trains', () => {
    const table = hw();
    const h = new GapHeat(net, table);
    h.answered(0, T - 600 * MIN);
    // 04:30: before the first train (05:00).
    expect(h.levels(Date.parse('2026-12-21T04:30:00Z'), fine)).toEqual([]);
    // 05:03: counts from the first timetabled train, not from the night before.
    expect(h.levels(Date.parse('2026-12-21T05:03:00Z'), fine)).toEqual([]);
    // 01:00 the next morning: after the last train (00:30).
    expect(h.levels(Date.parse('2026-12-22T01:00:00Z'), fine)).toEqual([]);
    // No trains at 08:00 on segment 1.
    table.tph.monThu[1 * 24 + 4] = 0;
    expect(h.levels(T, fine).map(([s]) => s)).toEqual([0, 2, 3]);
  });
});

describe('loadHeadways', () => {
  const file = JSON.parse(
    readFileSync(new URL('../../../apps/web/public/geo/headways.v1.json', import.meta.url), 'utf8'),
  ) as HeadwayFile;
  const net = loadNetwork(realNetworkFile());

  it('decodes the real file for the real network', () => {
    const hw = loadHeadways(file, net);
    expect(hw).not.toBeNull();
    if (!hw) return;
    const victoria = net.lines.findIndex((l) => l.id === 'victoria');
    // Some Victoria line segment has 30+ trains an hour in the 08:00 Mon–Thu peak.
    const peak = net.segments.reduce(
      (most, s, i) => (s.line === victoria ? Math.max(most, hw.tph.monThu[i * 24 + 4] ?? 0) : most),
      0,
    );
    expect(peak).toBeGreaterThanOrEqual(30);
    expect(hw.first.monThu.some((m) => m >= 300 && m < 420)).toBe(true);
  });

  it('refuses a file built for another network', () => {
    expect(loadHeadways({ ...file, net: 'other' }, net)).toBeNull();
  });
});
