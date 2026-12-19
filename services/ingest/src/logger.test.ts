import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { TflLogger } from './logger.ts';
import { decodeFile } from './obs/format.ts';
import { ObsWriter } from './obs/writer.ts';
import type { FetchFn } from './tfl/client.ts';
import { nextTickAt } from './schedule.ts';

const KEY = 'k3y-for-tests';
const T = Date.UTC(2026, 11, 21, 8, 0, 2);
const STREAMS = {
  tfl: { period: 'five-min' as const },
  status: { period: 'day' as const, publishEachAppend: true },
};

const prediction = (mode: string) => ({
  vehicleId: '1',
  lineId: mode === 'tube' ? 'victoria' : mode,
  direction: 'outbound',
  naptanId: `stop-${mode}`,
  expectedArrival: new Date(T + 60_000).toISOString(),
});

function fakeFetch(failing: ReadonlySet<string>): FetchFn {
  return (url) => {
    const path = new URL(url).pathname;
    const mode = /\/Mode\/([^/]+)\/Arrivals/.exec(path)?.[1];
    if (mode !== undefined && failing.has(mode)) {
      return Promise.reject(new TypeError(`connect failed ${url}`));
    }
    const headers = { date: new Date(T).toUTCString(), age: '10' };
    if (mode !== undefined) {
      return Promise.resolve(new Response(JSON.stringify([prediction(mode)]), { headers }));
    }
    const status = [{ id: 'victoria', lineStatuses: [{ statusSeverity: 10 }] }];
    return Promise.resolve(new Response(JSON.stringify(status), { headers }));
  };
}

function run(failing: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'hum-logger-'));
  const lines: string[] = [];
  const writer = new ObsWriter(root, STREAMS);
  const logger = new TflLogger(
    writer,
    {
      base: 'https://api.example.test',
      key: KEY,
      timeoutMs: 1000,
      fetchFn: fakeFetch(new Set(failing)),
      now: () => T,
    },
    (line) => lines.push(line),
  );
  return { root, writer, logger, lines };
}

describe('TflLogger.tick', () => {
  it('logs every mode, one query row per response, and status on the first tick', async () => {
    const { root, writer, logger } = run([]);
    await logger.tick(T);
    writer.recover(T + 300_000);
    const tfl = decodeFile(
      gunzipSync(readFileSync(join(root, 'obs/tfl/2026/12/21/0800.ndjson.gz'))).toString('utf8'),
    );
    expect(tfl.filter((r) => r.kind === 'q').map((r) => r.cells[0])).toEqual([
      'tube',
      'dlr',
      'overground',
      'elizabeth-line',
      'tram',
    ]);
    expect(tfl.filter((r) => r.kind === 'p')).toHaveLength(5);
    expect(tfl[0]?.ctx).toMatchObject({ stream: 'tfl', rows: 'all', tt: [] });
    const status = decodeFile(
      gunzipSync(readFileSync(join(root, 'obs/status/2026/12/21.ndjson.gz'))).toString('utf8'),
    );
    expect(status.map((r) => r.cells)).toEqual([['victoria', 10, null]]);
    expect(logger.health).toMatchObject({
      ticks: 1,
      lastWrite: T,
      lastPredictions: 5,
      fetchFailures: 0,
    });
  });

  it('keeps logging the other modes when one fails, and never logs the key', async () => {
    const { root, writer, logger, lines } = run(['dlr']);
    await logger.tick(T);
    writer.recover(T + 300_000);
    const tfl = decodeFile(
      gunzipSync(readFileSync(join(root, 'obs/tfl/2026/12/21/0800.ndjson.gz'))).toString('utf8'),
    );
    const dlr = tfl.find((r) => r.kind === 'q' && r.cells[0] === 'dlr');
    expect(dlr?.cells).toEqual(['dlr', null, null, -1]);
    expect(tfl.filter((r) => r.kind === 'p')).toHaveLength(4);
    expect(logger.health.fetchFailures).toBe(1);
    expect(lines.join('\n')).toContain('arrivals dlr');
    expect(lines.join('\n')).not.toContain(KEY);
  });

  it('survives a write failure without throwing', async () => {
    const lines: string[] = [];
    // A root under a regular file makes every mkdir fail (ENOTDIR).
    const broken = new TflLogger(
      new ObsWriter('/dev/null/not-a-dir', STREAMS),
      {
        base: 'https://api.example.test',
        key: KEY,
        timeoutMs: 1000,
        fetchFn: fakeFetch(new Set()),
      },
      (line) => lines.push(line),
    );
    await expect(broken.tick(T)).resolves.toBeUndefined();
    expect(broken.health.writeFailures).toBeGreaterThan(0);
    expect(broken.health.lastWrite).toBe(0);
    expect(lines.join('\n')).toContain('write tfl failed');
  });
});

describe('nextTickAt', () => {
  it('fires at :00 and :30 plus 2 s', () => {
    const base = Date.UTC(2026, 11, 21, 8, 0, 0);
    expect(nextTickAt(base)).toBe(base + 2000);
    expect(nextTickAt(base + 2000)).toBe(base + 32_000);
    expect(nextTickAt(base + 31_999)).toBe(base + 32_000);
    expect(nextTickAt(base + 32_000)).toBe(base + 62_000);
  });
});
