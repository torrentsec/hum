import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import type { TrainLook } from '../live/trains.ts';
import { gapsText, readJourney, trainView, whereText, type Journey } from './train-view.ts';

// A – B – C on one line.
const net = {
  lines: [{ id: 'northern', mode: 'tube', name: 'Northern', colour: '#000000' }],
  stations: ['Alpha', 'Bravo', 'Charlie'].map((name, i) => ({
    id: `S${String(i)}`,
    name,
    lon: i,
    lat: 0,
    lines: [0],
  })),
  segments: [
    { line: 0, from: 0, to: 1 },
    { line: 0, from: 1, to: 2 },
  ],
} as unknown as NetworkFile;
const index = new Map(net.stations.map((s, i) => [s.id, i]));
const NOW = 1_800_000_000_000;
const MIN = 60_000;
const look: TrainLook = {
  line: 0,
  seg: 0,
  f: 0.5,
  arrive: NOW + MIN,
  flags: 0,
  loc: null,
  at: [0.5, 0],
  gone: false,
};
const journey: Journey = {
  id: 7,
  now: NOW,
  live: true,
  line: 'northern',
  at: NOW - 10_000,
  dest: 'S2',
  via: 'Bank',
  stops: [
    { id: 'S1', platform: 'Southbound - Platform 2', eta: NOW + 1.5 * MIN },
    { id: 'S2', platform: 'B', eta: NOW + 4 * MIN },
  ],
  ahead: 240,
  behind: 370,
};
const base = { look, journey, failed: false, tram: null, scheduled: false, now: NOW };
const view = (more: Partial<typeof base> | object = {}) =>
  trainView(net, index, { ...base, ...more }, () => '16:05:00');

describe('readJourney', () => {
  it('reads the answer and refuses anything else', () => {
    expect(readJourney({ type: 'train', ...journey })).toEqual(journey);
    expect(readJourney(null)).toBeNull();
    expect(readJourney({ ...journey, stops: [{ id: 'S1', eta: 'soon' }] })).toBeNull();
    expect(readJourney({ ...journey, live: 1 })).toBeNull();
  });
});

describe('whereText', () => {
  it("uses the feed's words, else the dot's place", () => {
    expect(whereText(net, { ...look, loc: 'Between Alpha and  Bravo' })).toBe(
      'Between Alpha and Bravo',
    );
    expect(whereText(net, { ...look, loc: 'At Platform' })).toBe('At Bravo');
    // Words about a stretch the dot has left are not used.
    expect(whereText(net, { ...look, seg: 1, loc: 'Between Alpha and Bravo' })).toBe(
      'Between Bravo and Charlie',
    );
    expect(whereText(net, { ...look, seg: 1, loc: 'Left Bravo' })).toBe('Left Bravo');
    expect(whereText(net, look)).toBe('Between Alpha and Bravo');
    expect(whereText(net, { ...look, f: 0 })).toBe('At Alpha');
    expect(whereText(net, { ...look, f: 1 })).toBe('At Bravo');
    expect(whereText(net, { ...look, f: 1, flags: 1 })).toBe('At Bravo, where this journey ends');
  });
});

describe('gapsText', () => {
  it('says what is known of the trains around it', () => {
    expect(gapsText(240, 370)).toBe(
      '4 min behind the train in front. The next one is 6 min behind.',
    );
    expect(gapsText(40, null)).toBe('Under a minute behind the train in front.');
    expect(gapsText(null, 120)).toBe('The next train is 2 min behind.');
    expect(gapsText(null, null)).toBe('');
  });
});

describe('trainView', () => {
  it('shows destination, stops, platform, last stop and data time', () => {
    const v = view();
    expect(v.title).toBe('To Charlie via Bank');
    expect(v.stops).toEqual([
      { station: 1, name: 'Bravo', detail: 'Southbound - Platform 2', when: '1 min' },
      { station: 2, name: 'Charlie', detail: 'Platform B · Last stop', when: '4 min' },
    ]);
    expect(v.note).toBe('Live predictions as of 16:05:00.');
  });

  it('drops stops the dot has passed since the answer', () => {
    expect(view({ look: { ...look, seg: 1 } }).stops.map((s) => s.name)).toEqual(['Charlie']);
  });

  it('shows the next stop from the map until the answer comes', () => {
    const v = view({ journey: null });
    expect(v.title).toBe('Northern train');
    expect(v.stops.map((s) => [s.name, s.when])).toEqual([['Bravo', '1 min']]);
    expect(v.note).toBe('Loading its journey…');
    expect(view({ journey: null, failed: true }).note).toBe(
      'Its journey is unavailable right now.',
    );
  });

  it('says when the place is a guess, and when the train has gone', () => {
    expect(view({ look: { ...look, flags: 4 } }).note).toMatch(/lost sight/);
    const gone = view({ look: { ...look, gone: true } });
    expect(gone).toMatchObject({ where: '', stops: [], gaps: '' });
    expect(gone.note).toMatch(/finished its journey/);
  });

  it("lists a tram's stops from the timetable", () => {
    const tram = {
      dest: 2,
      stops: [
        { station: 1, at: NOW + MIN },
        { station: 2, at: NOW + 3 * MIN },
      ],
    };
    const v = view({ journey: null, tram, scheduled: true });
    expect(v.title).toBe('To Charlie');
    expect(v.stops.map((s) => s.when)).toEqual(['1 min', '3 min']);
    expect(v.note).toBe('From the timetable, not live tracking.');
  });
});
