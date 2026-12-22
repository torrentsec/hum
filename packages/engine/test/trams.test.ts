import { readFileSync } from 'node:fs';
import type { TramFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import {
  FLAG_SCHEDULED,
  loadTrams,
  londonTime,
  scheduledTrams,
  tramJourney,
  tramsAt,
  type TramTimetable,
} from '../src/trams.ts';
import { realNetworkFile } from './helpers.ts';

const net = realNetworkFile();
const file = JSON.parse(
  readFileSync(new URL('../../../apps/web/public/geo/trams.v1.json', import.meta.url), 'utf8'),
) as TramFile;
const tram = net.lines.findIndex((l) => l.id === 'tram');

describe('londonTime', () => {
  it('gives the local date, weekday and minute in winter (GMT) and summer (BST)', () => {
    expect(londonTime(Date.parse('2026-12-21T08:00:30Z'))).toEqual({
      y: 2026,
      m: 12,
      d: 21,
      weekday: 1,
      min: 480.5,
    });
    const summer = londonTime(Date.parse('2026-07-04T23:30:00Z'));
    expect(summer).toMatchObject({ y: 2026, m: 7, d: 5, weekday: 0, min: 30 });
  });
});

describe('scheduledTrams on a small timetable', () => {
  // One journey at 06:00 on weekdays: 2 min to the next stop, 3 more to the last.
  const tt: TramTimetable = {
    line: 7,
    routes: [{ mins: [0, 2, 5], segs: [10, 11], total: 5 }],
    days: { weekday: [360, 0], saturday: [], sunday: [] },
  };
  // Monday 21 December 2026: London is on GMT.
  const at = (hhmmss: string) => Date.parse(`2026-12-21T${hhmmss}Z`);

  it('places a tram linearly between its stops, with seconds to the next', () => {
    expect(scheduledTrams(tt, at('06:01:00'))).toEqual([
      [expect.any(Number), 7, 10, 500, 60, 0, FLAG_SCHEDULED, -1],
    ]);
    expect(scheduledTrams(tt, at('06:03:30'))[0]?.slice(2, 5)).toEqual([11, 500, 90]);
  });

  it('holds a tram at its last stop for a minute, then it goes', () => {
    const held = scheduledTrams(tt, at('06:05:30'))[0];
    expect(held?.slice(2, 5)).toEqual([11, 1000, -1]);
    expect((held?.[6] ?? 0) & 1).toBe(1);
    expect(scheduledTrams(tt, at('06:06:30'))).toEqual([]);
    expect(scheduledTrams(tt, at('05:59:00'))).toEqual([]);
  });

  it('keeps a journey its id while it runs', () => {
    const a = scheduledTrams(tt, at('06:00:10'))[0]?.[0];
    const b = scheduledTrams(tt, at('06:04:50'))[0]?.[0];
    expect(a).toBeDefined();
    expect(b).toBe(a);
  });

  it('counts a departure after midnight on the day before', () => {
    const late: TramTimetable = { ...tt, days: { weekday: [1470, 0], saturday: [], sunday: [] } };
    // 00:31 on Tuesday is minute 1471 of Monday's service day.
    expect(scheduledTrams(late, at('06:00:00'))).toEqual([]);
    expect(scheduledTrams(late, Date.parse('2026-12-22T00:31:00Z'))[0]?.slice(2, 5)).toEqual([
      10, 500, 60,
    ]);
    // 00:31 on Saturday: Friday's weekday service, not Saturday's.
    expect(scheduledTrams(late, Date.parse('2026-12-19T00:31:00Z'))).toHaveLength(1);
  });

  it('runs no trams on Christmas Day', () => {
    const daily: TramTimetable = {
      ...tt,
      days: { weekday: [720, 0], saturday: [720, 0], sunday: [720, 0] },
    };
    expect(scheduledTrams(daily, Date.parse('2026-12-24T12:01:00Z'))).toHaveLength(1);
    expect(scheduledTrams(daily, Date.parse('2026-12-25T12:01:00Z'))).toEqual([]);
  });
});

describe('tramsAt', () => {
  // Stops 0 → 1 → 2 on segments 10 and 11; one journey at 06:00, one at 06:10.
  const segments: { from: number; to: number }[] = [];
  segments[10] = { from: 0, to: 1 };
  segments[11] = { from: 1, to: 2 };
  const tt: TramTimetable = {
    line: 7,
    routes: [{ mins: [0, 2, 5], segs: [10, 11], total: 5 }],
    days: { weekday: [360, 0, 370, 0], saturday: [], sunday: [] },
  };
  const at = (hhmmss: string) => Date.parse(`2026-12-21T${hhmmss}Z`);

  it('lists the trams calling at a stop, soonest first, with where they go', () => {
    expect(tramsAt(tt, segments, 1, at('05:55:00'))).toEqual([
      { dest: 2, at: at('06:02:00') },
      { dest: 2, at: at('06:12:00') },
    ]);
    // Half a minute after a tram was due it is still listed; a minute after, not.
    expect(tramsAt(tt, segments, 1, at('06:02:20')).map((c) => c.at)).toEqual([
      at('06:02:00'),
      at('06:12:00'),
    ]);
    expect(tramsAt(tt, segments, 1, at('06:03:00')).map((c) => c.at)).toEqual([at('06:12:00')]);
  });

  it('looks only so far ahead, and never lists the stop a journey ends at', () => {
    expect(tramsAt(tt, segments, 0, at('05:55:00'), 10 * 60_000)).toEqual([
      { dest: 2, at: at('06:00:00') },
    ]);
    expect(tramsAt(tt, segments, 2, at('05:55:00'))).toEqual([]);
  });

  it("lists the night's last trams after midnight, from the day before's timetable", () => {
    // Sunday's service runs on past midnight: a journey at 24:10 is Monday 00:10.
    const late: TramTimetable = { ...tt, days: { ...tt.days, sunday: [1450, 0] } };
    expect(tramsAt(late, segments, 1, at('00:05:00'))).toEqual([{ dest: 2, at: at('00:12:00') }]);
    expect(tramsAt(late, segments, 1, at('00:13:00'))).toEqual([]);
  });
});

describe('scheduledTrams on the real timetable', () => {
  const tt = loadTrams(file, net);

  it('loads for this network build only', () => {
    expect(tt).not.toBeNull();
    expect(loadTrams({ ...file, net: 'other' }, net)).toBeNull();
  });

  it('has the morning peak running on the tram network, every dot on a tram segment', () => {
    if (!tt) return;
    const trams = scheduledTrams(tt, Date.parse('2026-12-21T08:00:00Z'));
    expect(trams.length).toBeGreaterThan(18);
    expect(trams.length).toBeLessThan(35);
    expect(new Set(trams.map((t) => t[0])).size).toBe(trams.length);
    for (const t of trams) {
      expect(t[1]).toBe(tram);
      expect(net.segments[t[2]]?.line).toBe(tram);
      expect(t[3]).toBeGreaterThanOrEqual(0);
      expect(t[3]).toBeLessThanOrEqual(1000);
      expect(t[6] & FLAG_SCHEDULED).toBe(FLAG_SCHEDULED);
    }
    // Fewer on a Sunday morning, none at 03:00.
    const sunday = scheduledTrams(tt, Date.parse('2026-12-20T10:00:00Z')).length;
    expect(sunday).toBeGreaterThan(8);
    expect(sunday).toBeLessThan(trams.length);
    expect(scheduledTrams(tt, Date.parse('2026-12-21T03:00:00Z'))).toEqual([]);
  });

  it('lists trams calling at a real stop on a weekday morning', () => {
    if (!tt) throw new Error('no timetable');
    const stop = net.stations.findIndex((s) => s.lines.includes(tram) && /Wimbledon/.test(s.name));
    const calls = tramsAt(tt, net.segments, stop, Date.parse('2026-12-21T08:00:00Z'));
    expect(calls.length).toBeGreaterThan(3);
    expect(calls.every((c) => net.stations[c.dest]?.lines.includes(tram))).toBe(true);
  });

  it('moves each tram forward between two moments 10 s apart', () => {
    if (!tt) return;
    const t0 = Date.parse('2026-12-21T12:00:00Z');
    const before = new Map(scheduledTrams(tt, t0).map((t) => [t[0], t]));
    let moved = 0;
    for (const t of scheduledTrams(tt, t0 + 10_000)) {
      const b = before.get(t[0]);
      if (!b) continue;
      if (b[2] === t[2]) expect(t[3]).toBeGreaterThanOrEqual(b[3]);
      else moved++;
    }
    expect(before.size).toBeGreaterThan(15);
    expect(moved).toBeLessThan(before.size);
  });
});

describe('tramJourney', () => {
  const segments: { from: number; to: number }[] = [];
  segments[10] = { from: 0, to: 1 };
  segments[11] = { from: 1, to: 2 };
  const tt: TramTimetable = {
    line: 7,
    routes: [{ mins: [0, 2, 5], segs: [10, 11], total: 5 }],
    days: { weekday: [360, 0, 370, 0], saturday: [], sunday: [] },
  };
  const at = (hhmmss: string) => Date.parse(`2026-12-21T${hhmmss}Z`);
  const idAt = (now: number) => scheduledTrams(tt, now)[0]?.[0] ?? -1;

  it('lists the stops ahead of a running tram, and where it ends', () => {
    const now = at('06:01:00');
    expect(tramJourney(tt, segments, idAt(now), now)).toEqual({
      dest: 2,
      stops: [
        { station: 1, at: at('06:02:00') },
        { station: 2, at: at('06:05:00') },
      ],
    });
    const later = at('06:03:30');
    expect(tramJourney(tt, segments, idAt(later), later)?.stops).toEqual([
      { station: 2, at: at('06:05:00') },
    ]);
  });

  it('gives nothing for a tram that is not running', () => {
    const id = idAt(at('06:01:00'));
    expect(tramJourney(tt, segments, id, at('06:07:00'))).toBeNull();
    expect(tramJourney(tt, segments, 999_999, at('06:01:00'))).toBeNull();
  });
});
