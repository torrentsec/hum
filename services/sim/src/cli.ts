// Command line: `pnpm --filter @hum/sim sim -- --from 06:30 --to 10:00 --out runs/base`.
// See services/sim/README.md for every option.

import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_OBS, readTypical, summary, writeRun, type BusynessBasis } from './output.ts';
import { DEFAULT_NETWORK, loadNetwork, run } from './run.ts';
import { clock } from './trains.ts';

const { values } = parseArgs({
  options: {
    from: { type: 'string', default: '06:30' },
    to: { type: 'string', default: '10:00' },
    end: { type: 'string' },
    seed: { type: 'string', default: '1' },
    out: { type: 'string', default: 'runs/latest' },
    trips: { type: 'string' },
    scale: { type: 'string' },
    boarding: { type: 'string', default: 'random' },
    disrupt: { type: 'string', multiple: true },
    od: { type: 'string' },
    visits: { type: 'string' },
    typical: { type: 'string' },
    basis: { type: 'string', default: 'flow' },
    network: { type: 'string' },
    'tph-scale': { type: 'string' },
  },
});

const num = (v: string | undefined, name: string): number | undefined => {
  if (v === undefined) return undefined;
  const x = Number(v);
  if (!Number.isFinite(x)) throw new Error(`--${name} must be a number`);
  return x;
};

const boarding = values.boarding;
if (boarding !== 'random' && boarding !== 'fifo') throw new Error('--boarding is random or fifo');
const basisArg = values.basis;
if (basisArg !== 'flow' && basisArg !== 'stock') throw new Error('--basis is flow or stock');
const basis: BusynessBasis = basisArg;

const fromS = clock(values.from);
const toS = clock(values.to);
const endS = values.end === undefined ? toS + 90 * 60 : clock(values.end);
const seed = num(values.seed, 'seed') ?? 1;
const t0 = performance.now();
const net = loadNetwork(values.network ?? DEFAULT_NETWORK);
const amTrips = num(values.trips, 'trips');
const scale = num(values.scale, 'scale');
const tphScale = num(values['tph-scale'], 'tph-scale');

const out = run({
  net,
  fromS,
  toS,
  endS,
  seed,
  boarding,
  ...(amTrips === undefined ? {} : { amTrips }),
  ...(scale === undefined ? {} : { scale }),
  ...(tphScale === undefined ? {} : { tphScale }),
  ...(values.od === undefined ? {} : { od: values.od }),
  ...(values.visits === undefined ? {} : { visits: values.visits }),
  ...(values.disrupt === undefined ? {} : { disrupt: values.disrupt }),
});

const dir = resolve(values.out);
const stats = summary(out.result);
const w0 = performance.now();
writeRun(
  dir,
  out.sim,
  out.result,
  {
    ...DEFAULT_OBS,
    seed,
    basis,
    ...(values.typical === undefined ? {} : { typical: readTypical(values.typical, basis) }),
  },
  {
    v: 1,
    network: net.hash,
    seed,
    from: values.from,
    to: values.to,
    endS,
    boarding,
    basis,
    demand: out.demand,
    trains: out.trainsFrom,
    disrupt: values.disrupt ?? [],
    stats,
    timingsMs: out.timings,
    totalMs: Math.round(performance.now() - t0),
    peakRssMb: Math.round(process.memoryUsage().rss / 1e6),
  },
);

const ms = out.timings;
console.info(
  `sim: ${stats.trips} trips, ${stats.completed} done, ${stats.stranded} stranded, ${stats.unrouted} unrouted; ` +
    `${out.result.trains.length} trains, ${stats.calls} calls`,
);
console.info(
  `     mean journey ${(stats.meanJourneyMin ?? 0).toFixed(1)} min, wait ${(stats.meanWaitMin ?? 0).toFixed(1)} min, ` +
    `left behind ≥1: ${((stats.shareLeftBehindOnce ?? 0) * 100).toFixed(1)} %, full calls ${((stats.shareCallsFull ?? 0) * 100).toFixed(1)} %`,
);
console.info(
  `     time: ${Object.entries(ms)
    .map(([k, v]) => `${k} ${v} ms`)
    .join(
      ', ',
    )}, write ${Math.round(performance.now() - w0)} ms; total ${((performance.now() - t0) / 1000).toFixed(1)} s → ${dir}`,
);
