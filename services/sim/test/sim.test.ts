import { describe, expect, it } from 'vitest';
import { OdCsvDemand, sampleTrips, type Trips } from '../src/demand.ts';
import { SimNetwork } from '../src/network.ts';
import { WALK } from '../src/params.ts';
import { Alias, Rng } from '../src/rng.ts';
import { LeastTimeRouter } from '../src/router.ts';
import { simulate, type SimOptions } from '../src/sim.ts';
import { headways, readVisits, scheduledTrains, type TrainRun } from '../src/trains.ts';
import { toyNetwork, toyTrains } from './toy.ts';

const H8 = 8 * 3600;

function trips(list: [number, number, number][]): Trips {
  return {
    origin: Int32Array.from(list, (x) => x[0]),
    dest: Int32Array.from(list, (x) => x[1]),
    enter: Int32Array.from(list, (x) => x[2]),
    length: list.length,
  };
}

function setup(trains: TrainRun[]): { sim: SimNetwork; router: LeastTimeRouter } {
  const sim = new SimNetwork(toyNetwork());
  const all = [...trains, ...scheduledTrains(sim, H8 - 3600, H8 + 7200)];
  return { sim, router: new LeastTimeRouter(sim, headways(sim, all, H8 - 3600, H8 + 7200)) };
}

const opts = (o: Partial<SimOptions> = {}): SimOptions => ({
  fromS: H8,
  endS: H8 + 3 * 3600,
  boarding: 'random',
  binS: 300,
  seed: 7,
  ...o,
});

describe('rng', () => {
  it('is reproducible from its seed', () => {
    const a = new Rng(42);
    const b = new Rng(42);
    for (let i = 0; i < 100; i++) expect(a.next()).toBe(b.next());
  });

  it.each([3, 40, 400])('draws Poisson(%d) with the right mean and variance', (lambda) => {
    const rng = new Rng(1);
    const n = 20000;
    let s = 0;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const k = rng.poisson(lambda);
      s += k;
      s2 += k * k;
    }
    const mean = s / n;
    const variance = s2 / n - mean * mean;
    expect(mean / lambda).toBeCloseTo(1, 1);
    expect(Math.abs(mean - lambda)).toBeLessThan(4 * Math.sqrt(lambda / n));
    expect(variance / lambda).toBeGreaterThan(0.93);
    expect(variance / lambda).toBeLessThan(1.07);
  });

  it('draws from an alias table in proportion to the weights', () => {
    const rng = new Rng(3);
    const alias = new Alias([1, 0, 3, 6]);
    const counts = [0, 0, 0, 0];
    for (let i = 0; i < 50000; i++) {
      const k = alias.draw(rng);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    expect(counts[1]).toBe(0);
    expect((counts[0] ?? 0) / 50000).toBeCloseTo(0.1, 2);
    expect((counts[3] ?? 0) / 50000).toBeCloseTo(0.6, 2);
  });
});

describe('toy routes', () => {
  const { router } = setup([]);

  it('rides one line without a change', () => {
    const r = router.route(0, 3);
    expect(r?.legs.map((l) => [l.line, l.from, l.to])).toEqual([[0, 0, 3]]);
  });

  it('changes between stops of one interchange complex', () => {
    const r = router.route(0, 5);
    expect(r?.legs.map((l) => [l.line, l.from, l.to])).toEqual([
      [0, 0, 2],
      [1, 4, 5],
    ]);
  });

  it('has no route inside one complex', () => {
    expect(router.route(2, 4)).toBeNull();
    expect(router.cost(2, 4)).toBe(Infinity);
  });
});

