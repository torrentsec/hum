// Train services. `ScheduledTrains` is the stand-in (every day pattern at an
// even share of its line's peak frequency). `readVisits` loads trains from a
// logged real day as station visits, the format a log replay will write
// (docs/MODELS.md §5). Disruptions remove trains from a line for a time window.

import { Rng } from './rng.ts';
import type { SimNetwork } from './network.ts';
import type { Headways } from './router.ts';

export interface TrainRun {
  id: string;
  line: number;
  dir: number;
  /** Station indexes in calling order. */
  stations: number[];
  /** Arrival time at each stop, seconds after midnight. */
  times: number[];
  cap: number;
  coaches: number;
}

/**
 * Every day pattern of a line and direction runs at the same frequency, scaled
 * so that the line's busiest section (the one most patterns share) gets the
 * line's peak trains per hour.
 */
export function patternTph(sim: SimNetwork, tphScale = 1): Float64Array {
  const out = new Float64Array(sim.patterns.length);
  const groups = new Map<string, number[]>();
  sim.patterns.forEach((p, i) => {
    const key = `${p.line}:${p.dir}`;
    const list = groups.get(key) ?? [];
    list.push(i);
    groups.set(key, list);
  });
  for (const list of groups.values()) {
    const share = new Map<string, number>();
    let most = 1;
    for (const pi of list) {
      const st = sim.patterns[pi]?.stations ?? [];
      for (let k = 0; k + 1 < st.length; k++) {
        const key = `${st[k] ?? -1}>${st[k + 1] ?? -1}`;
        const n = (share.get(key) ?? 0) + 1;
        share.set(key, n);
        most = Math.max(most, n);
      }
    }
    for (const pi of list) {
      const line = sim.patterns[pi]?.line ?? -1;
      out[pi] = ((sim.lineParams[line]?.tph ?? 0) * tphScale) / most;
    }
  }
  return out;
}

export function scheduledTrains(
  sim: SimNetwork,
  fromS: number,
  toS: number,
  tphScale = 1,
): TrainRun[] {
  const out: TrainRun[] = [];
  const perPattern = patternTph(sim, tphScale);
  const groups = new Map<string, number[]>();
  sim.patterns.forEach((p, i) => {
    const key = `${p.line}:${p.dir}`;
    const list = groups.get(key) ?? [];
    list.push(i);
    groups.set(key, list);
  });
  for (const list of groups.values()) {
    list.forEach((pi, j) => {
      const p = sim.patterns[pi];
      if (!p) return;
      const params = sim.lineParams[p.line];
      if (!params) return;
      const tph = perPattern[pi] ?? 0;
      if (!(tph > 0)) return;
      const headway = 3600 / tph;
      const lineHeadway = headway / list.length;
      const runTime = p.offsets[p.offsets.length - 1] ?? 0;
      // Start early enough that trains are mid-route when the window opens.
      const first = fromS - runTime;
      const phase = j * lineHeadway + (p.line % 7) * 11;
      const n0 = Math.ceil((first - phase) / headway);
      for (let n = n0; phase + n * headway <= toS; n++) {
        const t0 = Math.round(phase + n * headway);
        out.push({
          id: `${sim.net.lines[p.line]?.id ?? p.line}.${p.id}.${n}`,
          line: p.line,
          dir: p.dir,
          stations: p.stations,
          times: p.offsets.map((o) => t0 + o),
          cap: params.cap,
          coaches: params.coaches,
        });
      }
    });
  }
  return out;
}

/**
 * Trains from a logged day, one JSON object per line:
 * `{"train":"…","line":"victoria","stops":[{"station":"940GZZLUBXN","t":25290},…]}`
 * with `t` in seconds after local midnight. The direction comes from the day
 * pattern that covers most of the stops.
 */
