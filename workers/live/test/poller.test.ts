import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { loadHeadways, loadNetwork, type Network } from '@hum/engine';
import type { HeadwayFile, NetworkFile } from '@hum/geo';
import { describe, expect, it } from 'vitest';
import { CEILING, FLOOR, MERGE_MS, WINDOW_MS } from '../src/poll/plan.ts';
import { Poller, type Merged, type StepLog } from '../src/poll/poller.ts';
import type { Fetched, FetchLine, FetchPath } from '../src/poll/tfl.ts';
import { synthetic, warmUp } from '../src/poll/warm.ts';

const repo = new URL('../../../', import.meta.url);
const net: Network = loadNetwork(
  JSON.parse(
    readFileSync(new URL('apps/web/public/geo/network.v1.json', repo), 'utf8'),
  ) as NetworkFile,
);

const hw = loadHeadways(
  JSON.parse(
    readFileSync(new URL('apps/web/public/geo/headways.v1.json', repo), 'utf8'),
  ) as HeadwayFile,
  net,
);

interface Frame {
  t: string;
  receivedAt: string;
  date: string;
  data: { lineId: string }[];
}
// 8 polls 30 s apart, tube (Northern, Circle, District, Piccadilly) and DLR.
const fixture = JSON.parse(
  gunzipSync(
    readFileSync(
      new URL(
        'packages/engine/test/fixtures/tfl-arrivals/branches-loops-sequence--20261219T1542Z.json.gz',
        repo,
      ),
    ),
  ).toString('utf8'),
) as { frames: Frame[] };
const ticks = [...new Set(fixture.frames.map((f) => f.t))].map((t) =>
  fixture.frames.filter((f) => f.t === t),
);
const W0 = Math.floor(Date.parse(fixture.frames[0]?.t ?? '') / WINDOW_MS);
const FIXTURE_LINES = new Set(['northern', 'circle', 'district', 'piccadilly', 'dlr']);

/** A fake TfL: the recorded poll of the window `now` falls in, for the line asked. */
function tfl(log: string[], fail: ReadonlySet<string> = new Set()) {
  let now = 0;
  const fetch: FetchLine = (id) => {
    log.push(id);
    const k = Math.min(ticks.length - 1, Math.max(0, Math.floor(now / WINDOW_MS) - W0));
    const frames = ticks[k] ?? [];
    const f = frames[0];
    const skew = f ? Date.parse(f.receivedAt) - Date.parse(f.date) : 0;
    const ok = !fail.has(id);
    const out: Fetched = {
      ok,
      status: ok ? 200 : 429,
      receivedAt: now + 120,
      date: now - skew,
      body: ok ? frames.flatMap((fr) => fr.data.filter((p) => p.lineId === id)) : null,
      error: ok ? null : 'HTTP 429',
      cache: ok ? 'HIT' : 'MISS',
      tries: ok ? 1 : 3,
      bytes: ok ? 1_000 : 60,
      detail: ok ? null : '429 server=test',
    };
    return Promise.resolve(out);
  };
  return { fetch, at: (t: number) => (now = t) };
}

/** Runs the poller step by step until `windows` merges have happened. */
async function run(
  p: Poller,
  t: ReturnType<typeof tfl>,
  start: number,
  windows: number,
  crowd: FetchPath | null = null,
  steps: StepLog[] = [],
): Promise<{ merged: Merged[]; end: number }> {
  const merged: Merged[] = [];
  let now = start;
  for (let guard = 0; merged.length < windows && guard < 1_000; guard++) {
    now = Math.max(now, p.nextAt(now));
    t.at(now);
    const m = await p.step(now, t.fetch, false, crowd);
    if (m) merged.push(m);
    if (p.lastStep) steps.push(p.lastStep);
  }
  return { merged, end: now };
}

