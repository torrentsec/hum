import { describe, expect, it } from 'vitest';
import { loadNetwork, segmentOf } from '../src/network.ts';
import { clockOffset, emptyDropped, normalise, type Prediction } from '../src/normalise.ts';
import {
  FLAG_DWELL,
  FLAG_STALE,
  FLAG_UNCERTAIN,
  flagsOf,
  forwardPath,
  Tracker,
  type TrackResult,
  type Train,
} from '../src/tracker.ts';
import { buildTrips } from '../src/trips.ts';
import {
  loadFixture,
  makeNetwork,
  pred,
  realNetworkFile,
  st,
  T0,
  ticks,
  type TestLine,
} from './helpers.ts';

// A tube line both ways, branches joining at J, a journey line (Overground-like)
// with a terminus at R, and a DLR-like line without vehicle ids.
const tube: TestLine = {
  id: 'l',
  patterns: [
    { stops: ['A', 'B', 'C', 'D', 'E'], dir: 'outbound' },
    { stops: ['E', 'D', 'C', 'B', 'A'], dir: 'inbound' },
  ],
};
const branches: TestLine = {
  id: 'n',
  patterns: [{ stops: ['C2', 'C1', 'J', 'B9', 'A9'] }, { stops: ['D2', 'D1', 'J', 'B9', 'A9'] }],
};
const journeys: TestLine = {
  id: 'j',
  mode: 'overground',
  patterns: [{ stops: ['P', 'Q', 'R'] }, { stops: ['R', 'Q', 'P'] }],
};
const dlr: TestLine = { id: 'd', mode: 'dlr', patterns: [{ stops: ['W', 'X', 'Y', 'Z'] }] };

const net = loadNetwork(makeNetwork([tube, branches, journeys, dlr]));

function seg(line: string, from: string, to: string): number | undefined {
  return segmentOf(net, net.lineIdx.get(line) ?? -1, st(net, from), st(net, to));
}

/** One poll `atS` seconds after T0. */
function poll(tr: Tracker, atS: number, preds: Prediction[]): TrackResult {
  return tr.update(buildTrips(preds, net), T0 + atS * 1000);
}

function only(r: TrackResult): Train {
  expect(r.trains).toHaveLength(1);
  return r.trains[0] as Train;
}

