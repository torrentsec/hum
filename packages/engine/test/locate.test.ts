import { describe, expect, it } from 'vitest';
import { locate } from '../src/locate.ts';
import { loadNetwork, segmentOf, type Network } from '../src/network.ts';
import { clockOffset, emptyDropped, normalise } from '../src/normalise.ts';
import { buildTrips } from '../src/trips.ts';
import {
  loadFixture,
  makeNetwork,
  pred,
  realNetworkFile,
  st,
  T0,
  TEST_RUN_S,
  ticks,
  type TestLine,
} from './helpers.ts';

const line: TestLine = { id: 'l', patterns: [{ stops: ['A', 'B', 'C', 'D'], dir: 'outbound' }] };
// A line whose feed names journeys, like the Overground (journeyIds).
const journeys: TestLine = { id: 'j', mode: 'overground', patterns: [{ stops: ['P', 'Q', 'R'] }] };

function seg(net: Network, from: string, to: string, l = 'l'): number | undefined {
  return segmentOf(net, net.lineIdx.get(l) ?? -1, st(net, from), st(net, to));
}

describe('locate', () => {
  const net = loadNetwork(makeNetwork([line, journeys]));

  it('places a train on P → N by its time to N', () => {
    const trips = buildTrips([pred(net, 'l', 'C', 60), pred(net, 'l', 'D', 180)], net);
    const { placed } = locate(trips, net, T0, null);
    expect(placed).toHaveLength(1);
    expect(placed[0]).toMatchObject({ seg: seg(net, 'B', 'C'), fraction: 0.5, eta: 60 });
    expect(TEST_RUN_S).toBe(120);
  });

  it('shows a train at its first station only when it leaves soon', () => {
    // Leaves A in 200 − 120 = 80 s (B's ETA less the run time): held at A
    // (fraction 0 of A → B) until it is within the run time of B.
    const soon = buildTrips([pred(net, 'l', 'A', 60), pred(net, 'l', 'B', 200)], net);
    const { placed } = locate(soon, net, T0, null);
    expect(placed[0]).toMatchObject({ seg: seg(net, 'A', 'B'), fraction: 0, eta: -1 });

    const later = buildTrips([pred(net, 'l', 'A', 600), pred(net, 'l', 'B', 720)], net);
    const result = locate(later, net, T0, null);
    expect(result.placed).toHaveLength(0);
    expect(result.pending).toHaveLength(1);
  });

  it('keeps a train that is due at its first station at the platform', () => {
    // A due listing is a train that has arrived, however late it leaves.
    const waiting = buildTrips([pred(net, 'l', 'A', -20), pred(net, 'l', 'B', 600)], net);
    expect(locate(waiting, net, T0, null).placed[0]).toMatchObject({
      seg: seg(net, 'A', 'B'),
      fraction: 0,
      eta: -1,
    });
    const alone = buildTrips([pred(net, 'l', 'A', -20)], net);
    expect(locate(alone, net, T0, null).placed[0]).toMatchObject({
      seg: seg(net, 'A', 'B'),
      fraction: 0,
    });
  });

  it("judges a journey's departure by its next stop, not the origin's placeholder", () => {
    const placeholder = buildTrips([pred(net, 'j', 'P', -50), pred(net, 'j', 'Q', 400)], net);
    expect(locate(placeholder, net, T0, null).pending).toHaveLength(1);
    const alone = buildTrips([pred(net, 'j', 'P', -50)], net);
    expect(locate(alone, net, T0, null).pending).toHaveLength(1);
    const leaving = buildTrips([pred(net, 'j', 'P', -50), pred(net, 'j', 'Q', 60)], net);
    expect(locate(leaving, net, T0, null).placed[0]).toMatchObject({
      seg: seg(net, 'P', 'Q', 'j'),
      fraction: 0.5,
    });
  });

  it('moves a journey on once it has left a station that is still listed', () => {
    const trips = buildTrips([pred(net, 'j', 'Q', -90), pred(net, 'j', 'R', 30)], net);
    expect(locate(trips, net, T0, null).placed[0]).toMatchObject({
      seg: seg(net, 'Q', 'R', 'j'),
      fraction: 0.75,
      eta: 30,
      leaving: true,
    });
  });

  it('leaves out a trip whose next station is too far off for the run to it', () => {
    // 2 × 120 + 120 = 360 s is the most a train on B → C can be from C.
    const near = buildTrips([pred(net, 'l', 'C', 350)], net);
    expect(locate(near, net, T0, null).placed[0]).toMatchObject({
      seg: seg(net, 'B', 'C'),
      eta: -1,
    });
    const far = buildTrips([pred(net, 'l', 'C', 900), pred(net, 'l', 'D', 1020)], net);
    expect(locate(far, net, T0, null).pending).toHaveLength(1);
  });

  it('moves a departing train along its first segment', () => {
    const trips = buildTrips([pred(net, 'l', 'A', -30), pred(net, 'l', 'B', 60)], net);
    expect(locate(trips, net, T0, null).placed[0]).toMatchObject({
      seg: seg(net, 'A', 'B'),
      fraction: 0.5,
      eta: 60,
    });
  });

  it('asks memory per trip', () => {
    const branches = loadNetwork(
      makeNetwork([
        {
          id: 'n',
          patterns: [{ stops: ['C2', 'C1', 'J', 'B'] }, { stops: ['D2', 'D1', 'J', 'B'] }],
        },
      ]),
    );
    const trips = buildTrips(
      [pred(branches, 'n', 'J', 60), pred(branches, 'n', 'B', 180)],
      branches,
    );
    const asked: string[] = [];
    const { placed } = locate(trips, branches, T0, (key) => {
      asked.push(key);
      return { prevN: st(branches, 'D1') };
    });
    expect(asked).toEqual([trips[0]?.key]);
    expect(placed[0]?.seg).toBe(segmentOf(branches, 0, st(branches, 'D1'), st(branches, 'J')));
    expect(placed[0]?.uncertain).toBe(false);
  });
});