/** Runs one window from `start`: the log of each step, and the merge. */
async function oneWindow(
  p: Poller,
  t: ReturnType<typeof tfl>,
  start: number,
): Promise<{ steps: StepLog[]; merged: Merged }> {
  const steps: StepLog[] = [];
  let now = start;
  for (let guard = 0; guard < 200; guard++) {
    now = Math.max(now, p.nextAt(now));
    t.at(now);
    const m = await p.step(now, t.fetch);
    if (m) return { steps, merged: m };
    if (p.lastStep) steps.push(p.lastStep);
  }
  throw new Error('no merge');
}

/** A message's gap heat, `[seg, level]`. */
const heatOf = (json: string) => (JSON.parse(json) as { heat: [number, number][] }).heat;
const lineOf = (seg: number) => net.lines[net.segments[seg]?.line ?? -1]?.id;

/** The parts a line ran in, in order (e.g. ["1/2", "2/2"]). */
const partsOf = (steps: StepLog[], id: string) =>
  steps.filter((s) => s.kind === 'part' && s.lines?.[0]?.id === id).map((s) => s.part);

describe('poller', () => {
  it('runs a window as slices of lines, then merges every train into one message', async () => {
    const log: string[] = [];
    const t = tfl(log);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { merged } = await run(p, t, start, 1);
    const m = merged[0];
    expect(m).toBeDefined();
    if (!m) return;
    expect(m.seq).toBe(W0);
    expect(m.ts).toBe(W0 * WINDOW_MS + MERGE_MS);
    // At the floor every line but the smallest is a slice of its own; one request per line.
    expect(m.health.window?.slices).toBeGreaterThanOrEqual(15);
    expect(log).toHaveLength(19);
    expect(new Set(log).size).toBe(19);
    expect(m.health.window).toMatchObject({ requests: 19, hits: 19, retries: 0, failedLines: [] });
    // The last step is the merge; the log says what it sent.
    expect(p.lastStep).toEqual({
      kind: 'merge',
      window: W0,
      budget: FLOOR,
      trains: m.health.trains,
    });
    const snap = JSON.parse(m.snap) as { seq: number; ts: number; t: unknown[] };
    expect(snap).toMatchObject({ seq: W0, ts: m.ts });
    expect(snap.t.length).toBeGreaterThan(200);
    expect(m.health).toMatchObject({ mode: 'poll', budget: FLOOR * 2, failures: 0 });
    expect(m.health.window?.lines).toBe(19);
  });

  it('records each step for the log: lines, estimates, predictions, body length', async () => {
    const t = tfl([]);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const at = p.nextAt(start);
    t.at(at);
    expect(await p.step(at, t.fetch)).toBeNull();
    expect(p.lastStep).toMatchObject({ kind: 'part', part: '1/3', window: W0, budget: FLOOR });
    // A step with nothing due logs nothing.
    expect(await p.step(at + 100, t.fetch)).toBeNull();
    expect(p.lastStep).toBeNull();
    const { steps } = await oneWindow(p, t, at);
    const slice = steps.find((s) => s.kind === 'slice');
    expect(slice).toMatchObject({ kind: 'slice', window: W0, budget: FLOOR });
    expect(slice?.lines?.length).toBeGreaterThan(0);
    for (const l of slice?.lines ?? []) {
      expect(l.est).toBeGreaterThanOrEqual(100);
      expect(l).toMatchObject({ bytes: 1_000, ok: true });
    }
  });

  it('runs a heavy line in parts on consecutive alarms: one fetch, then trips, then the update', async () => {
    const log: string[] = [];
    const t = tfl(log);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { steps, merged } = await oneWindow(p, t, start);
    // By the Saturday counts: the Elizabeth line in three alarms, Northern and the DLR in two.
    expect(partsOf(steps, 'elizabeth')).toEqual(['1/3', '2/3', '3/3']);
    expect(partsOf(steps, 'northern')).toEqual(['1/2', '2/2']);
    expect(partsOf(steps, 'dlr')).toEqual(['1/2', '2/2']);
    expect(partsOf(steps, 'victoria')).toEqual([]);
    // Back to back, heaviest first, before the light slices.
    expect(steps.slice(0, 3).map((s) => s.part)).toEqual(['1/3', '2/3', '3/3']);
    expect(steps.findIndex((s) => s.kind === 'slice')).toBeGreaterThan(
      steps.findLastIndex((s) => s.kind === 'part'),
    );
    // One request per line, whatever its parts; each part logs the line's predictions.
    expect(log).toHaveLength(19);
    expect(log.filter((id) => id === 'northern')).toHaveLength(1);
    const n = steps.filter((s) => s.lines?.[0]?.id === 'northern');
    expect(n[0]?.lines?.[0]?.rows).toBeGreaterThan(100);
    expect(n[1]?.lines?.[0]).toEqual(n[0]?.lines?.[0]);
    expect(merged.health.window?.split).toEqual(
      expect.arrayContaining(['elizabeth', 'northern', 'dlr']),
    );
    expect(merged.health.window?.split).not.toContain('victoria');
    expect(merged.health.window).toMatchObject({ lines: 19, requests: 19 });
    // The line's trains are on the map.
    const northern = net.lineIdx.get('northern') ?? -1;
    const trains = (JSON.parse(merged.snap) as { t: number[][] }).t.filter(
      (x) => x[1] === northern,
    );
    expect(trains.length).toBeGreaterThan(40);
  });

  it("drops a heavy line's other parts when TfL does not answer for it", async () => {
    const t = tfl([], new Set(['northern']));
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { steps, merged } = await oneWindow(p, t, start);
    expect(partsOf(steps, 'northern')).toEqual(['1/2']);
    expect(steps.find((s) => s.lines?.[0]?.id === 'northern')?.lines?.[0]?.ok).toBe(false);
    expect(merged.health.window?.failedLines).toEqual(['northern']);
    expect(merged.health.window?.errors).toEqual({ 'HTTP 429': 1 });
  });

  it('sets aside a heavy line whose part ran out of CPU, without fetching it again', async () => {
    const log: string[] = [];
    const t = tfl(log);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    // Up to the Northern line's first part; its second is killed and the platform retries it.
    let now = start;
    for (let guard = 0; guard < 100; guard++) {
      now = Math.max(now, p.nextAt(now));
      t.at(now);
      await p.step(now, t.fetch);
      if (p.lastStep?.part === '1/2' && p.lastStep.lines?.[0]?.id === 'northern') break;
    }
    now = p.nextAt(now);
    t.at(now);
    await p.step(now, t.fetch, true);
    const { merged } = await run(p, t, now, 1);
    const w = merged[0]?.health.window;
    expect(w?.failedLines).toEqual(['northern']);
    expect(w?.errors).toEqual({ Killed: 1 });
    expect(log.filter((id) => id === 'northern')).toHaveLength(1);
    expect(log).toHaveLength(19);
    expect(p.health().budget).toBe(FLOOR);
  });

  it('grows its budget window by window, so fewer, larger slices run', async () => {
    const log: string[] = [];
    const t = tfl(log);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { merged } = await run(p, t, start, 6);
    expect(merged.map((m) => m.health.budget)).toEqual([2_000, 3_000, 3_500, 4_000, 4_000, 4_000]);
    expect(merged.map((m) => m.seq)).toEqual([W0, W0 + 1, W0 + 2, W0 + 3, W0 + 4, W0 + 5]);
    const slices = merged.map((m) => m.health.window?.slices ?? 0);
    expect(slices[5]).toBeLessThan(slices[0] ?? 0);
    expect(merged.every((m) => m.health.budget <= CEILING)).toBe(true);
  });

  it('backs off empty lines and keeps polling lines with trains', async () => {
    const log: string[] = [];
    const t = tfl(log);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { merged } = await run(p, t, start, 2);
    // The recording has 5 lines: the other 14 came back empty in the first window.
    expect(merged[0]?.health.backedOff).toHaveLength(14);
    expect(merged[1]?.health.window?.lines).toBe(5);
    const second = log.slice(-(merged[1]?.health.window?.lines ?? 0));
    expect(new Set(second)).toEqual(FIXTURE_LINES);
  });

  it('after a failed invocation, starts the budget again low and splits the slices left', async () => {
    const log: string[] = [];
    const t = tfl(log);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { end } = await run(p, t, start, 4);
    expect(p.health().budget).toBe(4_000);
    // The next window's first slice fails (the platform retries it).
    let now = p.nextAt(end);
    t.at(now);
    await p.step(now, t.fetch, true);
    expect(p.health()).toMatchObject({ budget: FLOOR, ssthresh: 2_000, failures: 1 });
    const { merged } = await run(p, t, now, 1);
    // No growth for the window that failed.
    expect(merged[0]?.health.budget).toBe(FLOOR);
    now = merged[0]?.ts ?? now;
    const next = await run(p, t, now, 1);
    expect(next.merged[0]?.health.budget).toBe(FLOOR * 2);
  });

  it('sets aside a line that ran out of CPU on its own, so the retry and the loop go on', async () => {
    const log: string[] = [];
    const t = tfl(log);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    // The first slice (the heaviest line, alone) is killed; the platform retries the alarm.
    const at = p.nextAt(start);
    t.at(at);
    await p.step(at, t.fetch, true);
    const { merged } = await run(p, t, at, 1);
    const w = merged[0]?.health.window;
    expect(w?.failedLines).toEqual(['elizabeth']);
    expect(w?.errors).toEqual({ Killed: 1 });
    expect(log).not.toContain('elizabeth');
    expect(log).toHaveLength(18);
  });

  it('after a reset, sets aside every line too heavy to share a slice: what ran is unknown', async () => {
    const log: string[] = [];
    const t = tfl(log);
    const start = W0 * WINDOW_MS + 1_000;
    // A poller just created, retried: it never planned the slice that failed.
    const p = Poller.create(net, start);
    const at = start + 1_000;
    t.at(at);
    await p.step(at, t.fetch, true);
    const { merged } = await run(p, t, at, 1);
    const failed = merged[0]?.health.window?.failedLines ?? [];
    expect(failed).toEqual(expect.arrayContaining(['elizabeth', 'northern', 'central']));
    expect(failed).not.toContain('victoria');
    expect(merged[0]?.health.window?.errors).toEqual({ Killed: failed.length });
    expect(log.filter((id) => failed.includes(id))).toEqual([]);
    expect(merged[0]?.health.window?.lines).toBe(19 - failed.length);
  });

  it("keeps a failed line's trains for a window, then ages them out; others are untouched", async () => {
    const log: string[] = [];
    const t = tfl(log, new Set(['dlr']));
    const start = W0 * WINDOW_MS + 1_000;
    const ok = tfl([]);
    const p = Poller.create(net, start);
    // One window with DLR working, then DLR failing.
    const first = await run(p, ok, start, 1);
    const dlr = net.lineIdx.get('dlr') ?? -1;
    const count = (m: Merged | undefined) =>
      (JSON.parse(m?.snap ?? '{"t":[]}') as { t: number[][] }).t.filter((x) => x[1] === dlr).length;
    expect(count(first.merged[0])).toBeGreaterThan(5);
    const { merged } = await run(p, t, first.end, 4);
    // Only the line that failed fails: one request per line.
    expect(merged.map((m) => m.health.window?.failedLines)).toEqual([
      ['dlr'],
      ['dlr'],
      ['dlr'],
      ['dlr'],
    ]);
    // The status says why, how hard it tried and how slow TfL was.
    expect(merged[0]?.health.window).toMatchObject({
      errors: { 'HTTP 429': 1 },
      detail: '429 server=test',
      retries: 2,
      slowestMs: 120,
    });
    // The first failed window leaves its trains alone: a failed fetch is no evidence they left.
    expect(merged[0]?.health.window?.coasted).toEqual(['dlr']);
    expect(count(merged[0])).toBe(count(first.merged[0]));
    expect(merged[1]?.health.window?.coasted).toEqual([]);
    // Then gone after 3 windows without a listing, except trains held at a terminus (up to 20 min).
    const left = (JSON.parse(merged[3]?.snap ?? '{"t":[]}') as { t: number[][] }).t.filter(
      (x) => x[1] === dlr,
    );
    expect(left.length).toBeLessThan(count(first.merged[0]) / 4);
    expect(left.every((x) => ((x[6] ?? 0) & 1) === 1)).toBe(true);
    const northern = net.lineIdx.get('northern') ?? -1;
    const n = (JSON.parse(merged[3]?.snap ?? '') as { t: number[][] }).t.filter(
      (x) => x[1] === northern,
    );
    expect(n.length).toBeGreaterThan(40);
  });

  it('restores from a checkpoint: same trains and ids, a new boot, the learned threshold', async () => {
    const t = tfl([]);
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { merged, end } = await run(p, t, start, 3);
    const saved: unknown = JSON.parse(p.checkpoint(end));
    const back = Poller.create(net, end + 5_000, saved);
    expect(back.boot).toBe(end + 5_000);
    expect(back.health()).toMatchObject({
      budget: FLOOR,
      ssthresh: 3_000,
      trains: p.health().trains,
    });
    const ids = (m: Merged | undefined) =>
      (JSON.parse(m?.snap ?? '{"t":[]}') as { t: number[][] }).t.map((x) => x[0]).sort();
    const again = await run(back, t, end + 5_000, 1);
    const before = new Set(ids(merged[2]));
    const kept = ids(again.merged[0]).filter((id) => before.has(id)).length;
    expect(kept / before.size).toBeGreaterThan(0.95);
    // Too old, or not a checkpoint: a fresh start.
    expect(Poller.create(net, end + 6 * 60_000, saved).health().trains).toBe(0);
    expect(Poller.create(net, end, { v: 2 }).health().trains).toBe(0);
  });
});