describe('toy simulation', () => {
  it('carries everyone when trains have room, and never overfills', () => {
    const trains = toyTrains(H8 - 600, H8 + 7200, 120, 1000);
    const { sim, router } = setup(trains);
    const t = trips(
      Array.from({ length: 100 }, (_, i) => [0, 3, H8 + i * 12] as [number, number, number]),
    );
    const r = simulate(sim, router, trains, t, opts());
    expect(r.counts.completed).toBe(100);
    expect(r.counts.leftBehind).toBe(0);
    for (const s of r.stops) expect(s.load).toBeLessThanOrEqual(1000);
    // Conservation along each train: load = boarded − alighted, summed over calls.
    const byTrain = new Map<number, number>();
    for (const s of r.stops) {
      const load = (byTrain.get(s.train) ?? 0) + s.boarded - s.alighted;
      expect(load).toBe(s.load);
      byTrain.set(s.train, load);
    }
  });

  it('leaves passengers behind when capacity binds', () => {
    // 300 reach A's platform at 08:02; trains of 100 call every 5 min from 08:00.
    const trains = toyTrains(H8, H8 + 3600, 300, 100);
    const { sim, router } = setup(trains);
    const t = trips(Array.from({ length: 300 }, () => [0, 3, H8] as [number, number, number]));
    const r = simulate(sim, router, trains, t, opts());
    expect(r.counts.completed).toBe(300);
    expect(r.counts.leftBehind).toBe(200 + 100);
    const denied = [0, 0, 0];
    for (const d of r.journeys.denied) denied[d] = (denied[d] ?? 0) + 1;
    expect(denied).toEqual([100, 100, 100]);
    for (const s of r.stops) expect(s.load).toBeLessThanOrEqual(100);
  });

  it('boards first come, first served under FIFO', () => {
    const trains = toyTrains(H8, H8 + 3600, 300, 1);
    const { sim, router } = setup(trains);
    const t = trips([
      [0, 3, H8],
      [0, 3, H8 + 10],
      [0, 3, H8 + 20],
    ]);
    const r = simulate(sim, router, trains, t, opts({ boarding: 'fifo' }));
    expect(Array.from(r.journeys.exit)).toEqual([H8 + 300 + 360, H8 + 600 + 360, H8 + 900 + 360]);
  });

  it('waits half a headway on average when arrivals are uniform (Little’s law check)', () => {
    const headway = 240;
    const trains = toyTrains(H8 - 600, H8 + 3 * 3600, headway, 10000);
    const { sim, router } = setup(trains);
    const rng = new Rng(11);
    const t = trips(
      Array.from(
        { length: 4000 },
        () => [0, 3, H8 + Math.floor(rng.next() * 3600)] as [number, number, number],
      ).sort((a, b) => a[2] - b[2]),
    );
    const r = simulate(sim, router, trains, t, opts());
    const meanWait = r.journeys.wait.reduce((a, b) => a + b, 0) / t.length;
    expect(meanWait / (headway / 2)).toBeGreaterThan(0.93);
    expect(meanWait / (headway / 2)).toBeLessThan(1.07);
    // Little: mean queue = arrival rate × mean wait, from the queues seen at each call.
    const calls = r.stops.filter((s) => s.k === 0 && s.t >= H8 + 600 && s.t < H8 + 3000);
    const meanQueueAtCall = calls.reduce((a, s) => a + s.queueBefore, 0) / calls.length;
    expect(meanQueueAtCall / ((4000 / 3600) * headway)).toBeCloseTo(1, 0);
  });

  it('changes lines with a walk and finishes the second leg', () => {
    const trains = toyTrains(H8 - 600, H8 + 3600, 120, 1000);
    const { sim, router } = setup(trains);
    const second = scheduledTrains(sim, H8 - 3600, H8 + 7200).filter((x) => x.line === 1);
    const all = [...trains, ...second];
    const r = simulate(sim, router, all, trips([[0, 5, H8]]), opts());
    expect(r.counts.completed).toBe(1);
    expect(r.journeys.legs[0]).toBe(2);
    // The A→C ride is 240 s; a sameHub walk follows before the second wait.
    expect((r.journeys.exit[0] ?? 0) - H8).toBeGreaterThan(WALK.access + 240 + WALK.sameHub + 120);
  });

  it('counts passengers past the hard stop as stranded', () => {
    const trains = toyTrains(H8, H8 + 600, 300, 10);
    const { sim, router } = setup(trains);
    const t = trips(Array.from({ length: 100 }, () => [0, 3, H8] as [number, number, number]));
    const r = simulate(sim, router, trains, t, opts({ endS: H8 + 1800 }));
    expect(r.counts.completed + r.counts.stranded + r.counts.unrouted).toBe(100);
    expect(r.counts.stranded).toBeGreaterThan(0);
  });
});

describe('inputs', () => {
  it('samples an OD file in proportion to its trips', () => {
    const sim = new SimNetwork(toyNetwork());
    const csv = 'origin,destination,slot,trips\nA,D,08:00,40\nB,D,08:00,20\nA,F,08:15,10\n';
    const model = new OdCsvDemand(sim, csv);
    const t = sampleTrips(model, H8, H8 + 1800, new Rng(5), 100);
    let fromA = 0;
    let late = 0;
    for (let i = 0; i < t.length; i++) {
      if (t.origin[i] === 0) fromA++;
      if ((t.enter[i] ?? 0) >= H8 + 900) late++;
      if (i > 0) expect(t.enter[i]).toBeGreaterThanOrEqual(t.enter[i - 1] ?? 0);
    }
    expect(t.length / 7000).toBeCloseTo(1, 1);
    expect(late / 1000).toBeCloseTo(1, 1);
    expect(fromA / 5000).toBeCloseTo(1, 1);
  });

  it('rejects an OD file with the wrong header', () => {
    const sim = new SimNetwork(toyNetwork());
    expect(() => new OdCsvDemand(sim, 'o,d,slot,n\n')).toThrow(/header/);
  });

  it('reads logged train visits and infers their direction', () => {
    const sim = new SimNetwork(toyNetwork());
    const jsonl =
      '{"train":"x1","line":"toy","stops":[{"station":"D","t":100},{"station":"C","t":220},{"station":"ZZ","t":300},{"station":"B","t":340}]}\n';
    const [t] = readVisits(sim, jsonl);
    expect(t?.stations).toEqual([3, 2, 1]);
    expect(t?.times).toEqual([100, 220, 340]);
    expect(t?.dir).toBe(0);
  });
});
