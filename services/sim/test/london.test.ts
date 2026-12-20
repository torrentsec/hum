// The real network file: routes on known journeys, the scheduled stand-in, and
// a small whole-London run (conservation, capacity, determinism, outputs).

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SimNetwork } from '../src/network.ts';
import { DEFAULT_OBS, summary, writeRun } from '../src/output.ts';
import { LeastTimeRouter } from '../src/router.ts';
import { loadNetwork, run } from '../src/run.ts';
import { clock, headways, patternTph, scheduledTrains } from '../src/trains.ts';

const net = loadNetwork();
const sim = new SimNetwork(net);
const idx = (id: string): number => net.stations.findIndex((s) => s.id === id);
const lineOf = (i: number): string => net.lines[i]?.id ?? '?';
const from = clock('06:30');
const to = clock('10:00');
const trains = scheduledTrains(sim, from, to + 5400);
const router = new LeastTimeRouter(sim, headways(sim, trains, from, to));

describe('network', () => {
  it('gives every day pattern a direction', () => {
    for (const p of sim.patterns) expect(p.dir === 0 || p.dir === 1).toBe(true);
  });

  it('runs each line at its peak frequency on its busiest section', () => {
    const tph = patternTph(sim);
    const victoria = sim.patterns.findIndex((p) => lineOf(p.line) === 'victoria');
    expect(tph[victoria]).toBe(36);
    expect(new Set(trains.map((t) => t.line)).size).toBe(net.lines.length);
  });
});

describe('routes', () => {
  it('rides Brixton to Walthamstow Central on the Victoria line alone', () => {
    const r = router.route(idx('940GZZLUBXN'), idx('940GZZLUWWL'));
    expect(r?.legs.map((l) => lineOf(l.line))).toEqual(['victoria']);
  });

  it('changes at Camden Town between Northern line branches', () => {
    const r = router.route(idx('940GZZLUEGW'), idx('940GZZLUHBT'));
    expect(r?.legs.map((l) => lineOf(l.line))).toEqual(['northern', 'northern']);
    expect(r?.legs[0]?.to).toBe(idx('940GZZLUCTN'));
  });

  it('reaches every station outside the origin complex', () => {
    const o = idx('940GZZLUOXC');
    let unreachable = 0;
    for (let d = 0; d < sim.stationCount; d++) {
      if (!sim.sameGroup(o, d) && !Number.isFinite(router.cost(o, d))) unreachable++;
    }
    expect(unreachable).toBe(0);
  });
});

describe('a small whole-London run', () => {
  const base = { net, fromS: from, toS: to, endS: to + 5400, boarding: 'random' as const };
  const a = run({ ...base, seed: 3, amTrips: 30000 });
  const dir = mkdtempSync(join(tmpdir(), 'hum-sim-'));
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('accounts for every trip and never overfills a train', () => {
    const c = a.result.counts;
    expect(c.trips).toBeGreaterThan(25000);
    expect(c.completed + c.stranded + c.unrouted).toBe(c.trips);
    expect(c.unrouted).toBe(0);
    for (const s of a.result.stops) {
      expect(s.load).toBeLessThanOrEqual(a.result.trains[s.train]?.cap ?? 0);
    }
  });

  it('is reproducible from its seed', () => {
    const b = run({ ...base, seed: 3, amTrips: 30000 });
    expect(summary(b.result)).toEqual(summary(a.result));
  });

  it('removes trains on a suspended line', () => {
    const d = run({ ...base, seed: 3, amTrips: 30000, disrupt: ['victoria@08:00-08:30'] });
    const v = net.lines.findIndex((l) => l.id === 'victoria');
    const inWindow = d.result.stops.filter((s) => {
      const t = d.result.trains[s.train];
      return t?.line === v && s.t >= clock('08:00') && s.t < clock('08:30');
    });
    expect(inWindow).toHaveLength(0);
    expect(d.result.counts.leftBehind + d.result.counts.stranded).toBeGreaterThanOrEqual(
      a.result.counts.leftBehind + a.result.counts.stranded,
    );
  });

  it('writes observations and truth', () => {
    const w = writeRun(dir, a.sim, a.result, DEFAULT_OBS, { v: 1 });
    expect(w.files['truth/stops.csv']).toBe(a.result.stops.length);
    const coach = readFileSync(join(dir, 'obs', 'coach.csv'), 'utf8')
      .trim()
      .split('\n');
    expect(coach[0]).toBe('train,station,t,c1,c2,c3,c4,c5,c6,c7,c8,c9');
    for (const row of coach.slice(1)) {
      for (const v of row.split(',').slice(3).map(Number)) {
        expect(v % 10).toBe(0);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(100);
      }
    }
    const busy = readFileSync(join(dir, 'obs', 'busyness.csv'), 'utf8').split('\n')[0];
    expect(busy).toBe('station,bin_start,index');
    const run1 = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as { files: object };
    expect(Object.keys(run1.files)).toContain('truth/journeys_sample.csv');
  });
});