describe('gap heat', () => {
  // The recording is 8 polls; after it, the fake TfL keeps listing the last
  // one, so no train arrives anywhere: gaps grow on every line that answers.
  const start = W0 * WINDOW_MS + 1_000;

  // Four minutes of real trains is too little evidence for the segment guard
  // (§5.8): these tests turn it off to see the gaps, the last one keeps it.
  it('counts gaps from the first answer, then glows where no train has come for too long', async () => {
    expect(hw).not.toBeNull();
    const p = Poller.create(net, start, null, hw, false);
    const live = await run(p, tfl([]), start, 8);
    // Four minutes of real trains on a Saturday afternoon: no gap is long enough yet.
    for (const m of live.merged) {
      expect(heatOf(m.snap)).toEqual([]);
      expect(heatOf(m.delta)).toEqual([]);
      expect(m.health.heat).toEqual([0, 0, 0]);
    }
    const { merged } = await run(p, tfl([]), live.end, 8);
    const last = merged[7];
    if (!last) throw new Error('no merge');
    const heat = heatOf(last.snap);
    // Every message carries the whole list; the delta the same as the snapshot.
    expect(heatOf(last.delta)).toEqual(heat);
    expect(heat.length).toBeGreaterThan(20);
    expect(heat.map(([s]) => s)).toEqual(heat.map(([s]) => s).sort((a, b) => a - b));
    expect(heat.every(([, l]) => l >= 1 && l <= 3)).toBe(true);
    // Every train stopping at once also lowers the lines' coverage of their
    // timetable, which softens the glow (§5.8, line calibration).
    expect(heat.every(([, l]) => l === 1)).toBe(true);
    expect(last.health.arrivals.cover['northern']).toBeLessThan(0.8);
    expect(new Set(heat.map(([s]) => lineOf(s)))).toEqual(new Set(['northern', 'district']));
    const [l1, l2, l3] = last.health.heat ?? [0, 0, 0];
    expect(l1 + l2 + l3).toBe(heat.length);
    // The arrivals it counted, per line, for checking against the timetable.
    expect(last.health.arrivals.since).toBe(start);
    expect(last.health.arrivals.byLine['northern']).toBeGreaterThan(20);
    // Eight minutes in, the lines have their coverage of the plan.
    expect(last.health.arrivals.cover['northern']).toBeGreaterThan(0);
    // Heat only grows while nothing arrives.
    expect(heatOf(merged[3]?.snap ?? '').length).toBeLessThanOrEqual(heat.length);
  });

  it('never glows on a line TfL did not answer for: its trains are not evidence', async () => {
    const p = Poller.create(net, start, null, hw, false);
    const live = await run(p, tfl([]), start, 8);
    const { merged } = await run(p, tfl([], new Set(['northern'])), live.end, 8);
    const heat = merged.flatMap((m) => heatOf(m.snap));
    expect(heat.length).toBeGreaterThan(0);
    expect(heat.filter(([s]) => lineOf(s) === 'northern')).toEqual([]);
  });

  it('holds back segments it has seen too little of, and names them in the health', async () => {
    const p = Poller.create(net, start, null, hw);
    const live = await run(p, tfl([]), start, 8);
    const { merged } = await run(p, tfl([]), live.end, 40);
    const last = merged[39];
    if (!last) throw new Error('no merge');
    // 24 minutes in, four of them live: segments with 12 trains an hour or more
    // have their 4 planned but saw under 40 % of them. Blind, not gaps.
    expect(last.health.blind.length).toBeGreaterThan(5);
    expect(last.health.blind.every((b) => /^[a-z-]+ .+>.+$/.test(b))).toBe(true);
    const blind = new Set(last.health.blind);
    for (const [s] of heatOf(last.snap)) {
      const seg = net.segments[s];
      const name = (st: number) => net.stations[st]?.name ?? '';
      expect(blind.has(`${lineOf(s)} ${name(seg?.from ?? -1)}>${name(seg?.to ?? -1)}`)).toBe(false);
    }
  });

  it('sends no heat without headways for this network', async () => {
    const p = Poller.create(net, start);
    const { merged } = await run(p, tfl([]), start, 12);
    expect(merged.flatMap((m) => heatOf(m.snap))).toEqual([]);
    expect(merged[11]?.health.heat).toBeNull();
  });
});

