import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { decodeFile, type Context, type SpoolRow } from './format.ts';
import { bucketStart, objectKey, ObsWriter, readSpool, type WrittenFile } from './writer.ts';

const ctx: Context = { stream: 'tfl', rows: 'all', engine: 'e1', net: null, tt: [] };
const statusCtx: Context = { ...ctx, stream: 'status', rows: 'change' };
const STREAMS = {
  tfl: { period: 'five-min' as const },
  status: { period: 'day' as const, publishEachAppend: true },
};
const at = (h: number, m: number, s = 0): number => Date.UTC(2026, 11, 21, h, m, s);
const row = (t: number, veh: string): SpoolRow => [
  'p',
  t,
  veh,
  'victoria',
  1,
  'a',
  60,
  'b',
  null,
  null,
];

function setup(): { root: string; writer: ObsWriter; files: WrittenFile[] } {
  const root = mkdtempSync(join(tmpdir(), 'hum-obs-'));
  const files: WrittenFile[] = [];
  return { root, writer: new ObsWriter(root, STREAMS, (f) => files.push(f)), files };
}

const read = (root: string, key: string): ReturnType<typeof decodeFile> =>
  decodeFile(gunzipSync(readFileSync(join(root, key))).toString('utf8'));

describe('object keys', () => {
  it('uses UTC, zero-padded, 5-min buckets and daily files', () => {
    const t = at(9, 7, 31);
    expect(bucketStart(t, 'five-min')).toBe(at(9, 5));
    expect(objectKey('tfl', at(9, 5), 'five-min')).toBe('obs/tfl/2026/12/21/0905.ndjson.gz');
    expect(objectKey('status', bucketStart(t, 'day'), 'day')).toBe(
      'obs/status/2026/12/21.ndjson.gz',
    );
  });
});

describe('ObsWriter', () => {
  it('finishes the previous bucket when a tick lands in the next one', () => {
    const { root, writer, files } = setup();
    writer.append(ctx, at(9, 0, 2), [row(at(9, 0, 2), '1')]);
    writer.append(ctx, at(9, 4, 32), [row(at(9, 4, 32), '2')]);
    expect(files).toHaveLength(0);
    writer.append(ctx, at(9, 5, 2), [row(at(9, 5, 2), '3')]);
    expect(files).toEqual([
      expect.objectContaining({ key: 'obs/tfl/2026/12/21/0900.ndjson.gz', rows: 2, final: true }),
    ]);
    const decoded = read(root, 'obs/tfl/2026/12/21/0900.ndjson.gz');
    expect(decoded.map((r) => [r.tMs, r.cells[0]])).toEqual([
      [at(9, 0, 2), '1'],
      [at(9, 4, 32), '2'],
    ]);
    expect(readdirSync(join(root, 'spool', 'tfl'))).toEqual([`${String(at(9, 5))}.ndjson`]);
  });

  it('recovers a spool left by a crash, and continues a bucket after a restart', () => {
    const { root, writer } = setup();
    writer.append(ctx, at(9, 0, 2), [row(at(9, 0, 2), '1')]);
    // "Restart" inside the same bucket: a new writer appends to the same spool.
    const again = new ObsWriter(root, STREAMS);
    again.recover(at(9, 1));
    again.append(ctx, at(9, 0, 32), [row(at(9, 0, 32), '2')]);
    // "Restart" after the bucket ended: recovery finishes it.
    const later = new ObsWriter(root, STREAMS);
    later.recover(at(9, 7));
    const decoded = read(root, 'obs/tfl/2026/12/21/0900.ndjson.gz');
    expect(decoded.map((r) => r.cells[0])).toEqual(['1', '2']);
    // Identical contexts across the restart stay one section.
    const text = gunzipSync(readFileSync(join(root, 'obs/tfl/2026/12/21/0900.ndjson.gz')));
    expect(text.toString('utf8').match(/"h":1/g)).toHaveLength(1);
    expect(readdirSync(join(root, 'spool', 'tfl'))).toEqual([]);
  });

  it('splits a bucket into sections when the context changes', () => {
    const { root, writer } = setup();
    const tt = [{ src: 'tfl-timetable', date: '2026-12-21', ver: 'abc123def456' }];
    writer.append(ctx, at(9, 0, 2), [row(at(9, 0, 2), '1')]);
    writer.append({ ...ctx, tt }, at(9, 0, 32), [row(at(9, 0, 32), '2')]);
    writer.recover(at(9, 5));
    const decoded = read(root, 'obs/tfl/2026/12/21/0900.ndjson.gz');
    expect(decoded.map((r) => r.ctx.tt)).toEqual([[], tt]);
  });

  it('rewrites the daily status file on each append and finishes it at the day boundary', () => {
    const { root, writer, files } = setup();
    const s = (t: number, sev: number): SpoolRow => ['p', t, 'central', sev, null];
    writer.append(statusCtx, at(8, 0), [s(at(8, 0), 10)]);
    writer.append(statusCtx, at(17, 2), [s(at(17, 2), 6)]);
    const key = 'obs/status/2026/12/21.ndjson.gz';
    expect(read(root, key).map((r) => r.cells[1])).toEqual([10, 6]);
    expect(files.map((f) => f.final)).toEqual([false, false]);
    writer.recover(Date.UTC(2026, 11, 22, 0, 0, 30));
    expect(files.at(-1)).toMatchObject({ key, final: true });
    expect(readdirSync(join(root, 'spool', 'status'))).toEqual([]);
  });

  it('never reopens an earlier bucket when the clock steps back', () => {
    const { root, writer } = setup();
    writer.append(ctx, at(9, 5, 2), [row(at(9, 5, 2), '1')]);
    writer.append(ctx, at(9, 4, 58), [row(at(9, 4, 58), '2')]);
    expect(existsSync(join(root, 'obs'))).toBe(false);
    expect(readdirSync(join(root, 'spool', 'tfl'))).toEqual([`${String(at(9, 5))}.ndjson`]);
  });

  it('skips a torn last line in a spool', () => {
    const { root, writer } = setup();
    writer.append(ctx, at(9, 0, 2), [row(at(9, 0, 2), '1')]);
    const spool = join(root, 'spool', 'tfl', `${String(at(9, 0))}.ndjson`);
    writeFileSync(spool, `${readFileSync(spool, 'utf8')}["p",17661`);
    const { sections, skipped } = readSpool(readFileSync(spool, 'utf8'));
    expect(skipped).toBe(1);
    expect(sections[0]?.rows).toHaveLength(1);
    writer.recover(at(9, 5));
    expect(read(root, 'obs/tfl/2026/12/21/0900.ndjson.gz')).toHaveLength(1);
  });

  it('rejects unknown streams', () => {
    const { writer } = setup();
    expect(() => {
      writer.append({ ...ctx, stream: 'nope' }, at(9, 0), []);
    }).toThrow('unknown stream nope');
  });
});
