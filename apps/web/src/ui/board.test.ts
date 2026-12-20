import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import {
  asOf,
  boardGroups,
  readBoard,
  stationNote,
  UNKNOWN_DEST,
  whenText,
  type Board,
  type NoteState,
} from './board.ts';

// A made-up station on three lines (tram listed first, to check the order).
const net = {
  lines: [
    { id: 'victoria', mode: 'tube', name: 'Victoria', colour: '#0098d4' },
    { id: 'piccadilly', mode: 'tube', name: 'Piccadilly', colour: '#1b3c8f' },
    { id: 'tram', mode: 'tram', name: 'Tram', colour: '#5fb526' },
  ],
  stations: [
    { id: 'S0', name: 'Middle', lon: 0, lat: 0, lines: [2, 1, 0] },
    { id: 'S1', name: 'North End', lon: 0, lat: 0, lines: [0, 1, 2] },
  ],
} as unknown as NetworkFile;

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const train = (line: string, platform: string | null, dest: string | null, mins: number) => ({
  line,
  platform,
  dest,
  eta: NOW + mins * MIN,
  at: NOW - 15_000,
});

describe('readBoard', () => {
  it('reads a /station response and refuses anything else', () => {
    const body = { id: 'S0', now: NOW, live: true, trains: [train('victoria', null, null, 2)] };
    expect(readBoard(body)).toEqual(body);
    expect(readBoard(null)).toBeNull();
    expect(readBoard({ ...body, live: 'yes' })).toBeNull();
    expect(
      readBoard({ ...body, trains: [{ ...train('victoria', null, null, 2), eta: 'soon' }] }),
    ).toBeNull();
  });
});

describe('whenText', () => {
  it('says due under a minute, else whole minutes', () => {
    expect(whenText(-20_000)).toBe('due');
    expect(whenText(59_000)).toBe('due');
    expect(whenText(60_000)).toBe('1 min');
    expect(whenText(4.9 * MIN)).toBe('4 min');
  });
});

describe('boardGroups', () => {
  const board: Board = {
    id: 'S0',
    now: NOW,
    live: true,
    trains: [
      train('piccadilly', 'Westbound - Platform 2', 'North End', 1),
      train('victoria', 'Southbound - Platform 1', null, 2),
      train('piccadilly', 'Eastbound - Platform 1', 'North End', 3),
      ...[4, 5, 6, 7].map((m) => train('piccadilly', 'Westbound - Platform 2', 'North End', m)),
    ],
  };

  it('groups live trains per line in network order, then per platform by its soonest train', () => {
    const groups = boardGroups(net, 0, board, null, NOW);
    expect(groups.map((g) => [g.line, g.heading, g.rows.length])).toEqual([
      ['victoria', 'Southbound - Platform 1', 1],
      ['piccadilly', 'Westbound - Platform 2', 3],
      ['piccadilly', 'Eastbound - Platform 1', 1],
    ]);
    expect(groups[0]).toMatchObject({ name: 'Victoria', colour: '#0098d4', scheduled: false });
    expect(groups[0]?.rows).toEqual([{ dest: UNKNOWN_DEST, when: '2 min' }]);
    expect(groups[1]?.rows.map((r) => r.when)).toEqual(['1 min', '4 min', '5 min']);
  });

  it('lists the timetable trams as scheduled, and nothing for trams without them', () => {
    const trams = [1, 2, 3, 4, 5].map((m) => ({ dest: 1, at: NOW + m * MIN }));
    const groups = boardGroups(net, 0, null, trams, NOW);
    expect(groups).toEqual([
      {
        line: 'tram',
        name: 'Tram',
        colour: '#5fb526',
        heading: 'Scheduled',
        scheduled: true,
        rows: ['1 min', '2 min', '3 min', '4 min'].map((when) => ({ dest: 'North End', when })),
      },
    ]);
    expect(boardGroups(net, 0, null, [], NOW)).toEqual([]);
    expect(boardGroups(net, 9, board, null, NOW)).toEqual([]);
  });

  it('dates the board by its oldest data', () => {
    expect(asOf(board)).toBe(NOW - 15_000);
    expect(asOf({ ...board, trains: [] })).toBeNull();
    expect(asOf(null)).toBeNull();
  });
});

describe('stationNote', () => {
  const clock = (ms: number) => `@${String(ms - NOW)}`;
  const live: Board = {
    id: 'S0',
    now: NOW,
    live: true,
    trains: [train('victoria', null, null, 2)],
  };
  const base: NoteState = {
    live: true,
    tram: false,
    timetable: false,
    trams: false,
    failed: false,
    board: null,
  };

  it('says where live times stand', () => {
    expect(stationNote(base, clock)).toBe('Loading live times…');
    expect(stationNote({ ...base, board: live }, clock)).toBe('Live predictions as of @-15000.');
    expect(stationNote({ ...base, board: { ...live, trains: [] } }, clock)).toBe(
      'No trains listed right now.',
    );
    expect(stationNote({ ...base, board: { ...live, live: false, trains: [] } }, clock)).toBe(
      'No live times for this station right now.',
    );
    expect(stationNote({ ...base, board: live, failed: true }, clock)).toBe(
      'Live times are unavailable right now.',
    );
  });

  it('speaks for the timetable at a tram stop, before and after it loads', () => {
    const tram: NoteState = { ...base, live: false, tram: true };
    expect(stationNote(tram, clock)).toBe('Loading the tram timetable…');
    expect(stationNote({ ...tram, timetable: true }, clock)).toBe(
      'No trams due in the next 30 minutes.',
    );
    expect(stationNote({ ...tram, timetable: true, trams: true }, clock)).toBe(
      'Trams are from the timetable.',
    );
    expect(
      stationNote({ ...base, tram: true, timetable: true, trams: true, board: live }, clock),
    ).toBe('Live predictions as of @-15000. Trams are from the timetable.');
  });
});