describe('station board', () => {
  it("serves a station's next trains from the latest predictions, with no extra request", async () => {
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    expect(p.board('940GZZLUCTN', start)?.live).toBe(false);
    const log: string[] = [];
    const { end } = await run(p, tfl(log), start, 2);
    const requests = log.length;
    const b = p.board('940GZZLUCTN', end);
    expect(log).toHaveLength(requests);
    expect(b?.live).toBe(true);
    expect(b?.trains.length).toBeGreaterThan(2);
    expect(b?.trains.every((t) => t.line === 'northern' && t.eta >= end - 30_000)).toBe(true);
    expect(b?.trains.map((t) => t.eta)).toEqual(b?.trains.map((t) => t.eta).sort((x, y) => x - y));
    expect(b?.trains.some((t) => t.dest !== null && t.platform !== null)).toBe(true);
    expect(p.board('940GZZNOWHERE', end)).toBeNull();
  });

  it("keeps a line's last predictions while its polls fail, then stops showing them", async () => {
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { end } = await run(p, tfl([]), start, 1);
    const before = p.board('940GZZLUCTN', end);
    expect(before?.trains.length).toBeGreaterThan(0);
    const failing = tfl([], new Set(['northern']));
    const { end: later } = await run(p, failing, end, 2);
    const during = p.board('940GZZLUCTN', later);
    expect(during?.live).toBe(true);
    expect(during?.trains.every((t) => t.at === before?.trains[0]?.at)).toBe(true);
    expect(p.board('940GZZLUCTN', later + 3 * 60_000)?.live).toBe(false);
  });
});