describe('tracker', () => {
  it("keeps a train's id from poll to poll and moves it on", () => {
    const tr = new Tracker(net);
    const stops = [pred(net, 'l', 'C', 60), pred(net, 'l', 'D', 180)];
    const first = only(poll(tr, 0, stops));
    expect(first).toMatchObject({ seg: seg('l', 'B', 'C'), fraction: 0.5, eta: 60 });
    const id = first.id;
    expect(only(poll(tr, 30, stops))).toMatchObject({ id, fraction: 0.75, eta: 30 });
  });

  it('smooths an ETA that jumps between polls', () => {
    const tr = new Tracker(net);
    poll(tr, 0, [pred(net, 'l', 'C', 60), pred(net, 'l', 'D', 180)]);
    // C slips 60 s: half of it is taken, so C is 60 s off, not 90.
    const t = only(poll(tr, 30, [pred(net, 'l', 'C', 120), pred(net, 'l', 'D', 240)]));
    expect(t).toMatchObject({ fraction: 0.5, eta: 60 });
  });

  it('never moves a train backwards', () => {
    const tr = new Tracker(net);
    const a = only(poll(tr, 0, [pred(net, 'l', 'C', 30), pred(net, 'l', 'D', 150)]));
    // A long delay would put it back to 0.29 of B → C: it waits instead.
    const b = only(poll(tr, 30, [pred(net, 'l', 'C', 200), pred(net, 'l', 'D', 320)]));
    expect(b).toMatchObject({ id: a.id, seg: a.seg, fraction: 0.75, eta: -1 });

    // A later poll that resolves to the segment before: it stays where it was.
    const tr2 = new Tracker(net);
    const c = only(poll(tr2, 0, [pred(net, 'l', 'D', 60), pred(net, 'l', 'E', 180)]));
    const d = only(
      poll(tr2, 30, [pred(net, 'l', 'C', 30), pred(net, 'l', 'D', 150), pred(net, 'l', 'E', 270)]),
    );
    expect(d).toMatchObject({ id: c.id, seg: seg('l', 'C', 'D'), fraction: 0.5, eta: -1 });
  });

  it('keeps a train that is no longer listed for two polls, stale, then drops it', () => {
    const tr = new Tracker(net);
    const a = only(poll(tr, 0, [pred(net, 'l', 'C', 60), pred(net, 'l', 'D', 180)]));
    const b = only(poll(tr, 30, []));
    expect(b).toMatchObject({ id: a.id, fraction: 0.75 });
    expect(flagsOf(b) & FLAG_STALE).toBe(FLAG_STALE);
    const c = only(poll(tr, 60, []));
    expect(c).toMatchObject({ id: a.id, fraction: 1 });
    const d = poll(tr, 90, []);
    expect(d.trains).toHaveLength(0);
    expect(d.gone).toEqual([a.id]);
  });

  it('records an arrival at every station a train passed between polls', () => {
    const tr = new Tracker(net);
    const a = only(poll(tr, 0, [pred(net, 'l', 'B', 30), pred(net, 'l', 'C', 150)]));
    // 300 s later it is halfway along D → E: it passed B, C and D.
    const r = poll(tr, 300, [pred(net, 'l', 'E', 360)]);
    expect(only(r)).toMatchObject({ id: a.id, seg: seg('l', 'D', 'E'), fraction: 0.5 });
    expect(r.arrivals.map((x) => [x.station, (x.at - T0) / 1000])).toEqual([
      [st(net, 'B'), 30],
      [st(net, 'C'), 135],
      [st(net, 'D'), 240],
    ]);
    expect(r.arrivals.every((x) => x.train === a.id)).toBe(true);
    // Each names the segment it completed (for gap heat, SPEC §5.8).
    expect(r.arrivals.map((x) => x.seg)).toEqual([
      seg('l', 'A', 'B'),
      seg('l', 'B', 'C'),
      seg('l', 'C', 'D'),
    ]);
  });

  it('keeps the id when a branch guess is corrected', () => {
    const tr = new Tracker(net);
    const stops = [pred(net, 'n', 'J', 60), pred(net, 'n', 'B9', 180)];
    const a = only(poll(tr, 0, stops));
    expect(flagsOf(a) & FLAG_UNCERTAIN).toBe(FLAG_UNCERTAIN);
    const b = only(
      poll(
        tr,
        30,
        stops.map((p) => ({ ...p, loc: 'Between D1 and J' })),
      ),
    );
    expect(b).toMatchObject({ id: a.id, seg: seg('n', 'D1', 'J'), uncertain: false });
  });

  it('gives a train that reverses a new id', () => {
    const tr = new Tracker(net);
    const a = only(poll(tr, 0, [pred(net, 'l', 'E', 30, { dest: 'E' })]));
    // At the platform of E, now bound for A, leaving at 130 s.
    const r = poll(tr, 60, [
      pred(net, 'l', 'E', 40, { dest: 'A' }),
      pred(net, 'l', 'D', 250, { dest: 'A' }),
    ]);
    const b = only(r);
    expect(r.gone).toEqual([a.id]);
    expect(b.id).not.toBe(a.id);
    expect(b).toMatchObject({ seg: seg('l', 'E', 'D'), fraction: 0, eta: -1 });
    // It got to E before it turned back: the arrival counts (gap heat, SPEC §5.8).
    expect(r.arrivals.map((x) => [x.train, x.station, x.seg, (x.at - T0) / 1000])).toEqual([
      [a.id, st(net, 'E'), seg('l', 'D', 'E'), 30],
    ]);
  });

  it('records no arrival for a train flipped round between two stations it was not bound for', () => {
    const tr = new Tracker(net);
    only(
      poll(tr, 0, [
        pred(net, 'l', 'C', 60, { dest: 'E' }),
        pred(net, 'l', 'D', 180, { dest: 'E' }),
      ]),
    );
    const r = poll(tr, 30, [
      pred(net, 'l', 'B', 60, { dest: 'A' }),
      pred(net, 'l', 'A', 180, { dest: 'A' }),
    ]);
    expect(only(r).seg).toBe(seg('l', 'C', 'B'));
    expect(r.arrivals).toEqual([]);
  });

  describe('at a terminus', () => {
    const arriving = (atS: number) => pred(net, 'j', 'R', atS, { vehicle: 'j1', dest: 'R' });

    it('holds an arrived train at the platform until a trip starting there leaves', () => {
      const tr = new Tracker(net);
      const a = only(poll(tr, 0, [arriving(30)]));
      // Its journey ends: the train stays at R, not stale.
      const b = poll(tr, 60, []);
      expect(only(b)).toMatchObject({ id: a.id, seg: seg('j', 'Q', 'R'), fraction: 1, eta: -1 });
      expect(flagsOf(only(b))).toBe(FLAG_DWELL);
      expect(b.arrivals.map((x) => [x.station, (x.at - T0) / 1000])).toEqual([[st(net, 'R'), 30]]);
      expect(b.arrivals[0]?.seg).toBe(seg('j', 'Q', 'R'));
      expect(only(poll(tr, 600, [])).id).toBe(a.id);

      // A journey already under way from R towards Q does not take its place.
      const through = poll(tr, 630, [pred(net, 'j', 'Q', 660, { vehicle: 'j3', dest: 'P' })]);
      expect(through.gone).toEqual([]);
      expect(through.trains).toHaveLength(2);

      // A journey from R leaves (origin at a placeholder, Q due in 40 s): it
      // replaces the held train, which fades out.
      const c = poll(tr, 960, [
        pred(net, 'j', 'R', 910, { vehicle: 'j2', dest: 'P' }),
        pred(net, 'j', 'Q', 1000, { vehicle: 'j2', dest: 'P' }),
      ]);
      expect(c.gone).toContain(a.id);
      expect(c.trains.find((t) => t.vehicle === 'j2')).toMatchObject({
        seg: seg('j', 'R', 'Q'),
        dwellSince: null,
      });
    });

    it('lets a held train go after 20 minutes', () => {
      const tr = new Tracker(net);
      const a = only(poll(tr, 0, [arriving(30)]));
      poll(tr, 60, []);
      expect(poll(tr, 60 + 1200, []).trains).toHaveLength(1);
      expect(poll(tr, 60 + 1230, []).gone).toEqual([a.id]);
    });
  });

  it('follows trains without vehicle ids by position, not by key', () => {
    const tr = new Tracker(net);
    const none = { vehicle: null, dest: 'Z' };
    // Two trains bound for Z: one on W → X, one on Y → Z.
    const a = poll(tr, 0, [
      pred(net, 'd', 'X', 60, none),
      pred(net, 'd', 'Y', 180, none),
      pred(net, 'd', 'Z', 60, none),
    ]);
    expect(a.trains).toHaveLength(2);
    const behind = a.trains.find((t) => t.seg === seg('d', 'W', 'X'));
    // The front train has arrived; the other one moved on to X → Y.
    const b = poll(tr, 90, [pred(net, 'd', 'Y', 180, none)]);
    expect(b.trains.find((t) => t.seg === seg('d', 'X', 'Y'))?.id).toBe(behind?.id);
  });

  it('keeps an id-less train that was held at a station and turns out to be short of it', () => {
    const tr = new Tracker(net);
    const none = { vehicle: null, dest: 'Z' };
    // Y 300 s off: held at X (it may still be short of X).
    const a = only(poll(tr, 0, [pred(net, 'd', 'Y', 300, none), pred(net, 'd', 'Z', 420, none)]));
    expect(a).toMatchObject({ seg: seg('d', 'X', 'Y'), fraction: 0, eta: -1 });
    const b = only(poll(tr, 30, [pred(net, 'd', 'X', 60, none), pred(net, 'd', 'Y', 180, none)]));
    expect(b).toMatchObject({ id: a.id, seg: seg('d', 'X', 'Y'), fraction: 0, eta: -1 });
  });

  it('keeps an id-less train whose destination changes', () => {
    const tr = new Tracker(net);
    const a = only(poll(tr, 0, [pred(net, 'd', 'X', 60, { vehicle: null, dest: 'Z' })]));
    const b = only(poll(tr, 30, [pred(net, 'd', 'X', 60, { vehicle: null, dest: 'Y' })]));
    expect(b).toMatchObject({ id: a.id, fraction: 0.75 });
  });

  it('holds a train whose trip is listed but too far off to place', () => {
    const tr = new Tracker(net);
    const a = only(poll(tr, 0, [pred(net, 'l', 'C', 60), pred(net, 'l', 'D', 180)]));
    const b = only(poll(tr, 30, [pred(net, 'l', 'C', 900), pred(net, 'l', 'D', 1020)]));
    expect(b).toMatchObject({ id: a.id, fraction: 0.5, eta: -1 });
    expect(flagsOf(b) & FLAG_STALE).toBe(0);
  });

  it('picks up where it left off after a restart', () => {
    const tr = new Tracker(net);
    const stops = [pred(net, 'l', 'C', 60), pred(net, 'l', 'D', 180)];
    const a = only(poll(tr, 0, stops));
    const saved: unknown = JSON.parse(JSON.stringify(tr.save()));
    const back = Tracker.restore(net, saved);
    expect(only(poll(back, 30, stops))).toMatchObject({ id: a.id, fraction: 0.75 });
    const other = poll(back, 60, [...stops, pred(net, 'l', 'B', 90, { vehicle: '102' })]);
    expect(other.trains.find((t) => t.vehicle === '102')?.id).toBeGreaterThan(a.id);
  });

  it('starts afresh from state saved for another network build, or from garbage', () => {
    const tr = new Tracker(net);
    poll(tr, 0, [pred(net, 'l', 'C', 60), pred(net, 'l', 'D', 180)]);
    const saved = { ...tr.save(), net: 'another-build' };
    expect(poll(Tracker.restore(net, saved), 30, []).trains).toHaveLength(0);
    for (const junk of [null, 42, 'x', {}, { net: net.hash, trains: 'no' }]) {
      expect(poll(Tracker.restore(net, junk), 30, []).trains).toHaveLength(0);
    }
  });

  it('finds the way forward along the segment graph, never back', () => {
    const ab = seg('l', 'A', 'B') ?? -1;
    const cd = seg('l', 'C', 'D') ?? -1;
    expect(forwardPath(net, ab, cd)).toEqual([seg('l', 'B', 'C'), cd]);
    expect(forwardPath(net, cd, ab)).toBeNull();
    expect(forwardPath(net, ab, seg('l', 'B', 'A') ?? -1)).toBeNull();
  });
});