export function readVisits(sim: SimNetwork, jsonl: string): TrainRun[] {
  const lineIdx = new Map(sim.net.lines.map((l, i) => [l.id, i]));
  const stationIdx = new Map(sim.net.stations.map((s, i) => [s.id, i]));
  const out: TrainRun[] = [];
  jsonl.split('\n').forEach((text, n) => {
    if (text.trim() === '') return;
    const v = JSON.parse(text) as {
      train?: unknown;
      line?: unknown;
      stops?: { station?: unknown; t?: unknown }[];
    };
    const line = typeof v.line === 'string' ? lineIdx.get(v.line) : undefined;
    if (line === undefined || !Array.isArray(v.stops)) {
      throw new Error(`visits line ${n + 1}: unknown line or no stops`);
    }
    const stations: number[] = [];
    const times: number[] = [];
    for (const s of v.stops) {
      const i = typeof s.station === 'string' ? stationIdx.get(s.station) : undefined;
      if (i === undefined || typeof s.t !== 'number') continue;
      stations.push(i);
      times.push(s.t);
    }
    if (stations.length < 2) return;
    let dir = 0;
    let best = -1;
    for (const p of sim.patterns) {
      if (p.line !== line) continue;
      let hits = 0;
      for (let k = 0; k + 1 < stations.length; k++) {
        const a = p.stations.indexOf(stations[k] ?? -1);
        if (a >= 0 && p.stations[a + 1] === stations[k + 1]) hits++;
      }
      if (hits > best) {
        best = hits;
        dir = p.dir;
      }
    }
    const params = sim.lineParams[line];
    out.push({
      id: typeof v.train === 'string' ? v.train : `visit.${n}`,
      line,
      dir,
      stations,
      times,
      cap: params?.cap ?? 700,
      coaches: params?.coaches ?? 5,
    });
  });
  return out;
}

export interface Disruption {
  line: number;
  fromS: number;
  toS: number;
  /** Share of the line's trains that call in the window and are removed: 1 = suspended. */
  share: number;
}

/**
 * Parse `victoria@08:00-08:30` (suspended) or `central@07:45-09:00:0.5`
 * (half the trains removed).
 */
export function parseDisruption(sim: SimNetwork, spec: string): Disruption {
  const m = /^([a-z-]+)@(\d{1,2}:\d{2})-(\d{1,2}:\d{2})(?::([0-9.]+))?$/.exec(spec);
  const line = m?.[1] === undefined ? -1 : sim.net.lines.findIndex((l) => l.id === m[1]);
  if (!m || line < 0) throw new Error(`bad disruption "${spec}": use line@HH:MM-HH:MM[:share]`);
  const share = m[4] === undefined ? 1 : Number(m[4]);
  if (!(share >= 0 && share <= 1)) throw new Error(`bad disruption share in "${spec}"`);
  return { line, fromS: clock(m[2] ?? ''), toS: clock(m[3] ?? ''), share };
}

/** Remove disrupted trains. Use on scheduled trains only: logged days already contain their disruptions. */
export function applyDisruptions(
  trains: TrainRun[],
  disruptions: Disruption[],
  rng: Rng,
): TrainRun[] {
  if (disruptions.length === 0) return trains;
  return trains.filter((t) => {
    for (const d of disruptions) {
      if (d.line !== t.line) continue;
      const hit = t.times.some((x) => x >= d.fromS && x < d.toS);
      if (hit && rng.next() < d.share) return false;
    }
    return true;
  });
}

/** Mean seconds between calls at each platform over the window; Infinity where nothing calls. */
export function headways(
  sim: SimNetwork,
  trains: TrainRun[],
  fromS: number,
  toS: number,
): Headways {
  const calls = new Float64Array(sim.platforms.length);
  for (const t of trains) {
    t.stations.forEach((s, k) => {
      const x = t.times[k] ?? -1;
      if (x < fromS || x >= toS || k === t.stations.length - 1) return;
      const p = sim.platform(s, t.line, t.dir);
      calls[p] = (calls[p] ?? 0) + 1;
    });
  }
  const span = toS - fromS;
  return Float64Array.from({ length: sim.platforms.length }, (_, p) => {
    const n = calls[p] ?? 0;
    return n > 0 ? span / n : Infinity;
  });
}

/** "07:30" → seconds after midnight. */
export function clock(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) throw new Error(`bad time "${hhmm}": use HH:MM`);
  return Number(m[1]) * 3600 + Number(m[2]) * 60;
}

/** Seconds after midnight → "07:30:00". */
export function hms(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = Math.floor(s % 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}`;
}
