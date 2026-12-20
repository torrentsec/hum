// What a run writes: `obs/` holds what the real world would show Hum (with
// noise), `truth/` what it never shows (docs/MODELS.md §5). CSV, one header row,
// times in seconds after local midnight.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COACH_LINES } from './params.ts';
import { Rng } from './rng.ts';
import type { SimNetwork } from './network.ts';
import type { SimResult } from './sim.ts';

/** How the simulated busyness index is formed from station activity (the real definition is unknown, MODELS.md §2.5). */
export type BusynessBasis = 'flow' | 'stock';

export interface ObsOptions {
  seed: number;
  basis: BusynessBasis;
  /** Multiplicative lognormal noise on the busyness index. ❓ */
  busynessSigma: number;
  /** Normal noise on observed train call times, seconds. ❓ */
  trainTimeSigmaS: number;
  /** Chance a coach's 10-point bin is reported one bin off. ❓ */
  coachFlip: number;
  /** Share of journeys written to truth/journeys_sample.csv. */
  journeySample: number;
  /** Activity per station and bin start from a typical run, to report busyness as a ratio. */
  typical?: Map<string, number>;
}

export const DEFAULT_OBS: ObsOptions = {
  seed: 1,
  basis: 'flow',
  busynessSigma: 0.1,
  trainTimeSigmaS: 10,
  coachFlip: 0.1,
  journeySample: 0.01,
};

class Csv {
  private readonly rows: string[];

  constructor(header: string) {
    this.rows = [header];
  }

  add(...cells: (string | number)[]): void {
    this.rows.push(cells.join(','));
  }

  get size(): number {
    return this.rows.length - 1;
  }

  write(path: string): void {
    writeFileSync(path, this.rows.join('\n') + '\n');
  }
}

/** Station activity under a basis, per station and bin (no noise). */
export function activity(r: SimResult, basis: BusynessBasis, s: number, b: number): number {
  const i = s * r.stations.bins + b;
  if (basis === 'stock') return r.stations.occupancy[i] ?? 0;
  return (r.stations.entries[i] ?? 0) + (r.stations.exits[i] ?? 0);
}

/** Read a typical run's truth/stations.csv into activity by `station|bin_start`. */
export function readTypical(dir: string, basis: BusynessBasis): Map<string, number> {
  const text = readFileSync(join(dir, 'truth', 'stations.csv'), 'utf8');
  const out = new Map<string, number>();
  const lines = text.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const c = (lines[i] ?? '').split(',');
    if (c.length < 6) continue;
    const v = basis === 'stock' ? Number(c[5]) : Number(c[2]) + Number(c[3]);
    out.set(`${c[0] ?? ''}|${c[1] ?? ''}`, v);
  }
  return out;
}

export interface Written {
  files: Record<string, number>;
}

