import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { TflLogger, type ArrivalsHook } from './logger.ts';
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

const collect = (lines: string[]) => ({
  info: (line: string) => lines.push(line),
  error: (line: string) => lines.push(`ERROR ${line}`),
});

const readTfl = (root: string) =>
  decodeFile(
    gunzipSync(readFileSync(join(root, 'obs/tfl/2026/12/21/0800.ndjson.gz'))).toString('utf8'),
  );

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
    collect(lines),
  );
  return { root, writer, logger, lines };
}

describe('TflLogger arrivals hook', () => {
  const make = (hook: ArrivalsHook) => {
    const root = mkdtempSync(join(tmpdir(), 'hum-hook-'));
    const lines: string[] = [];
    const writer = new ObsWriter(root, STREAMS);
    const logger = new TflLogger(
      writer,
      {
        base: 'https://api.example.test',
        key: KEY,
        timeoutMs: 1000,
        fetchFn: fakeFetch(new Set(['dlr'])),
        now: () => T,
      },
      collect(lines),
      hook,
    );
    return { root, writer, logger, lines };
  };

  it('hands the hook every mode response once per tick, without fetching again', async () => {
    const seen: { tickMs: number; modes: string[]; ok: boolean[] }[] = [];
    const { logger } = make((tickMs, responses) => {
      seen.push({
        tickMs,
        modes: responses.map((r) => r.mode),
        ok: responses.map((r) => r.fetched.ok),
      });
      return Promise.resolve();
    });
    await logger.tick(T);
    expect(seen).toEqual([
      {
        tickMs: T,
        modes: ['tube', 'dlr', 'overground', 'elizabeth-line', 'tram'],
        ok: [true, false, true, true, true],
      },
    ]);
  });

  it('still logs when the hook fails', async () => {
    const { root, writer, logger, lines } = make(() => Promise.reject(new Error('engine down')));
    await logger.tick(T);
    writer.recover(T + 300_000);
    expect(readTfl(root).filter((r) => r.kind === 'q')).toHaveLength(5);
    expect(lines).toContain('ERROR arrivals hook failed: engine down');
  });
});

describe('TflLogger.tick', () => {
  it('logs every mode, one query row per response, and status on the first tick', async () => {
    const { root, writer, logger } = run([]);
    await logger.tick(T);
    writer.recover(T + 300_000);
    const tfl = readTfl(root);
    expect(tfl.filter((r) => r.kind === 'o').map((r) => r.cells)).toEqual([[0]]);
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
      lastFetchOk: T,
      lastPredictions: 5,
      fetchFailures: 0,
    });
  });

  it('keeps logging the other modes when one fails, and never logs the key', async () => {
    const { root, writer, logger, lines } = run(['dlr']);
    await logger.tick(T);
    writer.recover(T + 300_000);
    const tfl = readTfl(root);
    const dlr = tfl.find((r) => r.kind === 'q' && r.cells[0] === 'dlr');
    expect(dlr?.cells).toEqual(['dlr', null, null, -1, 0]);
    const tube = tfl.find((r) => r.kind === 'q' && r.cells[0] === 'tube');
    expect(tube?.cells).toEqual(['tube', 0, 10, 1, 200]);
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
      collect(lines),
    );
    await expect(broken.tick(T)).resolves.toBeUndefined();
    expect(broken.health.writeFailures).toBeGreaterThan(0);
    expect(broken.health.lastWrite).toBe(0);
    expect(lines.join('\n')).toContain('ERROR write tfl failed');
  });

  it('stays unfetched (for /healthz) and raises an error every 15 min when every fetch fails', async () => {
    const { logger, lines } = run(['tube', 'dlr', 'overground', 'elizabeth-line', 'tram']);
    for (let i = 0; i <= 62; i++) await logger.tick(T + i * 30_000);
    expect(logger.health.lastWrite).toBe(T + 62 * 30_000);
    expect(logger.health.lastFetchOk).toBe(0);
    expect(lines.filter((l) => l.startsWith('ERROR no usable arrivals'))).toHaveLength(2);
  });

  it('retries the status rows when their write failed', async () => {
    const { root, writer, logger } = run([]);
    // A file where the status spool folder belongs makes only that append fail.
    mkdirSync(join(root, 'spool'), { recursive: true });
    writeFileSync(join(root, 'spool', 'status'), '');
    await logger.tick(T);
    expect(logger.health.writeFailures).toBe(1);
    rmSync(join(root, 'spool', 'status'));
    for (let i = 1; i <= 4; i++) await logger.tick(T + i * 30_000);
    writer.recover(T + 86_400_000);
    const status = decodeFile(
      gunzipSync(readFileSync(join(root, 'obs/status/2026/12/21.ndjson.gz'))).toString('utf8'),
    );
    expect(status.map((r) => [r.tMs, r.cells])).toEqual([[T + 120_000, ['victoria', 10, null]]]);
  });

  it('logs a step back or a long gap in the tick clock', async () => {
    const { logger, lines } = run([]);
    await logger.tick(T);
    await logger.tick(T - 30_000);
    await logger.tick(T + 600_000);
    expect(lines.filter((l) => l.startsWith('clock:'))).toHaveLength(2);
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