describe('warm-up', () => {
  it('runs the engine over made-up predictions for a tube line, the DLR and an Overground line', () => {
    const body = synthetic(net, 'victoria', Date.parse('2026-12-19T15:43:00Z'));
    expect(body.length).toBeGreaterThan(20);
    expect(warmUp(net, 1)).toBeGreaterThan(60);
    expect(synthetic(net, 'no-such-line', 0)).toEqual([]);
  });
});

describe('live station busyness in the slices (§13.2)', () => {
  /** A fake TfL crowding API: every station has data, measured 9 minutes ago. */
  function crowding(paths: string[]) {
    let now = 0;
    const fetch: FetchPath = (path) => {
      paths.push(path);
      const live = path.endsWith('/Live');
      return Promise.resolve({
        ok: true,
        status: 200,
        receivedAt: now + 50,
        date: now,
        body: live
          ? {
              dataAvailable: true,
              percentageOfBaseline: 0.42,
              timeUtc: new Date(now - 9 * 60_000).toISOString(),
            }
          : { isFound: false },
        error: null,
        cache: null,
        tries: 1,
        bytes: 128,
        detail: null,
      });
    };
    return { fetch, at: (t: number) => (now = t) };
  }

  it('plans its requests into the slices, one extra slice a window at most, and serves the value with the board', async () => {
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const paths: string[] = [];
    const c = crowding(paths);
    const t = tfl([]);
    // One clock for both fakes.
    const both = {
      fetch: t.fetch,
      at: (now: number) => {
        c.at(now);
        return t.at(now);
      },
    };
    const steps: StepLog[] = [];
    const { merged, end } = await run(p, both, start, 4, c.fetch, steps);
    // The first window was planned before the poller saw a crowding fetch; then
    // the room in the lines' slices and one slice of their own, growing with the budget.
    const asked = merged.slice(1).map((m) => m.health.window?.crowd.asked ?? 0);
    expect(asked.every((n) => n > 0 && n <= 30)).toBe(true);
    expect(asked[2]).toBeGreaterThanOrEqual(12);
    const slices = steps.filter((s) => s.kind === 'slice');
    for (const s of slices) {
      const n = (s.crowd?.live ?? 0) + (s.crowd?.day ?? 0);
      // ≤ 12 items a slice, so ≤ 36 subrequests with every line retried twice.
      expect((s.lines?.length ?? 0) + n).toBeLessThanOrEqual(12);
    }
    for (const w of new Set(slices.map((s) => s.window))) {
      const own = slices.filter((s) => s.window === w && (s.lines?.length ?? 0) === 0);
      expect(own.length).toBeLessThanOrEqual(1);
    }
    // No crowding request in a part: heavy lines use their whole budget.
    expect(steps.filter((s) => s.kind === 'part').every((s) => s.crowd === undefined)).toBe(true);
    const id = /^\/crowding\/([0-9A-Z]+)\/Live$/.exec(paths[0] ?? '')?.[1] ?? '';
    expect(p.board(id, end)?.busy).toMatchObject({ now: 0.42, usual: null });
    const last = merged.at(-1)?.health;
    expect(last?.crowd.has).toBeGreaterThan(0);
    expect(merged.reduce((n, m) => n + (m.health.window?.crowd.asked ?? 0), 0)).toBe(paths.length);
    // The checkpoint carries it to a restored poller.
    const back = Poller.create(net, end, JSON.parse(p.checkpoint(end)));
    expect(back.board(id, end)?.busy).toEqual(p.board(id, end)?.busy);
  });

  it('keeps to 30 requests a window when a failure replans it', async () => {
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const c = crowding([]);
    const t = tfl([]);
    const both = {
      fetch: t.fetch,
      at: (now: number) => {
        c.at(now);
        return t.at(now);
      },
    };
    const { end } = await run(p, both, start, 3, c.fetch);
    // The next window's first two steps run, then one fails and is retried.
    let now = end;
    for (let i = 0; i < 2; i++) {
      now = Math.max(now, p.nextAt(now));
      both.at(now);
      await p.step(now, t.fetch, false, c.fetch);
    }
    now = p.nextAt(now);
    both.at(now);
    await p.step(now, t.fetch, true, c.fetch);
    const steps: StepLog[] = [];
    const { merged } = await run(p, both, now, 1, c.fetch, steps);
    expect(merged[0]?.health.window?.crowd.asked).toBeLessThanOrEqual(30);
    const own = steps.filter((s) => s.kind === 'slice' && (s.lines?.length ?? 0) === 0);
    expect(own.length).toBeLessThanOrEqual(1);
  });

  it("takes busyness from a complex's own stops, not one it reaches", async () => {
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const { end } = await run(p, tfl([]), start, 1);
    const saved = JSON.parse(p.checkpoint(end)) as { crowd: unknown };
    const at = end - 9 * 60_000;
    saved.crowd = [
      ['910GFRNDXR', 1, 0.42, at, end + 600_000],
      ['940GZZLUBBN', 0, null, null, end + 86_400_000],
    ];
    const back = Poller.create(net, end, saved);
    // Barbican lists the Elizabeth line at Farringdon, but its busyness is its own.
    expect(back.board('940GZZLUBBN', end)?.busy).toBeNull();
    expect(back.board('940GZZLUFCN', end)?.busy?.now).toBe(0.42);
    expect(back.board('910GFRNDXR', end)?.busy?.now).toBe(0.42);
    // The answer names the stop asked about.
    expect(back.board('910GFRNDXR', end)?.id).toBe('910GFRNDXR');
  });

  it('asks nothing without a crowding fetch', async () => {
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const steps: StepLog[] = [];
    const { end } = await run(p, tfl([]), start, 1, null, steps);
    expect(steps.every((s) => s.crowd === undefined)).toBe(true);
    expect(p.board('940GZZLUCTN', end)?.busy).toBeNull();
    expect(p.health().crowd).toMatchObject({ has: 0, none: 0 });
  });
});