export function writeRun(
  dir: string,
  sim: SimNetwork,
  r: SimResult,
  obs: ObsOptions,
  meta: Record<string, unknown>,
): Written {
  mkdirSync(join(dir, 'obs'), { recursive: true });
  mkdirSync(join(dir, 'truth'), { recursive: true });
  const rng = new Rng(obs.seed ^ 0x0b5e);
  const files: Record<string, number> = {};
  const stationId = (s: number): string => sim.net.stations[s]?.id ?? String(s);
  const lineId = (l: number): string => sim.net.lines[l]?.id ?? String(l);
  const coachLines = new Set(
    COACH_LINES.map((id) => sim.net.lines.findIndex((l) => l.id === id)).filter((i) => i >= 0),
  );

  // Truth: every train call.
  const stops = new Csv(
    'train,line,station,k,t,alighted,boarded,left_behind,load,cap,queue_before,queue_after',
  );
  const obsTrains = new Csv('train,line,station,t');
  let maxCoaches = 0;
  for (const l of coachLines) maxCoaches = Math.max(maxCoaches, sim.lineParams[l]?.coaches ?? 0);
  const coach = new Csv(
    ['train', 'station', 't', ...Array.from({ length: maxCoaches }, (_, i) => `c${i + 1}`)].join(
      ',',
    ),
  );
  for (const row of r.stops) {
    const train = r.trains[row.train];
    if (!train) continue;
    const s = train.stations[row.k] ?? -1;
    stops.add(
      train.id,
      lineId(train.line),
      stationId(s),
      row.k,
      row.t,
      row.alighted,
      row.boarded,
      row.leftBehind,
      row.load,
      train.cap,
      row.queueBefore,
      row.queueAfter,
    );
    obsTrains.add(
      train.id,
      lineId(train.line),
      stationId(s),
      Math.round(row.t + obs.trainTimeSigmaS * rng.normal()),
    );
    if (coachLines.has(train.line) && row.k < train.stations.length - 1) {
      coach.add(
        train.id,
        stationId(s),
        row.t,
        ...coachBins(row.load, train.cap, train.coaches, obs, rng),
      );
    }
  }
  stops.write(join(dir, 'truth', 'stops.csv'));
  obsTrains.write(join(dir, 'obs', 'trains.csv'));
  coach.write(join(dir, 'obs', 'coach.csv'));
  files['truth/stops.csv'] = stops.size;
  files['obs/trains.csv'] = obsTrains.size;
  files['obs/coach.csv'] = coach.size;

  // Truth: station activity per bin; obs: the busyness index.
  const st = r.stations;
  const truth = new Csv('station,bin_start,entries,exits,interchanges,occupancy');
  const busy = new Csv(obs.typical ? 'station,bin_start,index,ratio' : 'station,bin_start,index');
  for (let s = 0; s < sim.stationCount; s++) {
    for (let b = 0; b < st.bins; b++) {
      const i = s * st.bins + b;
      const e = st.entries[i] ?? 0;
      const x = st.exits[i] ?? 0;
      const ic = st.interchanges[i] ?? 0;
      const occ = st.occupancy[i] ?? 0;
      if (e + x + ic + occ === 0) continue;
      const start = st.fromS + b * st.binS;
      truth.add(stationId(s), start, e, x, ic, occ.toFixed(1));
      const index = activity(r, obs.basis, s, b) * rng.lognormal(obs.busynessSigma);
      if (obs.typical) {
        const typ = obs.typical.get(`${stationId(s)}|${start}`) ?? 0;
        busy.add(stationId(s), start, index.toFixed(1), typ > 0 ? (index / typ).toFixed(3) : '');
      } else {
        busy.add(stationId(s), start, index.toFixed(1));
      }
    }
  }
  truth.write(join(dir, 'truth', 'stations.csv'));
  busy.write(join(dir, 'obs', 'busyness.csv'));
  files['truth/stations.csv'] = truth.size;
  files['obs/busyness.csv'] = busy.size;

  // Truth: a sample of whole journeys.
  const j = r.journeys;
  const sample = new Csv('origin,destination,enter,exit,legs,left_behind,wait');
  const every = Math.max(1, Math.round(1 / obs.journeySample));
  for (let a = 0; a < j.exit.length; a += every) {
    sample.add(
      stationId(j.origin[a] ?? 0),
      stationId(j.dest[a] ?? 0),
      j.enter[a] ?? 0,
      j.exit[a] ?? -1,
      j.legs[a] ?? 0,
      j.denied[a] ?? 0,
      j.wait[a] ?? 0,
    );
  }
  sample.write(join(dir, 'truth', 'journeys_sample.csv'));
  files['truth/journeys_sample.csv'] = sample.size;

  writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...meta, files }, null, 2) + '\n');
  return { files };
}

/** Coach loading in 10-point bins, capped at 100 like a published percentage. */
function coachBins(
  load: number,
  cap: number,
  coaches: number,
  obs: ObsOptions,
  rng: Rng,
): number[] {
  const w: number[] = [];
  for (let c = 0; c < coaches; c++) {
    const x = coaches > 1 ? (2 * c) / (coaches - 1) - 1 : 0;
    w.push((0.85 + 0.3 * (1 - Math.abs(x))) * rng.lognormal(0.15));
  }
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((wc) => {
    const pct = ((load / Math.max(1, cap)) * 100 * wc * coaches) / sum;
    let bin = Math.round(pct / 10) * 10;
    if (rng.next() < obs.coachFlip) bin += rng.next() < 0.5 ? -10 : 10;
    return Math.min(100, Math.max(0, bin));
  });
}

/** Summary statistics for run.json and the CLI. */
export function summary(r: SimResult): Record<string, number> {
  const j = r.journeys;
  let done = 0;
  let time = 0;
  let wait = 0;
  let denied1 = 0;
  let denied3 = 0;
  for (let a = 0; a < j.exit.length; a++) {
    const x = j.exit[a] ?? -1;
    if (x < 0) continue;
    done++;
    time += x - (j.enter[a] ?? x);
    wait += j.wait[a] ?? 0;
    const d = j.denied[a] ?? 0;
    if (d >= 1) denied1++;
    if (d >= 3) denied3++;
  }
  let calls = 0;
  let full = 0;
  for (const s of r.stops) {
    const t = r.trains[s.train];
    if (!t) continue;
    calls++;
    if (s.load >= t.cap) full++;
  }
  return {
    ...r.counts,
    meanJourneyMin: done > 0 ? time / done / 60 : 0,
    meanWaitMin: done > 0 ? wait / done / 60 : 0,
    shareLeftBehindOnce: done > 0 ? denied1 / done : 0,
    shareLeftBehind3: done > 0 ? denied3 / done : 0,
    calls,
    shareCallsFull: calls > 0 ? full / calls : 0,
  };
}