describe('tracker on 8 recorded polls (tube + DLR, 30 s apart)', () => {
  const real = loadNetwork(realNetworkFile());
  const polls = ticks(loadFixture('tfl-arrivals/branches-loops-sequence--20261219T1542Z.json.gz'));
  const tr = new Tracker(real);
  const results = polls.map((tick) => {
    const responses = tick.frames.map((f) => ({
      receivedAt: Date.parse(f.receivedAt),
      date: Date.parse(f.date),
      body: f.data,
    }));
    const offset = clockOffset(responses);
    const ps = responses.flatMap((r) => normalise(r.body, offset, tick.t, real, emptyDropped()));
    return { t: tick.t, r: tr.update(buildTrips(ps, real), tick.t) };
  });

  it('keeps nearly every train under the same id', () => {
    expect(results).toHaveLength(8);
    for (let i = 1; i < results.length; i++) {
      const prev = new Set(results[i - 1]?.r.trains.map((t) => t.id));
      const now = results[i]?.r.trains ?? [];
      const fresh = now.filter((t) => !prev.has(t.id)).length;
      // Measured: at most 6 of ≈ 240 new and 5 gone per poll (trains entering
      // service and leaving at termini).
      expect(fresh / now.length).toBeLessThan(0.03);
      expect((results[i]?.r.gone.length ?? 0) / prev.size).toBeLessThan(0.03);
    }
  });

  it('never moves a train backwards', () => {
    for (let i = 1; i < results.length; i++) {
      const before = new Map(results[i - 1]?.r.trains.map((t) => [t.id, t]));
      for (const t of results[i]?.r.trains ?? []) {
        const b = before.get(t.id);
        if (!b) continue;
        if (b.seg === t.seg) expect(t.fraction).toBeGreaterThanOrEqual(b.fraction);
        else {
          const sibling = real.segments[b.seg]?.to === real.segments[t.seg]?.to;
          expect(sibling || forwardPath(real, b.seg, t.seg) !== null).toBe(true);
        }
      }
    }
  });

  it('records arrivals and settles branch guesses', () => {
    const arrivals = results.reduce((n, x) => n + x.r.arrivals.length, 0);
    expect(arrivals).toBeGreaterThan(100);
    // Every arrival's segment ends at its station, on its train's line.
    for (const { r } of results)
      for (const a of r.arrivals) {
        expect(real.segments[a.seg]?.to).toBe(a.station);
        expect(real.segments[a.seg]?.line).toBe(a.line);
      }
    const unsure = (i: number) =>
      results[i]?.r.trains.filter((t) => (flagsOf(t) & FLAG_UNCERTAIN) !== 0).length ?? 0;
    expect(unsure(7)).toBeLessThanOrEqual(unsure(0));
  });
});

