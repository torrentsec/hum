import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { loadNetwork, type Network, type Snapshot, type Delta } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import { beforeAll, describe, expect, it } from 'vitest';
import type { FetchFn, Fetched } from '../tfl/client.ts';
import { LiveEngine, TICK_MS, type ModeResponse } from './engine.ts';
import { LivePipeline } from './pipeline.ts';
import { envelope, push } from './push.ts';
import { loadTrackerState, MAX_STATE_AGE_MS, saveTrackerState } from './state.ts';

const repo = new URL('../../../../', import.meta.url);
const FIXTURES = new URL('packages/engine/test/fixtures/tfl-arrivals/', repo);

interface Frame {
  t: string;
  mode: string;
  status: number;
  receivedAt: string;
  date: string;
  age: number;
  data: unknown[];
}

/** The fixture's ticks, each as the per-mode responses ingest would have fetched. */
function polls(name: string): { t: number; responses: ModeResponse[] }[] {
  const fixture = JSON.parse(
    gunzipSync(readFileSync(new URL(name, FIXTURES))).toString('utf8'),
  ) as { frames: Frame[] };
  const byT = new Map<string, ModeResponse[]>();
  for (const f of fixture.frames) {
    const fetched: Fetched = {
      ok: f.status === 200,
      status: f.status,
      body: f.data,
      receivedAt: Date.parse(f.receivedAt),
      date: Date.parse(f.date),
      age: f.age,
      error: null,
    };
    byT.set(f.t, [...(byT.get(f.t) ?? []), { mode: f.mode, fetched }]);
  }
  return [...byT].map(([t, responses]) => ({ t: Date.parse(t), responses }));
}

let net: Network;
beforeAll(() => {
  const file = JSON.parse(
    readFileSync(new URL('apps/web/public/geo/network.v1.json', repo), 'utf8'),
  ) as NetworkFile;
  net = loadNetwork(file);
});

describe('LiveEngine on a whole-London poll', () => {
  it('places every mode it runs and builds a snapshot and a first delta of every train', () => {
    const [tick] = polls('london-all-modes--20261219T1542Z.json.gz');
    if (!tick) throw new Error('fixture has no tick');
    const step = new LiveEngine(net).step(tick.responses, tick.t);
    const snap = JSON.parse(step.snap) as Snapshot;
    const delta = JSON.parse(step.delta) as Delta;
    expect(step.seq).toBe(Math.floor(tick.t / TICK_MS));
    expect(snap).toMatchObject({ v: 1, seq: step.seq, ts: tick.t, net: net.hash });
    expect(snap.t.length).toBeGreaterThan(500);
    expect(delta.t.length).toBe(snap.t.length);
    expect(Object.keys(step.stats.byMode).sort()).toEqual([
      'dlr',
      'elizabeth-line',
      'overground',
      'tube',
    ]);
    expect(step.stats.failed).toEqual([]);
    // Trams are logged, not positioned by this engine.
    expect(step.stats.dropped.line).toBe(0);
  });
});

describe('LiveEngine across polls', () => {
  const seq = (): { t: number; responses: ModeResponse[] }[] =>
    polls('branches-loops-sequence--20261219T1542Z.json.gz');

  it('sends far fewer trains in later deltas and keeps train ids', () => {
    const engine = new LiveEngine(net);
    const steps = seq().map((p) => engine.step(p.responses, p.t));
    const first = JSON.parse(steps[0]?.snap ?? '{}') as Snapshot;
    const last = JSON.parse(steps.at(-1)?.snap ?? '{}') as Snapshot;
    const kept = last.t.filter((t) => first.t.some((u) => u[0] === t[0])).length;
    expect(kept / last.t.length).toBeGreaterThan(0.8);
    // SPEC §8 measured 108–200 trains per delta on this sequence: trains whose
    // extrapolation still holds are left out.
    for (const s of steps.slice(1)) {
      const d = JSON.parse(s.delta) as Delta;
      expect(d.t.length).toBeLessThan(s.stats.trains);
      expect(s.delta.length).toBeLessThan(s.snap.length);
    }
  });

  it('coasts a failed mode on, marked stale', () => {
    const [a, b] = seq();
    if (!a || !b) throw new Error('fixture too short');
    const engine = new LiveEngine(net);
    engine.step(a.responses, a.t);
    const failed = b.responses.map((r) =>
      r.mode === 'dlr' ? { mode: r.mode, fetched: { ...r.fetched, ok: false, status: 503 } } : r,
    );
    const step = engine.step(failed, b.t);
    expect(step.stats.failed).toEqual(['dlr']);
    const snap = JSON.parse(step.snap) as Snapshot;
    const dlr = new Set(net.lines.flatMap((l, i) => (l.mode === 'dlr' ? [i] : [])));
    const dlrTrains = snap.t.filter((t) => dlr.has(t[1]));
    expect(dlrTrains.length).toBeGreaterThan(10);
    expect(dlrTrains.every((t) => (t[6] & 4) !== 0)).toBe(true);
  });

  it('keeps train ids across a restart from saved state', () => {
    const [a, b] = seq();
    if (!a || !b) throw new Error('fixture too short');
    const before = new LiveEngine(net);
    const ids = new Set(
      (JSON.parse(before.step(a.responses, a.t).snap) as Snapshot).t.map((t) => t[0]),
    );
    const after = new LiveEngine(net, JSON.parse(JSON.stringify(before.save())));
    const snap = JSON.parse(after.step(b.responses, b.t).snap) as Snapshot;
    const kept = snap.t.filter((t) => ids.has(t[0])).length;
    expect(kept / snap.t.length).toBeGreaterThan(0.8);
  });
});

