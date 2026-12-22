import { readFileSync } from 'node:fs';
import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { find, MAX_RESULTS, places, simple } from './find.ts';

const net = JSON.parse(
  readFileSync(new URL('../../public/geo/network.v1.json', import.meta.url), 'utf8'),
) as NetworkFile;
const all = places(net);
const names = (q: string) => find(all, q).map((p) => p.name);

describe('station search', () => {
  it('simplifies names', () => {
    expect(simple("King's Cross & St. Pancras")).toBe('kings cross and st pancras');
  });

  it('finds a station by the start of its name, a later word, or words in any order', () => {
    expect(names('liverpool')[0]).toBe('Liverpool Street');
    expect(names('liverpool').filter((n) => n === 'Liverpool Street')).toHaveLength(1);
    expect(names('kings cross')[0]).toMatch(/^King's Cross/);
    expect(names('pancras')[0]).toMatch(/King's Cross/);
    expect(names('road totten')[0]).toBe('Tottenham Court Road');
    expect(names('OXFORD circus')).toEqual(['Oxford Circus']);
  });

  it('forgives small mistakes, only when nothing fits as typed', () => {
    expect(names('totenham court')).toContain('Tottenham Court Road');
    expect(names('picadilly')).toContain('Piccadilly Circus');
    expect(names('brixtno')).toEqual(['Brixton']);
    expect(names('bank')[0]).toBe('Bank');
  });

  it('finds nothing for nonsense or an empty box, and keeps the list short', () => {
    expect(names('')).toEqual([]);
    expect(names('zzzzqqq')).toEqual([]);
    expect(names('a').length).toBe(MAX_RESULTS);
  });
});
