import { describe, expect, it } from 'vitest';
import { countText, groupRuns, maskOf, readShown, writeShown } from './filter.ts';

const IDS = ['bakerloo', 'central', 'dlr', 'tram'];

describe('readShown', () => {
  it('shows every line without lines=', () => {
    expect(readShown('', IDS)).toBeNull();
    expect(readShown('#map=12/51.5/-0.1', IDS)).toBeNull();
  });

  it('reads the listed lines next to the map view, in either order', () => {
    expect(readShown('#map=12/51.5/-0.1&lines=dlr,central', IDS)).toEqual(
      new Set(['dlr', 'central']),
    );
    expect(readShown('#lines=tram&map=12/51.5/-0.1', IDS)).toEqual(new Set(['tram']));
  });

  it('reads an empty list as no lines', () => {
    expect(readShown('#map=12/51.5/-0.1&lines=', IDS)).toEqual(new Set());
  });

  it('ignores ids it does not know, and shows all when it knows none', () => {
    expect(readShown('#lines=central,gone', IDS)).toEqual(new Set(['central']));
    expect(readShown('#lines=gone,other', IDS)).toBeNull();
  });

  it('does not mistake another parameter for lines', () => {
    expect(readShown('#linesx=central', IDS)).toBeNull();
  });
});

describe('writeShown', () => {
  it('keeps the map view and lists shown lines in network order', () => {
    const hash = writeShown('#map=12/51.5/-0.1', new Set(['tram', 'bakerloo']), IDS);
    expect(hash).toBe('#map=12/51.5/-0.1&lines=bakerloo,tram');
  });

  it('replaces an earlier list and drops it when every line shows', () => {
    expect(writeShown('#map=1/2/3&lines=dlr', new Set(['central']), IDS)).toBe(
      '#map=1/2/3&lines=central',
    );
    expect(writeShown('#map=1/2/3&lines=dlr', new Set(IDS), IDS)).toBe('#map=1/2/3');
    expect(writeShown('#lines=dlr', new Set(IDS), IDS)).toBe('');
  });

  it('writes an empty list for no lines, and reads back what it wrote', () => {
    const hash = writeShown('#map=1/2/3', new Set(), IDS);
    expect(hash).toBe('#map=1/2/3&lines=');
    expect(readShown(hash, IDS)).toEqual(new Set());
    const some = new Set(['central', 'dlr']);
    expect(readShown(writeShown('#map=1/2/3', some, IDS), IDS)).toEqual(some);
  });
});

describe('maskOf', () => {
  it('marks shown lines by network index, reusing the array', () => {
    const mask = maskOf(new Set(['central', 'tram']), IDS);
    expect([...mask]).toEqual([0, 1, 0, 1]);
    expect(maskOf(new Set(IDS), IDS, mask)).toBe(mask);
    expect([...mask]).toEqual([1, 1, 1, 1]);
  });
});

describe('countText', () => {
  it('is empty when all lines show', () => {
    expect(countText(20, 20)).toBe('');
    expect(countText(3, 20)).toBe('3 of 20');
    expect(countText(0, 20)).toBe('0 of 20');
  });
});

describe('groupRuns', () => {
  it('splits the lines where the mode changes, keeping their order', () => {
    const lines = [
      { id: 'a', mode: 'tube' },
      { id: 'b', mode: 'tube' },
      { id: 'c', mode: 'dlr' },
      { id: 'd', mode: 'overground' },
      { id: 'e', mode: 'overground' },
    ];
    expect(groupRuns(lines).map((run) => run.map((l) => l.id))).toEqual([
      ['a', 'b'],
      ['c'],
      ['d', 'e'],
    ]);
    expect(groupRuns([])).toEqual([]);
  });
});
