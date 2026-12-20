import { describe, expect, it } from 'vitest';
import { buildTrams } from './tram.ts';

// A small line: W – X – Y – Z (station indexes 0–3), plus a depot D (4) off X.
const stops = new Map([
  ['W', 0],
  ['X', 1],
  ['Y', 2],
  ['Z', 3],
  ['D', 4],
]);
const pairs = new Set(['0>1', '1>2', '2>3', '3>2', '2>1', '1>0', '1>4']);
const segment = (a: number, b: number) => pairs.has(`${String(a)}>${String(b)}`);

const answer = (
  from: string,
  sets: { id: string; to: [string, number][] }[],
  schedules: { name: string; journeys: [string, string, number][] }[],
) => ({
  timetable: {
    departureStopId: from,
    routes: [
      {
        stationIntervals: sets.map((s) => ({
          id: s.id,
          intervals: s.to.map(([stopId, timeToArrival]) => ({ stopId, timeToArrival })),
        })),
        schedules: schedules.map((s) => ({
          name: s.name,
          knownJourneys: s.journeys.map(([hour, minute, intervalId]) => ({
            hour,
            minute,
            intervalId,
          })),
        })),
      },
    ],
  },
});

// From W: to Z (X at 2 min, Y at 5, Z at 9) and a short run to X.
const fromW = answer(
  'W',
  [
    {
      id: '0',
      to: [
        ['X', 2],
        ['Y', 5],
        ['Z', 9],
      ],
    },
    { id: '1', to: [['X', 2]] },
  ],
  [
    {
      name: 'Monday to Friday',
      journeys: [
        ['6', '00', 0],
        ['6', '10', 1],
        ['24', '30', 0],
      ],
    },
    { name: 'Sunday', journeys: [['8', '00', 0]] },
  ],
);
// From X: the trams from W pass at :02 (listed again), and one starts here at 07:00.
const fromX = answer(
  'X',
  [
    {
      id: '0',
      to: [
        ['Y', 3],
        ['Z', 7],
      ],
    },
  ],
  [
    {
      name: 'Monday to Friday',
      journeys: [
        ['6', '02', 0],
        ['7', '00', 0],
        ['24', '32', 0],
      ],
    },
    { name: 'Christmas Day', journeys: [['9', '00', 0]] },
  ],
);

describe('buildTrams', () => {
  it('turns each interval set into a route of stations with cumulative minutes', () => {
    const { routes } = buildTrams({ answers: [fromW, fromX], stops, segment });
    expect(routes).toEqual([
      { stops: [0, 1, 2, 3], mins: [0, 2, 5, 9] },
      { stops: [0, 1], mins: [0, 2] },
      { stops: [1, 2, 3], mins: [0, 3, 7] },
    ]);
  });

  it('lists departures per day type as sorted minute, route pairs (after midnight: 1440 and over)', () => {
    const { days } = buildTrams({ answers: [fromW], stops, segment });
    expect(days.weekday).toEqual([360, 0, 370, 1, 1470, 0]);
    expect(days.sunday).toEqual([480, 0]);
    expect(days.saturday).toEqual([]);
  });

  it('drops a journey that is a tram from elsewhere passing its first stop', () => {
    const { days, report } = buildTrams({ answers: [fromW, fromX], stops, segment });
    // X at 06:02 and 24:32 are the W trams of 06:00 and 24:30; X at 07:00 starts there.
    expect(days.weekday).toEqual([360, 0, 370, 1, 420, 2, 1470, 0]);
    expect(report.listed.weekday).toBe(6);
    expect(report.dropped.weekday).toBe(2);
    expect(report.unknownDays).toEqual(['Christmas Day']);
  });

  it('keeps one copy of a journey listed twice', () => {
    const { days } = buildTrams({ answers: [fromW, fromW], stops, segment });
    expect(days.weekday).toEqual([360, 0, 370, 1, 1470, 0]);
  });

  it('refuses a stop the network does not know, or a stop pair it has no segment for', () => {
    const unknown = answer('W', [{ id: '0', to: [['Q', 2]] }], []);
    expect(() => buildTrams({ answers: [unknown], stops, segment })).toThrow(/unknown stop Q/);
    const gap = answer('W', [{ id: '0', to: [['Y', 4]] }], []);
    expect(() => buildTrams({ answers: [gap], stops, segment })).toThrow(/no segment W → Y/);
  });

  it('ignores an empty answer (a direction with no departures)', () => {
    const { routes, days } = buildTrams({ answers: [{}, { timetable: {} }], stops, segment });
    expect(routes).toEqual([]);
    expect(days.weekday).toEqual([]);
  });
});