describe('locate on a recorded whole-London tick', () => {
  const real = loadNetwork(realNetworkFile());
  const [tick] = ticks(loadFixture('tfl-arrivals/london-all-modes--20261219T1542Z.json.gz'));

  it('places a plausible number of trains per mode, nearly all resolved', () => {
    if (!tick) throw new Error('fixture has no tick');
    const responses = tick.frames.map((f) => ({
      receivedAt: Date.parse(f.receivedAt),
      date: Date.parse(f.date),
      body: f.data,
    }));
    const offset = clockOffset(responses);
    const ps = responses.flatMap((r) => normalise(r.body, offset, tick.t, real, emptyDropped()));
    const trips = buildTrips(ps, real);
    const { placed, pending, unresolved } = locate(trips, real, tick.t, null);
    const count = (mode: string) =>
      placed.filter((p) => real.lines[p.trip.line]?.mode === mode).length;
    // Saturday 15:42: roughly 400-450 tube trains, 40-60 DLR, 60-90 Overground,
    // 40-70 Elizabeth line (no trams: their feed is empty, SPEC §5.6).
    const counts = {
      tube: count('tube'),
      dlr: count('dlr'),
      overground: count('overground'),
      elizabeth: count('elizabeth-line'),
    };
    expect(counts.tube).toBeGreaterThan(380);
    expect(counts.tube).toBeLessThan(470);
    expect(counts.dlr).toBeGreaterThan(30);
    expect(counts.dlr).toBeLessThan(65);
    expect(counts.overground).toBeGreaterThan(50);
    expect(counts.overground).toBeLessThan(110);
    expect(counts.elizabeth).toBeGreaterThan(35);
    expect(counts.elizabeth).toBeLessThan(80);
    expect(unresolved.length).toBeLessThan(trips.length * 0.01);
    expect(pending.length).toBeGreaterThan(0);
    // Every placement is a real segment with a sane fraction.
    for (const p of placed) {
      expect(real.segments[p.seg]).toBeDefined();
      expect(p.fraction).toBeGreaterThanOrEqual(0);
      expect(p.fraction).toBeLessThanOrEqual(1);
    }
    // Junction guesses stay rare.
    expect(placed.filter((p) => p.uncertain).length / placed.length).toBeLessThan(0.15);
  });
});
