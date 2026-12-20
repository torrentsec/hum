import { describe, expect, it } from 'vitest';
import {
  buildHeadways,
  dayTypesOf,
  toBase64,
  type HeadwayDayData,
  type HeadwayNet,
} from './headways.ts';

// One line A–B–C–D both ways, 60 s a segment: 0 A>B, 1 B>C, 2 C>D, 3 D>C, 4 C>B, 5 B>A.
const ids = ['A', 'B', 'C', 'D'];
const net: HeadwayNet = {
  lines: new Map([['l', 0]]),
  stations: new Map(ids.map((id, i) => [id, i])),
  segments: [
    [0, 1],
    [1, 2],
    [2, 3],
    [3, 2],
    [2, 1],
    [1, 0],
  ].map(([from = 0, to = 0]) => ({ line: 0, from, to, runS: 60 })),
};

const answer = (
  from: string,
  intervals: [string, number][],
  schedules: Record<string, [number, number][]>,
) => ({
  lineId: 'l',
  timetable: {
    departureStopId: from,
    routes: [
      {
        stationIntervals: [
          {
            id: '0',
            intervals: intervals.map(([stopId, timeToArrival]) => ({ stopId, timeToArrival })),
          },
        ],
        schedules: Object.entries(schedules).map(([name, times]) => ({
          name,
          knownJourneys: times.map(([hour, minute]) => ({
            hour: String(hour),
            minute: String(minute),
            intervalId: 0,
          })),
        })),
      },
    ],
  },
});

const tph = (d: HeadwayDayData, seg: number, hour: number) =>
  Uint8Array.from(atob(d.tph), (c) => c.charCodeAt(0))[seg * 24 + hour];
const span = (d: HeadwayDayData, seg: number) => {
  for (let i = 0; i < d.span.length; i += 3)
    if (d.span[i] === seg) return [d.span[i + 1], d.span[i + 2]];
  return null;
};

describe('toBase64', () => {
  it('matches the standard encoding at every padding length', () => {
    for (const raw of [[], [0], [0, 255], [1, 2, 3], [250, 251, 252, 253, 254, 255, 7]]) {
      const u = Uint8Array.from(raw);
      expect(toBase64(u)).toBe(Buffer.from(u).toString('base64'));
    }
  });
});

describe('dayTypesOf', () => {
  it('reads the schedule names TfL uses', () => {
    expect(dayTypesOf('Monday - Thursday')).toEqual(['monThu']);
    expect(dayTypesOf('Monday - Friday')).toEqual(['monThu', 'fri']);
    expect(dayTypesOf('Mondays')).toEqual(['monThu']);
    expect(dayTypesOf('Friday')).toEqual(['fri']);
    expect(dayTypesOf('Saturday (also Good Friday)')).toEqual(['sat']);
    expect(dayTypesOf('Saturdays and Public Holidays')).toEqual(['sat']);
    expect(dayTypesOf('Sunday')).toEqual(['sun']);
    expect(dayTypesOf('Christmas Day')).toBeNull();
  });
});

describe('buildHeadways', () => {
  const { days, report } = buildHeadways(
    [
      answer(
        'A',
        [
          ['B', 2],
          ['C', 4],
          ['D', 6],
        ],
        {
          'Monday - Friday': [
            [8, 0],
            [8, 10],
            [8, 20],
            [2, 30],
            [25, 10],
          ],
          Sunday: [[8, 0]],
          'Christmas Day': [[9, 0]],
        },
      ),
      // B's timetable lists A's 08:00 as it passes B (08:02), and one of its own.
      answer(
        'B',
        [
          ['C', 2],
          ['D', 4],
        ],
        {
          'Monday - Friday': [
            [8, 2],
            [8, 30],
          ],
        },
      ),
      // A fast train from A that does not stop at B, listing C's two platforms.
      answer(
        'A',
        [
          ['C', 3],
          ['C', 3],
        ],
        { Friday: [[9, 0]] },
      ),
      answer('A', [['X', 3]], { Friday: [[9, 0]] }),
    ],
    net,
  );

  it('counts the trains completing each segment per London hour', () => {
    // 08:00, 08:10, 08:20 from A reach B in the 08:00 hour (index 4).
    expect(tph(days.monThu, 0, 4)).toBe(3);
    // C>D: those three and B's own 08:30.
    expect(tph(days.monThu, 2, 4)).toBe(4);
    expect(tph(days.sun, 2, 4)).toBe(1);
    expect(tph(days.sat, 2, 4)).toBe(0);
    // Not the other way.
    expect(tph(days.monThu, 3, 4)).toBe(0);
  });

  it('drops the through train another start lists, and keeps that start’s own', () => {
    expect(report.listed.monThu).toBe(6);
    expect(report.dropped.monThu).toBe(1);
  });

  it('counts a fast train on every segment it runs through', () => {
    expect(tph(days.fri, 0, 5)).toBe(1);
    expect(tph(days.fri, 1, 5)).toBe(1);
  });

  it('puts after-midnight trains at the end of the service day and skips those before 04:00', () => {
    // 25:10 → 01:10 the next morning: hour index 21.
    expect(tph(days.monThu, 0, 21)).toBe(1);
    expect(report.listed.monThu).toBe(6); // 02:30 is not counted
  });

  it('records the first and last arrival at each segment’s end', () => {
    // A>B: first at 08:02, last at 25:12.
    expect(span(days.monThu, 0)).toEqual([8 * 60 + 2, 25 * 60 + 12]);
    expect(span(days.monThu, 3)).toBeNull();
    expect(report.segments.monThu).toBe(3);
  });

  it('drops the second departure of a train that comes back to its start (the Circle line)', () => {
    // From B at 10:00 round to D and back through B to A (B again at 10:04), listed
    // once whole and once as B to A when it goes on, after a wait, at 10:07; and
    // trains of their own from B at 10:09 and 10:30.
    const loop = buildHeadways(
      [
        answer(
          'B',
          [
            ['C', 1],
            ['D', 2],
            ['C', 3],
            ['B', 4],
            ['A', 5],
          ],
          { Sunday: [[10, 0]] },
        ),
        answer('B', [['A', 1]], {
          Sunday: [
            [10, 7],
            [10, 9],
            [10, 30],
          ],
        }),
      ],
      net,
    );
    expect(loop.report.dropped.sun).toBe(1);
    expect(tph(loop.days.sun, 5, 6)).toBe(3);
    expect(tph(loop.days.sun, 1, 6)).toBe(1);
  });

  it('reports unknown day types and stops', () => {
    expect(report.unknownDays).toEqual(['Christmas Day']);
    expect(report.unknownStops).toEqual(['X']);
    expect(report.noPath).toEqual([]);
  });
});
