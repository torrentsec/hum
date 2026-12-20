import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { loadNetwork } from '../src/network.ts';
import { clockOffset, emptyDropped, normalise } from '../src/normalise.ts';
import { FLAG_DWELL, FLAG_STALE, Tracker, type Train } from '../src/tracker.ts';
import { buildTrips } from '../src/trips.ts';
import { DeltaEncoder, project, snapshot, type TrainTuple } from '../src/wire.ts';
import { loadFixture, realNetworkFile, T0, ticks } from './helpers.ts';

function train(over: Partial<Train> & { id: number }): Train {
  return {
    line: 0,
    key: 'l:101:',
    vehicle: '101',
    dest: null,
    seg: 3,
    fraction: 0.5,
    eta: 60,
    arrive: null,
    n: 0,
    uncertain: false,
    unseen: 0,
    dwellSince: null,
    loc: null,
    ...over,
  };
}

describe('snapshot', () => {
  it('encodes every train as a tuple, with each location text once', () => {
    const s = snapshot(
      [
        train({ id: 1, loc: 'Between A and B' }),
        train({ id: 2, fraction: 1, eta: -1, dwellSince: T0, loc: 'At Platform' }),
        train({ id: 3, fraction: 0.2504, loc: 'Between A and B', unseen: 1 }),
        train({ id: 4 }),
      ],
      { seq: 7, ts: T0, net: 'abc' },
    );
    expect(s).toMatchObject({ v: 1, seq: 7, ts: T0, net: 'abc', heat: [] });
    expect(s.locs).toEqual(['Between A and B', 'At Platform']);
    expect(s.t).toEqual([
      [1, 0, 3, 500, 60, 0, 0, 0],
      [2, 0, 3, 1000, -1, 0, FLAG_DWELL, 1],
      [3, 0, 3, 250, 60, 0, FLAG_STALE, 0],
      [4, 0, 3, 500, 60, 0, 0, -1],
    ] satisfies TrainTuple[]);
    expect(s.quiet).toBeUndefined();
  });

  it('marks an empty network quiet', () => {
    expect(snapshot([], { seq: 1, ts: T0, net: 'abc' }).quiet).toBe(true);
  });
});

describe('DeltaEncoder', () => {
  it('sends only trains the client would draw wrongly by extrapolating', () => {
    const enc = new DeltaEncoder();
    const first = enc.encode([train({ id: 1 }), train({ id: 2 })], [], { seq: 1, ts: T0 });
    expect(first.t.map((t) => t[0])).toEqual([1, 2]);

    // 30 s on, train 1 is where the client expects it (half of the rest, 30 s
    // to go); train 2 is 10 s late.
    const second = enc.encode(
      [train({ id: 1, fraction: 0.75, eta: 30 }), train({ id: 2, fraction: 0.6, eta: 40 })],
      [],
      { seq: 2, ts: T0 + 30_000 },
    );
    expect(second.t.map((t) => t[0])).toEqual([2]);
    expect(second).toMatchObject({ v: 1, seq: 2, ts: T0 + 30_000, gone: [] });
  });

  it('sends a train whose segment, flags or location text changed, and the gone ids', () => {
    const enc = new DeltaEncoder();
    enc.encode(
      [train({ id: 1, eta: -1 }), train({ id: 2, eta: -1 }), train({ id: 3, eta: -1 })],
      [],
      { seq: 1, ts: T0 },
    );
    const d = enc.encode(
      [
        train({ id: 1, eta: -1, seg: 4 }),
        train({ id: 2, eta: -1, uncertain: true }),
        train({ id: 3, eta: -1, loc: 'At Platform' }),
        train({ id: 4 }),
      ],
      [9],
      { seq: 2, ts: T0 + 30_000 },
    );
    expect(d.t.map((t) => t[0])).toEqual([1, 2, 3, 4]);
    expect(d.locs).toEqual(['At Platform']);
    expect(d.t[2]?.[7]).toBe(0);
    expect(d.gone).toEqual([9]);
  });

  it('sends a train that starts or stops holding', () => {
    const enc = new DeltaEncoder();
    enc.encode([train({ id: 1, eta: 60 })], [], { seq: 1, ts: T0 });
    const d = enc.encode([train({ id: 1, fraction: 0.5, eta: -1 })], [], {
      seq: 2,
      ts: T0 + 1000,
    });
    expect(d.t).toHaveLength(1);
  });
});

describe('a whole-London frame on the wire', () => {
  it('stays inside the 40 KB gzipped budget (SPEC §5.7)', () => {
    const real = loadNetwork(realNetworkFile());
    const [tick] = ticks(loadFixture('tfl-arrivals/london-all-modes--20261219T1542Z.json.gz'));
    if (!tick) throw new Error('fixture has no tick');
    const responses = tick.frames.map((f) => ({
      receivedAt: Date.parse(f.receivedAt),
      date: Date.parse(f.date),
      body: f.data,
    }));
    const offset = clockOffset(responses);
    const ps = responses.flatMap((r) => normalise(r.body, offset, tick.t, real, emptyDropped()));
    const { trains } = new Tracker(real).update(buildTrips(ps, real), tick.t);
    const s = snapshot(trains, { seq: 1, ts: tick.t, net: real.hash });
    expect(s.t.length).toBeGreaterThan(500);
    const gz = gzipSync(JSON.stringify(s)).length;
    expect(gz).toBeLessThan(40_000);
  });
});

describe('project', () => {
  const at = (line: number) => (line === 0 ? T0 : line === 1 ? T0 + 20_000 : null);

  it("moves each train on from its own line's time, as a client would", () => {
    const [a, b] = project(
      [train({ id: 1 }), train({ id: 2, line: 1, fraction: 0.2, eta: 100 })],
      at,
      T0 + 30_000,
    );
    expect(a).toMatchObject({ id: 1, fraction: 0.75, eta: 30 });
    expect(b).toMatchObject({ id: 2, fraction: 0.28, eta: 90 });
  });

  it('stops at the segment end, and leaves holding trains and unknown times alone', () => {
    const held = train({ id: 2, fraction: 1, eta: -1 });
    const unknown = train({ id: 3, line: 2 });
    const [late, h, u, early] = project(
      [train({ id: 1, eta: 20 }), held, unknown, train({ id: 4, line: 1 })],
      at,
      T0 + 30_000,
    );
    expect(late).toMatchObject({ fraction: 1, eta: 0 });
    expect(h).toBe(held);
    expect(u).toBe(unknown);
    expect(early).toMatchObject({ fraction: 0.5 + 0.5 * (10 / 60), eta: 50 });
  });

  it('never moves a train back', () => {
    const t = train({ id: 1 });
    expect(project([t], at, T0 - 5_000)[0]).toBe(t);
  });
});
