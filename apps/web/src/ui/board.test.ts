import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import {
  asOf,
  boardGroups,
  busyText,
  busyWord,
  readBoard,
  stationNote,
  TERMINATES,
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
  ends: false,
  eta: NOW + mins * MIN,
  at: NOW - 15_000,
});

describe('readBoard', () => {
  it('reads a /station response and refuses anything else', () => {
    const body = { id: 'S0', now: NOW, live: true, trains: [train('victoria', null, null, 2)] };
    expect(readBoard(body)).toEqual({ ...body, busy: null });
    const busy = { now: 0.5, at: NOW - 9 * MIN, usual: 0.3 };
    expect(readBoard({ ...body, busy })?.busy).toEqual(busy);
    expect(readBoard({ ...body, busy: { ...busy, usual: null } })?.busy?.usual).toBeNull();
    expect(readBoard({ ...body, busy: { now: 'lots', at: 1 } })?.busy).toBeNull();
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
    busy: null,
    trains: [
      train('piccadilly', 'Westbound - Platform 2', 'North End', 1),
      train('victoria', 'Southbound - Platform 1', null, 2),
      train('piccadilly', 'Eastbound - Platform 1', 'North End', 3),
      ...[4, 5, 6, 7].map((m) => train('piccadilly', 'Westbound - Platform 2', 'North End', m)),
    ],
  };

  it('groups live trains per line in network order, then per platform by its soonest train', () => {
    const groups = boardGroups(net, [0], board, null, NOW);
    expect(groups.map((g) => [g.line, g.heading, g.rows.length])).toEqual([
      ['victoria', 'Southbound - Platform 1', 1],
      ['piccadilly', 'Westbound - Platform 2', 3],
      ['piccadilly', 'Eastbound - Platform 1', 1],
    ]);
    expect(groups[0]).toMatchObject({ name: 'Victoria', colour: '#0098d4', scheduled: false });
    expect(groups[0]?.rows).toEqual([{ dest: UNKNOWN_DEST, when: '2 min' }]);
    expect(groups[1]?.rows.map((r) => r.when)).toEqual(['1 min', '4 min', '5 min']);
  });

  it("lists a complex's lines together, and trains ending there as terminating", () => {
    const two: Board = {
      ...board,
      trains: [
        { ...train('victoria', 'Platform 1', 'North End', 1), ends: true },
        train('piccadilly', 'Platform 1', 'Middle', 2),
        { ...train('piccadilly', 'Platform 1', 'North End', 3), ends: true },
      ],
    };
    // A complex of S1 (North End, its primary) and S0: every line at either, and
    // trains to North End terminate there.
    const groups = boardGroups(net, [1, 0], two, null, NOW);
    expect(groups.map((g) => [g.line, g.heading, g.rows.map((r) => r.dest)])).toEqual([
      ['victoria', 'Platform 1', [TERMINATES]],
      ['piccadilly', 'Platform 1', ['Middle', TERMINATES]],
    ]);
  });

  it('lists the timetable trams as scheduled, and nothing for trams without them', () => {
    const trams = [1, 2, 3, 4, 5].map((m) => ({ dest: 1, at: NOW + m * MIN }));
    const groups = boardGroups(net, [0], null, trams, NOW);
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
    expect(boardGroups(net, [0], null, [], NOW)).toEqual([]);
    // At North End itself, a tram to North End terminates there.
    expect(boardGroups(net, [1], null, trams, NOW)[0]?.rows[0]?.dest).toBe(TERMINATES);
    expect(boardGroups(net, [9], board, null, NOW)).toEqual([]);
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
    busy: null,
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

describe('busyness words', () => {
  it("names a share of the station's busiest, with TfL's suggested cut-offs", () => {
    expect([0, 0.39, 0.4, 0.69, 0.7, 1.3].map(busyWord)).toEqual([
      'quiet',
      'quiet',
      'busy',
      'busy',
      'very busy',
      'very busy',
    ]);
  });

  it('says how busy it is now and how busy it usually is', () => {
    expect(busyText(null)).toBeNull();
    expect(busyText({ now: 0.5, at: NOW, usual: null })).toBe('Busy now.');
    expect(busyText({ now: 0.2, at: NOW, usual: 0.3 })).toBe('Quiet now, as usual at this time.');
    expect(busyText({ now: 0.8, at: NOW, usual: 0.3 })).toBe(
      'Very busy now; usually quiet at this time.',
    );
  });

  it('dates the estimate in the note', () => {
    const clock = (ms: number) => `@${String(ms - NOW)}`;
    const board: Board = {
      id: 'S0',
      now: NOW,
      live: true,
      trains: [],
      busy: { now: 0.5, at: NOW - 9 * MIN, usual: null },
    };
    const note = stationNote(
      { live: true, tram: false, timetable: false, trams: false, failed: false, board },
      clock,
    );
    expect(note).toBe('No trains listed right now. How busy: an estimate for @-540000.');
  });
});
