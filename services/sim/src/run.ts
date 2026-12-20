// One simulator run from options: the pipeline the CLI and the tests share.

import { readFileSync } from 'node:fs';
import type { NetworkFile } from '@hum/geo';
import { GravityDemand, OdCsvDemand, sampleTrips, type DemandModel } from './demand.ts';
import { SimNetwork } from './network.ts';
import { Rng } from './rng.ts';
import { LeastTimeRouter } from './router.ts';
import { simulate, type Boarding, type SimResult } from './sim.ts';
import {
  applyDisruptions,
  headways,
  parseDisruption,
  readVisits,
  scheduledTrains,
  type TrainRun,
} from './trains.ts';

export const DEFAULT_NETWORK = new URL(
  '../../../apps/web/public/geo/network.v1.json',
  import.meta.url,
);

export interface RunOptions {
  net: NetworkFile;
  fromS: number;
  toS: number;
  endS: number;
  seed: number;
  boarding: Boarding;
  /** Trips in 07:00–10:00 for the gravity stand-in. */
  amTrips?: number;
  /** Multiplies demand (any model). */
  scale?: number;
  od?: string;
  visits?: string;
  disrupt?: string[];
  tphScale?: number;
  binS?: number;
}

export interface RunOutput {
  sim: SimNetwork;
  result: SimResult;
  demand: string;
  trainsFrom: string;
  timings: Record<string, number>;
}

export function loadNetwork(path: string | URL = DEFAULT_NETWORK): NetworkFile {
  return JSON.parse(readFileSync(path, 'utf8')) as NetworkFile;
}

export function run(o: RunOptions): RunOutput {
  const timings: Record<string, number> = {};
  let mark = performance.now();
  const lap = (name: string): void => {
    const now = performance.now();
    timings[name] = Math.round(now - mark);
    mark = now;
  };

  const sim = new SimNetwork(o.net);
  const rng = new Rng(o.seed);
  let trains: TrainRun[];
  if (o.visits !== undefined) {
    // A logged day already carries its own disruptions: do not thin it again.
    if ((o.disrupt ?? []).length > 0) throw new Error('--disrupt applies to scheduled trains only');
    trains = readVisits(sim, readFileSync(o.visits, 'utf8'));
  } else {
    const all = scheduledTrains(sim, o.fromS, o.endS, o.tphScale ?? 1);
    trains = applyDisruptions(
      all,
      (o.disrupt ?? []).map((d) => parseDisruption(sim, d)),
      rng,
    );
  }
  lap('trains');

  // Routes see the undisrupted service: passengers do not know about a disruption in advance.
  const typicalTrains =
    o.visits !== undefined ? trains : scheduledTrains(sim, o.fromS, o.endS, o.tphScale ?? 1);
  const router = new LeastTimeRouter(sim, headways(sim, typicalTrains, o.fromS, o.toS));
  lap('router');

  const model: DemandModel =
    o.od !== undefined
      ? new OdCsvDemand(sim, readFileSync(o.od, 'utf8'), `od-csv:${o.od}`)
      : new GravityDemand(sim, router, o.amTrips === undefined ? {} : { totalAm: o.amTrips });
  lap('demand');

  const trips = sampleTrips(model, o.fromS, o.toS, rng, o.scale ?? 1);
  lap('sample');

  const result = simulate(sim, router, trains, trips, {
    fromS: o.fromS,
    endS: o.endS,
    boarding: o.boarding,
    binS: o.binS ?? 300,
    seed: o.seed,
  });
  lap('simulate');

  return {
    sim,
    result,
    demand: model.name,
    trainsFrom: o.visits ?? 'scheduled-stand-in',
    timings,
  };
}