describe('tracker, scoped to some lines (SPEC §4.4)', () => {
  const lineOf = (id: string): number => net.lineIdx.get(id) ?? -1;

  it("leaves other lines' trains as they were, even with no trips for them", () => {
    const tr = new Tracker(net);
    poll(tr, 0, [
      pred(net, 'l', 'C', 60),
      pred(net, 'l', 'D', 180),
      pred(net, 'j', 'Q', 60, { vehicle: 'j1' }),
    ]);
    const before = tr.save().trains.find((t) => t.line === lineOf('l'));
    const r = tr.update([], T0 + 300_000, new Set([lineOf('j')]));
    expect(r.trains.find((t) => t.line === lineOf('l'))).toEqual(before);
    const j = r.trains.find((t) => t.line === lineOf('j'));
    expect(j && flagsOf(j) & FLAG_STALE).toBe(FLAG_STALE);
  });

  it('ignores trips of lines outside the scope', () => {
    const tr = new Tracker(net);
    const trips = buildTrips([pred(net, 'l', 'C', 60), pred(net, 'j', 'Q', 60)], net);
    const r = tr.update(trips, T0, new Set([lineOf('j')]));
    expect(r.trains.map((t) => t.line)).toEqual([lineOf('j')]);
  });

  it("times skipped-station arrivals from the line's own last poll", () => {
    const tr = new Tracker(net);
    const a = only(poll(tr, 0, [pred(net, 'l', 'B', 30), pred(net, 'l', 'C', 150)]));
    // Another line polled at 200 s must not move line l's "since" on.
    tr.update(
      buildTrips([pred(net, 'd', 'X', 30, { vehicle: null })], net),
      T0 + 200_000,
      new Set([lineOf('d')]),
    );
    const r = tr.update(
      buildTrips([pred(net, 'l', 'E', 360)], net),
      T0 + 300_000,
      new Set([lineOf('l')]),
    );
    expect(r.arrivals.filter((x) => x.train === a.id).map((x) => (x.at - T0) / 1000)).toEqual([
      30, 135, 240,
    ]);
  });

  it('keeps the per-line poll times across a restart', () => {
    const tr = new Tracker(net);
    poll(tr, 0, [pred(net, 'l', 'B', 30), pred(net, 'l', 'C', 150)]);
    tr.update([], T0 + 200_000, new Set([lineOf('d')]));
    const back = Tracker.restore(net, JSON.parse(JSON.stringify(tr.save())));
    const r = back.update(
      buildTrips([pred(net, 'l', 'E', 360)], net),
      T0 + 300_000,
      new Set([lineOf('l')]),
    );
    expect(r.arrivals.map((x) => (x.at - T0) / 1000)).toEqual([30, 135, 240]);
    expect(back.lineTime(lineOf('l'))).toBe(T0 + 300_000);
    expect(back.lineTime(lineOf('d'))).toBe(T0 + 200_000);
    expect(back.lineTime(lineOf('j'))).toBe(T0);
    expect(back.current()).toEqual(r.trains);
  });

  it('gives the same trains as a full update when lines are updated in groups', () => {
    const real = loadNetwork(realNetworkFile());
    const polls = ticks(
      loadFixture('tfl-arrivals/branches-loops-sequence--20261219T1542Z.json.gz'),
    );
    const ids = (names: string[]) => new Set(names.map((n) => real.lineIdx.get(n) ?? -1));
    const groups = [ids(['northern', 'dlr']), ids(['circle', 'district']), ids(['piccadilly'])];
    const full = new Tracker(real);
    const split = new Tracker(real);
    /** A train without its id, and its arrivals, comparable across the two trackers. */
    const view = (r: TrackResult) => ({
      trains: r.trains
        .map(({ id: _id, ...rest }) => rest)
        .sort((x, y) => x.line - y.line || x.key.localeCompare(y.key) || x.seg - y.seg),
      gone: r.gone.length,
      arrivals: r.arrivals
        .map(({ train: _t, ...rest }) => rest)
        .sort((x, y) => x.line - y.line || x.station - y.station || x.at - y.at),
    });
    let compared = 0;
    for (const tick of polls) {
      const responses = tick.frames.map((f) => ({
        receivedAt: Date.parse(f.receivedAt),
        date: Date.parse(f.date),
        body: f.data,
      }));
      const offset = clockOffset(responses);
      const ps = responses.flatMap((r) => normalise(r.body, offset, tick.t, real, emptyDropped()));
      const trips = buildTrips(ps, real);
      const a = view(full.update(trips, tick.t));
      const parts = groups.map((g) =>
        split.update(
          trips.filter((t) => g.has(t.line)),
          tick.t,
          g,
        ),
      );
      const last = parts.at(-1);
      expect(last).toBeDefined();
      if (!last) continue;
      const b = view({
        ...last,
        gone: parts.flatMap((p) => p.gone),
        arrivals: parts.flatMap((p) => p.arrivals),
      });
      expect(b).toEqual(a);
      compared += a.trains.length;
    }
    expect(compared).toBeGreaterThan(1500);
  });
});
