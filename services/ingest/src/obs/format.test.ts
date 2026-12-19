import { describe, expect, it } from 'vitest';
import { decodeFile, encodeFile, type Context, type SpoolRow } from './format.ts';

const T0 = Date.UTC(2026, 11, 21, 8, 0);
const ctx: Context = { stream: 'tfl', rows: 'all', engine: 'e1', net: null, tt: [] };

const pred = (sec: number, veh: string | null, nap: string, loc: string | null): SpoolRow => [
  'p',
  T0 + sec * 1000,
  veh,
  'victoria',
  1,
  nap,
  95,
  '940GZZLUBXN',
  null,
  loc,
];

describe('history file format', () => {
  it('round-trips rows through dictionaries', () => {
    const rows = [
      pred(2, '201', '940GZZLUOXC', 'Between Oxford Circus and Green Park'),
      pred(2, '202', '940GZZLUGPK', null),
      pred(32, '201', '940GZZLUOXC', 'At Oxford Circus Platform 4'),
    ];
    const decoded = decodeFile(encodeFile(T0, [{ ctx, rows }]));
    expect(decoded.map((r) => [r.kind, r.tMs, ...r.cells])).toEqual(rows);
    expect(decoded[0]?.ctx).toEqual(ctx);
  });

  it('writes a header with dictionaries, then rows of indexes', () => {
    const text = encodeFile(T0, [{ ctx, rows: [pred(2, '201', '940GZZLUOXC', null)] }]);
    const [header, row] = text
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as unknown);
    expect(header).toMatchObject({
      h: 1,
      schema: 1,
      stream: 'tfl',
      rows: 'all',
      t0: T0,
      tt: [],
      dict: { veh: ['201'], line: ['victoria'], nap: ['940GZZLUOXC'] },
    });
    expect(row).toEqual([2, 0, 0, 1, 0, 95, 0, -1, -1]);
  });

  it('keeps tagged query rows apart from prediction rows', () => {
    const rows: SpoolRow[] = [['q', T0 + 2000, 'tube', 140, 12, 3], pred(2, '201', 'a', null)];
    const text = encodeFile(T0, [{ ctx, rows }]);
    expect(text.split('\n')[1]).toBe('[2,"q",0,140,12,3]');
    expect(decodeFile(text).map((r) => r.kind)).toEqual(['q', 'p']);
  });

  it('starts a section with its own context and dictionaries on a timetable change', () => {
    const tt = [{ src: 'tfl-timetable', date: '2026-12-21', ver: 'abc123def456' }];
    const text = encodeFile(T0, [
      { ctx, rows: [pred(2, '201', 'a', null)] },
      { ctx: { ...ctx, tt }, rows: [pred(32, '999', 'b', null)] },
    ]);
    expect(text.trim().split('\n')).toHaveLength(4);
    const decoded = decodeFile(text);
    expect(decoded.map((r) => [r.ctx.tt, r.cells[0]])).toEqual([
      [[], '201'],
      [tt, '999'],
    ]);
  });

  it('encodes a missing vehicle id as -1 and still decodes the row as a prediction', () => {
    const dlr: SpoolRow = ['p', T0 + 2000, null, 'dlr', 2, 'stop', 90, 'dest', null, null];
    const text = encodeFile(T0, [{ ctx, rows: [dlr] }]);
    expect(text.split('\n')[1]).toBe('[2,-1,0,2,0,90,0,-1,-1]');
    const [decoded] = decodeFile(text);
    expect(decoded?.kind).toBe('p');
    expect(decoded?.cells).toEqual([null, 'dlr', 2, 'stop', 90, 'dest', null, null]);
  });

  it('rejects rows before a header and unknown schemas', () => {
    expect(() => decodeFile('[1,2,3]\n')).toThrow('row before header');
    expect(() => decodeFile('{"h":1,"schema":9}\n')).toThrow('unsupported schema 9');
  });

  it('encodes nothing for no sections', () => {
    expect(encodeFile(T0, [])).toBe('');
  });
});