describe('train card (§11)', () => {
  it("serves every train's journey under the id on the map, with no extra request", async () => {
    const start = W0 * WINDOW_MS + 1_000;
    const p = Poller.create(net, start);
    const log: string[] = [];
    const { merged, end } = await run(p, tfl(log), start, 3);
    const requests = log.length;
    const { t: tuples } = JSON.parse(merged[2]?.snap ?? '{}') as { t: number[][] };
    expect(tuples.length).toBeGreaterThan(100);
    let listed = 0;
    let onward = 0;
    let gaps = 0;
    for (const [id = -1, line = -1, seg = -1] of tuples) {
      const c = p.train(id, end);
      expect(c).toMatchObject({ id, live: true, line: net.lines[line]?.id });
      if (!c || c.stops.length === 0) continue;
      listed++;
      expect(c.stops.map((s) => s.eta)).toEqual(c.stops.map((s) => s.eta).sort((a, b) => a - b));
      const to = net.stations[net.segments[seg]?.to ?? -1]?.id;
      if (c.stops.some((s) => s.id === to)) onward++;
      if (c.ahead !== null || c.behind !== null) gaps++;
      expect(c.ahead ?? 60).toBeGreaterThan(0);
      expect(c.behind ?? 60).toBeGreaterThan(0);
    }
    // Trains held at a terminus or not listed this poll have no stops; nearly all others do.
    expect(listed / tuples.length).toBeGreaterThan(0.85);
    expect(onward / listed).toBeGreaterThan(0.9);
    expect(gaps / listed).toBeGreaterThan(0.6);
    expect(log).toHaveLength(requests);
    expect(p.train(9_999_999, end)).toBeNull();
    // Predictions gone stale: the train is known, its times are not shown.
    const old = p.train(tuples[0]?.[0] ?? -1, end + 4 * 60_000);
    expect(old).toMatchObject({ live: false, stops: [] });
  });
});
