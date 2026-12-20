import { readFileSync } from 'node:fs';
import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { complexes, complexOf } from '../src/complexes.ts';

const net = JSON.parse(
  readFileSync(new URL('../../../apps/web/public/geo/network.v1.json', import.meta.url), 'utf8'),
) as NetworkFile;
const at = (id: string) => net.stations.findIndex((s) => s.id === id);
const ids = (id: string) =>
  complexOf(net.stations, at(id))?.members.map((m) => net.stations[m]?.id);
const named = (id: string) => complexOf(net.stations, at(id))?.name;

describe('station complexes', () => {
  it("groups the stops TfL's hubs group, the primary first", () => {
    expect(ids('910GLIVST')).toEqual(['940GZZLULVT', '910GLIVST', '910GLIVSTLL']);
    expect(named('910GLIVSTLL')).toBe('Liverpool Street');
    expect(ids('940GZZLUPAH')?.[0]).toBe('940GZZLUPAC');
    expect(ids('940GZZLUPAH')).toHaveLength(4);
    expect(named('910GPADTON')).toBe('Paddington');
    expect(ids('940GZZLUCYF')).toHaveLength(3);
    expect(ids('940GZZDLSTD')).toHaveLength(3);
  });

  it('names a complex without what only tells its stops apart', () => {
    expect(named('940GZZLUHSD')).toBe('Hammersmith');
    expect(named('910GSHPDSB')).toBe("Shepherd's Bush");
    expect(named('940GZZDLCUS')).toBe('Custom House');
    expect(named('910GEUSTON')).toBe('Euston');
    expect(named('940GZZLUKOY')).toBe('Kensington (Olympia)');
    expect(named('940GZZLUHRC')).toBe('Heathrow Terminals 2 & 3');
  });

  it('keeps stations apart that no hub joins', () => {
    expect(ids('940GZZLUERB')).toEqual(['940GZZLUERB']);
    expect(ids('940GZZLUERC')).toEqual(['940GZZLUERC']);
    expect(named('940GZZLUERB')).toBe('Edgware Road (Bakerloo)');
    expect(ids('940GZZLUOXC')).toEqual(['940GZZLUOXC']);
  });

  it("puts the Elizabeth line's long platforms in the second station they reach", () => {
    expect(ids('940GZZLUBBN')).toEqual(['940GZZLUBBN', '910GFRNDXR']);
    expect(ids('940GZZLUMGT')).toEqual(['940GZZLUMGT', '910GLIVSTLL']);
    // Their own complex stays theirs.
    expect(named('910GFRNDXR')).toBe('Farringdon');
    expect(ids('940GZZLUFCN')).toEqual(['940GZZLUFCN', '910GFRNDXR']);
  });

  it('gives every station one complex, with its members close together', () => {
    const { list, home } = complexes(net.stations);
    expect([...home].every((c) => c >= 0 && c < list.length)).toBe(true);
    const metres = (a: number, b: number) => {
      const sa = net.stations[a];
      const sb = net.stations[b];
      if (!sa || !sb) return Infinity;
      const x = (sb.lon - sa.lon) * Math.cos((sa.lat * Math.PI) / 180) * 111_320;
      const y = (sb.lat - sa.lat) * 110_540;
      return Math.hypot(x, y);
    };
    const far = list.flatMap((c) => c.members.slice(1).map((m) => metres(c.members[0] ?? m, m)));
    expect(Math.max(...far)).toBeLessThan(600);
    expect(list.filter((c) => c.members.length > 1).length).toBe(48);
  });
});