describe('push', () => {
  const token = 't'.repeat(40);
  const body = envelope({
    seq: 1,
    sent: 2,
    net: 'abc123',
    boot: 3,
    snap: '{"v":1}',
    delta: '{"v":1}',
    overlays: null,
    health: { ok: true },
  });

  const scripted = (answers: (number | Error)[]): { fetchFn: FetchFn; calls: RequestInit[] } => {
    const calls: RequestInit[] = [];
    const fetchFn: FetchFn = (_url, init) => {
      calls.push(init ?? {});
      const next = answers.shift() ?? 500;
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(new Response('{"ok":true}', { status: next }));
    };
    return { fetchFn, calls };
  };

  it('builds an envelope whose snap and delta are strings', () => {
    expect(JSON.parse(body)).toEqual({
      v: 1,
      seq: 1,
      sent: 2,
      net: 'abc123',
      boot: 3,
      snap: '{"v":1}',
      delta: '{"v":1}',
      overlays: null,
      health: { ok: true },
    });
  });

  it('sends the bearer token and retries once after a 5xx', async () => {
    const { fetchFn, calls } = scripted([503, 200]);
    const r = await push(body, { url: 'https://x/ingest', token, timeoutMs: 100, fetchFn });
    expect(r).toMatchObject({ ok: true, status: 200, attempts: 2, body: { ok: true } });
    expect(new Headers(calls[0]?.headers).get('authorization')).toBe(`Bearer ${token}`);
  });

  it('does not retry a 4xx', async () => {
    const { fetchFn, calls } = scripted([409, 200]);
    const r = await push(body, { url: 'https://x/ingest', token, timeoutMs: 100, fetchFn });
    expect(r).toMatchObject({ ok: false, status: 409, attempts: 1, error: 'HTTP 409' });
    expect(calls).toHaveLength(1);
  });

  it('never returns the token in an error', async () => {
    const { fetchFn } = scripted([new Error(`boom ${token}`), new Error(`boom ${token}`)]);
    const r = await push(body, { url: 'https://x/ingest', token, timeoutMs: 100, fetchFn });
    expect(r.ok).toBe(false);
    expect(r.attempts).toBe(2);
    expect(r.error).not.toContain(token);
  });
});

describe('tracker state file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hum-state-'));
  const path = join(dir, 'tracker.json');

  it('round-trips while fresh, and is ignored once old or unreadable', () => {
    saveTrackerState(path, { net: 'abc', trains: [] }, 1_000);
    expect(loadTrackerState(path, 2_000)).toEqual({ net: 'abc', trains: [] });
    expect(loadTrackerState(path, 1_000 + MAX_STATE_AGE_MS + 1)).toBeNull();
    writeFileSync(path, 'not json');
    expect(loadTrackerState(path, 2_000)).toBeNull();
    expect(loadTrackerState(join(dir, 'missing.json'), 2_000)).toBeNull();
  });
});

describe('LivePipeline', () => {
  it('pushes one envelope per tick with the engine stats in its health', async () => {
    const [tick] = polls('london-all-modes--20261219T1542Z.json.gz');
    if (!tick) throw new Error('fixture has no tick');
    const bodies: string[] = [];
    const fetchFn: FetchFn = (_url, init) => {
      bodies.push(typeof init?.body === 'string' ? init.body : '');
      return Promise.resolve(new Response('{"ok":true}'));
    };
    const lines: string[] = [];
    const log = { info: (l: string) => lines.push(l), error: (l: string) => lines.push(l) };
    const dir = mkdtempSync(join(tmpdir(), 'hum-pipe-'));
    const pipe = new LivePipeline(net, {
      url: 'https://x/ingest',
      token: 'k'.repeat(40),
      statePath: join(dir, 'tracker.json'),
      boot: 42,
      fetchFn,
      now: () => tick.t + 3_000,
      log,
    });
    await pipe.tick(tick.t, tick.responses, { ticks: 1 });
    expect(bodies).toHaveLength(1);
    const sent = JSON.parse(bodies[0] ?? '{}') as Record<string, unknown>;
    expect(sent).toMatchObject({ v: 1, boot: 42, net: net.hash, sent: tick.t + 3_000 });
    expect(sent['health']).toMatchObject({ ticks: 1, failed: [] });
    expect(pipe.health).toMatchObject({ pushes: 1, pushFailures: 0, lastPushOk: tick.t });
    expect(loadTrackerState(join(dir, 'tracker.json'), tick.t)).not.toBeNull();
    expect(lines.join('\n')).not.toContain('k'.repeat(40));
  });
});
