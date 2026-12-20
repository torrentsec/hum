import { readFileSync } from 'node:fs';
import { loadNetwork, type Network } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { stationOf } from '../src/poll/board.ts';
import {
  Crowd,
  LIVE_EVERY_MS,
  MAX_AGE_MS,
  MISS_MS,
  NONE_EVERY_MS,
  RETRY_MS,
  type CrowdJob,
} from '../src/poll/crowd.ts';
import type { Fetched } from '../src/poll/tfl.ts';

const repo = new URL('../../../', import.meta.url);
const net: Network = loadNetwork(
  JSON.parse(
    readFileSync(new URL('apps/web/public/geo/network.v1.json', repo), 'utf8'),
  ) as NetworkFile,
);

const KX = stationOf(net, '940GZZLUKSX') ?? -1;
// Sunday 20 December 2026, 16:10 in London (GMT).
const NOW = Date.parse('2026-12-20T16:10:00Z');
const MEASURED = Date.parse('2026-12-20T16:01:00Z');

const reply = (body: unknown, ok = true, status = ok ? 200 : 429): Fetched => ({
  ok,
  status,
  receivedAt: NOW,
  date: NOW,
  body: ok ? body : null,
  error: ok ? null : `HTTP ${String(status)}`,
  cache: null,
  tries: 1,
  bytes: 100,
  detail: null,
});
const live = (ratio: number, at = MEASURED) =>
  reply({
    dataAvailable: true,
    percentageOfBaseline: ratio,
    timeUtc: new Date(at).toISOString(),
    timeLocal: '',
  });
const day = (share: (k: number) => number) =>
  reply({
    naptan: '940GZZLUKSX',
    dayOfWeek: 'Sun',
    isFound: true,
    timeBands: Array.from({ length: 96 }, (_, k) => ({
      timeBand: `band ${String(k)}`,
      percentageOfBaseLine: share(k),
    })),
  });

/** Answers every live job with `answer`; returns the jobs. */
function answerAll(c: Crowd, now: number, answer: (job: CrowdJob) => Fetched): CrowdJob[] {
  const jobs = c.take(now, 10_000);
  for (const j of jobs) c.got(j, answer(j), now);
  return jobs;
}

