import { normaliseName } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { parseLocation } from '../src/location.ts';
import { loadNetwork } from '../src/network.ts';
import { realNetworkFile } from './helpers.ts';

// Strings as recorded from the tube arrivals feed (2026-12-19, SPEC §5.9).
const net = loadNetwork(realNetworkFile());

/** The station on `line` with this display name (normalised match). */
function station(line: string, name: string): number {
  const li = net.lineIdx.get(line) ?? -1;
  const i = net.stations.findIndex(
    (s) => s.lines.includes(li) && normaliseName(s.name) === normaliseName(name),
  );
  if (i < 0) throw new Error(`no ${name} on ${line}`);
  return i;
}

const parse = (line: string, text: unknown) =>
  parseLocation(text, net.lineIdx.get(line) ?? -1, net);

describe('parseLocation', () => {
  it('reads "Between X and Y" as the segment X → Y', () => {
    expect(parse('northern', 'Between Kennington and Waterloo')).toEqual({
      kind: 'between',
      from: station('northern', 'Kennington'),
      to: station('northern', 'Waterloo'),
      reversing: false,
    });
    expect(parse('hammersmith-city', 'In between Goldhawk Road and Hammersmith')).toMatchObject({
      kind: 'between',
      from: station('hammersmith-city', 'Goldhawk Road'),
      to: station('hammersmith-city', 'Hammersmith (H&C Line)'),
    });
    expect(parse('northern', 'Reversing Between Morden and South Wimbledon')).toMatchObject({
      kind: 'between',
      reversing: true,
    });
  });

  it('splits on the "and" that leaves two station names', () => {
    expect(parse('northern', 'Between Elephant and Castle and Borough')).toMatchObject({
      from: station('northern', 'Elephant & Castle'),
      to: station('northern', 'Borough'),
    });
    expect(parse('metropolitan', 'Between Northwick Park and  Preston Road')).toMatchObject({
      from: station('metropolitan', 'Northwick Park'),
      to: station('metropolitan', 'Preston Road'),
    });
  });

  it('reads "At X [Platform N]" and a bare "X Platform N" as at X', () => {
    const kennington = { kind: 'at', station: station('northern', 'Kennington') };
    expect(parse('northern', 'At Kennington Platform 2')).toEqual(kennington);
    expect(parse('northern', 'At Kennington')).toEqual(kennington);
    expect(parse('northern', 'Finchley Central Platform 3')).toEqual({
      kind: 'at',
      station: station('northern', 'Finchley Central'),
    });
    // ✅ Misspelt in the feed.
    expect(parse('northern', 'At London Bridge Plaform 1')).toEqual({
      kind: 'at',
      station: station('northern', 'London Bridge'),
    });
  });

  it('reads "At Platform" as at the station the prediction is for', () => {
    expect(parse('victoria', 'At Platform')).toEqual({ kind: 'at', station: null });
  });

  it('reads approaching, leaving and near', () => {
    const euston = station('northern', 'Euston');
    expect(parse('northern', 'Approaching Euston Platform 4')).toEqual({
      kind: 'approaching',
      station: euston,
    });
    for (const verb of ['Left', 'Leaving', 'Departing', 'Departed']) {
      expect(parse('northern', `${verb} Euston`)).toEqual({ kind: 'left', station: euston });
    }
    expect(parse('northern', 'Around Mill Hill East')).toEqual({
      kind: 'near',
      station: station('northern', 'Mill Hill East'),
    });
    expect(parse('bakerloo', 'North of Kilburn Park')).toEqual({
      kind: 'near',
      station: station('bakerloo', 'Kilburn Park'),
    });
  });

  it('accepts a truncated name that only one station starts with', () => {
    expect(parse('northern', 'Between Euston and Kings Cross St. P')).toMatchObject({
      to: station('northern', "King's Cross St. Pancras"),
    });
  });

  it('uses the alias table', () => {
    expect(
      parse('piccadilly', 'Between Heathrow Terminal 4 and Heathrow Terminal 2,3'),
    ).toMatchObject({ kind: 'between', to: station('piccadilly', 'Heathrow Terminals 2 & 3') });
  });

  it('gives null, never a throw, for anything it cannot place on the line', () => {
    for (const text of [
      '',
      '   ',
      'At',
      'Between and',
      'Barking Sidings',
      'Victoria Siding',
      'Around Kings Cross NB - Point 6',
      // A station the line runs past without stopping.
      'At Ravenscourt Park',
      // Two Circle line stations normalise to "paddington".
      'At Paddington',
      null,
      42,
      { text: 'At Euston' },
    ]) {
      const line =
        text === 'At Ravenscourt Park'
          ? 'piccadilly'
          : text === 'At Paddington'
            ? 'circle'
            : 'district';
      expect(parse(line, text)).toBeNull();
    }
    expect(parseLocation('At Euston', -1, net)).toBeNull();
  });
});