describe('Crowd (§13.2)', () => {
  it('asks only stations on a tube or Elizabeth line', () => {
    const c = new Crowd(net);
    expect(c.size).toBeGreaterThan(280);
    expect(c.size).toBeLessThan(330);
    const ids = c.take(NOW, 10_000).map((j) => net.stations[j.station]?.id ?? '');
    expect(ids).toContain('940GZZLUKSX');
    expect(ids).toContain('910GBONDST');
    expect(ids.some((id) => id.startsWith('940GZZDL') || id.startsWith('940GZZCR'))).toBe(false);
  });

  it('asks for live values first, longest due first, then usual days', () => {
    const c = new Crowd(net);
    const first = c.take(NOW, 3);
    expect(first).toHaveLength(3);
    expect(first.every((j) => j.kind === 'live')).toBe(true);
    expect(first[0]?.path).toMatch(/^\/crowding\/[0-9A-Z]+\/Live$/);
    // Every station answers: KX with data, the rest without.
    answerAll(c, NOW, (j) => (j.station === KX ? live(0.35) : reply({ dataAvailable: false })));
    const next = c.take(NOW, 5);
    expect(next).toEqual([
      {
        station: KX,
        kind: 'day',
        path: '/crowding/940GZZLUKSX/Sun',
        date: '2026-12-20',
      },
    ]);
  });

  it('keeps a live value with the usual share at its time, and asks again in 10 minutes', () => {
    const c = new Crowd(net);
    answerAll(c, NOW, (j) => (j.station === KX ? live(0.35) : reply({ dataAvailable: false })));
    expect(c.busy(KX, NOW)).toEqual({ now: 0.35, at: MEASURED, usual: null });
    const [job] = c.take(NOW, 1);
    if (!job) throw new Error('no day job');
    // 16:01 is in band 64 (16:00–16:15).
    c.got(
      job,
      day((k) => k / 100),
      NOW,
    );
    expect(c.busy(KX, NOW)?.usual).toBeCloseTo(0.64, 5);
    expect(c.take(NOW + LIVE_EVERY_MS - 1, 10)).toEqual([]);
    expect(c.take(NOW + LIVE_EVERY_MS, 10).map((j) => [j.station, j.kind])).toEqual([[KX, 'live']]);
  });

  it('shows nothing for an old value, and asks a station without data a day later', () => {
    const c = new Crowd(net);
    answerAll(c, NOW, (j) => (j.station === KX ? live(0.35) : reply({ dataAvailable: false })));
    expect(c.busy(KX, MEASURED + MAX_AGE_MS)).not.toBeNull();
    expect(c.busy(KX, MEASURED + MAX_AGE_MS + 1)).toBeNull();
    const other = c.take(NOW + NONE_EVERY_MS, 10_000).filter((j) => j.station !== KX);
    expect(other.length).toBe(c.size - 1);
    expect(c.busy(other[0]?.station ?? -1, NOW)).toBeNull();
  });

  it('asks again in 2 minutes after a failure or an answer it cannot read', () => {
    const c = new Crowd(net);
    const jobs = answerAll(c, NOW, (j) =>
      j.station === KX ? reply(null, false) : reply({ dataAvailable: true }),
    );
    expect(c.busy(KX, NOW)).toBeNull();
    expect(c.take(NOW + RETRY_MS - 1, 10_000)).toEqual([]);
    expect(c.take(NOW + RETRY_MS, 10_000)).toHaveLength(jobs.length);
    expect(c.health(NOW)).toMatchObject({ has: 0, none: 0, unknown: c.size });
  });

  it('asks for a usual day once per London date, and again after a failure', () => {
    const c = new Crowd(net);
    answerAll(c, NOW, (j) => (j.station === KX ? live(0.35) : reply({ dataAvailable: false })));
    const [job] = c.take(NOW, 1);
    if (!job) throw new Error('no day job');
    c.got(job, reply(null, false), NOW);
    expect(c.take(NOW, 1)).toEqual([]);
    const [again] = c.take(NOW + RETRY_MS, 1);
    expect(again?.kind).toBe('day');
    if (again) c.got(again, reply({ isFound: false }), NOW + RETRY_MS);
    // Found nothing for today: not asked again until tomorrow.
    expect(c.take(NOW + 2 * RETRY_MS, 1)).toEqual([]);
    expect(c.busy(KX, NOW + RETRY_MS)?.usual).toBeNull();
    const monday = Date.parse('2026-12-21T00:05:00Z');
    expect(c.take(monday, 300).find((j) => j.kind === 'day')).toMatchObject({
      path: '/crowding/940GZZLUKSX/Mon',
      date: '2026-12-21',
    });
  });

  it('saves which stations have data and their values, and restores them', () => {
    const c = new Crowd(net);
    answerAll(c, NOW, (j) => (j.station === KX ? live(0.35) : reply({ dataAvailable: false })));
    const saved = JSON.parse(JSON.stringify(c.save())) as unknown;
    const r = new Crowd(net);
    r.restore(saved, NOW + 60_000);
    expect(r.busy(KX, NOW + 60_000)).toEqual({ now: 0.35, at: MEASURED, usual: null });
    expect(r.health(NOW + 60_000)).toMatchObject({
      has: 1,
      none: c.size - 1,
      unknown: 0,
      fresh: 1,
    });
    // KX keeps its turn (its usual day, not saved, is asked again); the others wait their day out.
    expect(r.take(NOW + 60_000, 10).map((j) => j.kind)).toEqual(['day']);
    expect(r.take(NOW + LIVE_EVERY_MS, 10).map((j) => j.kind)).toEqual(['live', 'day']);
    expect(r.take(NOW + NONE_EVERY_MS - 1, 10_000)).toHaveLength(2);
    r.restore('garbage', NOW);
    r.restore(
      [['940GZZLUKSX', 7, 1, 2, 0], 'x', [KX, 1, 0.9, 1, 0], ['nowhere', 1, 0.1, 1, 0]],
      NOW,
    );
    expect(r.busy(KX, NOW + 60_000)?.now).toBe(0.35);
  });

  it('restores by station id, so a rebuilt network with its stations reordered gets the right values', () => {
    const c = new Crowd(net);
    answerAll(c, NOW, (j) => (j.station === KX ? live(0.35) : reply({ dataAvailable: false })));
    const flipped = { ...net, stations: [...net.stations].reverse() } as Network;
    const r = new Crowd(flipped);
    r.restore(JSON.parse(JSON.stringify(c.save())) as unknown, NOW);
    const kx = flipped.stations.findIndex((s) => s.id === '940GZZLUKSX');
    expect(kx).not.toBe(KX);
    expect(r.busy(kx, NOW)?.now).toBe(0.35);
    expect(r.busy(KX, NOW)).toBeNull();
  });

  it('gives a station that had data a short wait when it says it has none, doubling', () => {
    const c = new Crowd(net);
    answerAll(c, NOW, (j) => (j.station === KX ? live(0.35) : reply({ dataAvailable: false })));
    const askKx = (t: number) => {
      const job = c.take(t, 10_000).find((j) => j.station === KX && j.kind === 'live');
      if (!job) throw new Error(`KX not due at +${String((t - NOW) / 60_000)} min`);
      c.got(job, reply({ dataAvailable: false }), t);
    };
    let t = NOW + LIVE_EVERY_MS;
    askKx(t);
    // Still a station with data; its last value ages out as usual.
    expect(c.health(t)).toMatchObject({ has: 1 });
    expect(c.take(t + MISS_MS - 1, 10_000).some((j) => j.kind === 'live')).toBe(false);
    t += MISS_MS;
    askKx(t);
    expect(c.take(t + 2 * MISS_MS - 1, 10_000).some((j) => j.kind === 'live')).toBe(false);
    t += 2 * MISS_MS;
    askKx(t);
    // Data again: back to every 10 minutes.
    const job = c.take(t + 4 * MISS_MS, 10_000).find((j) => j.station === KX && j.kind === 'live');
    if (job) c.got(job, live(0.5, t + 4 * MISS_MS), t + 4 * MISS_MS);
    expect(c.busy(KX, t + 4 * MISS_MS)?.now).toBe(0.5);
    expect(c.take(t + 4 * MISS_MS + LIVE_EVERY_MS, 10_000).some((j) => j.station === KX)).toBe(
      true,
    );
  });

  it('waits a day after a refusal that will not change (a 404), 2 minutes after a 429', () => {
    const c = new Crowd(net);
    const jobs = answerAll(c, NOW, (j) =>
      j.station === KX ? reply(null, false, 404) : reply(null, false, 429),
    );
    const again = c.take(NOW + RETRY_MS, 10_000);
    expect(again).toHaveLength(jobs.length - 1);
    expect(again.some((j) => j.station === KX)).toBe(false);
    expect(c.take(NOW + NONE_EVERY_MS, 10_000).some((j) => j.station === KX)).toBe(true);
  });

  it('takes what is due by the end of the window it was planned for', () => {
    const c = new Crowd(net);
    answerAll(c, NOW, (j) => (j.station === KX ? live(0.35) : reply({ dataAvailable: false })));
    c.take(NOW, 1).forEach((j) => {
      c.got(
        j,
        day(() => 0.5),
        NOW,
      );
    });
    const early = NOW + LIVE_EVERY_MS - 10_000;
    expect(c.take(early, 10)).toEqual([]);
    expect(c.take(early, 10, early + 30_000).map((j) => j.station)).toEqual([KX]);
  });
});
