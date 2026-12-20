// Passenger demand by 15-min slot. `DemandModel` is the seam for the prior OD
// (docs/MODELS.md §2.3); `GravityDemand` is the clearly labelled stand-in until
// it exists, and `OdCsvDemand` reads the prior's output format.

import { AM_SLOTS, DEFAULT_AM_TRIPS, PROFILE, PROFILE_START_S, WALK } from './params.ts';
import { Alias, type Rng } from './rng.ts';
import type { SimNetwork } from './network.ts';
import type { Router } from './router.ts';
import { patternTph } from './trains.ts';

export const SLOT_S = 900;

export interface DemandSlot {
  /** Expected trips entering at each station in the slot. */
  perOrigin: Float64Array;
  /** A destination for one trip from `o`, or −1. */
  dest(o: number, rng: Rng): number;
}

export interface DemandModel {
  readonly name: string;
  slot(startS: number): DemandSlot;
}

const AM_SUM = PROFILE.slice(AM_SLOTS[0], AM_SLOTS[1]).reduce((a, b) => a + b, 0);

/** The slot's demand as a share of the 07:00–10:00 total (ends extend flat). */
export function profileShare(startS: number): number {
  const i = Math.floor((startS - PROFILE_START_S) / SLOT_S);
  const v = PROFILE[Math.min(PROFILE.length - 1, Math.max(0, i))] ?? 0;
  return v / AM_SUM;
}

/** Bank, as the centre for the gravity stand-in. */
const CENTRE = { lon: -0.0886, lat: 51.5133 };

function kmFromCentre(lon: number, lat: number): number {
  const kx = 111.32 * Math.cos((CENTRE.lat * Math.PI) / 180);
  return Math.hypot((lon - CENTRE.lon) * kx, (lat - CENTRE.lat) * 110.57);
}

/**
 * Production-constrained gravity model, a stand-in with made-up structure:
 * station weight in proportion to the capacity calling there; AM trips start
 * more from outer stations and end more in central ones, with
 * exp(−β·cost) deterrence on the router's generalised cost. Not London's
 * demand: only a plausible shape to exercise the code (MODELS.md §5).
 */
export class GravityDemand implements DemandModel {
  readonly name = 'gravity-stand-in';
  private readonly production: Float64Array;
  private readonly dests: (Alias | null)[] = [];
  private readonly destIds: Int32Array[] = [];
  private readonly totalAm: number;

  constructor(
    sim: SimNetwork,
    router: Router,
    opts: { totalAm?: number; betaPerMin?: number } = {},
  ) {
    const S = sim.stationCount;
    const beta = opts.betaPerMin ?? 0.06;
    this.totalAm = opts.totalAm ?? DEFAULT_AM_TRIPS;
    const prod = new Float64Array(S);
    const attr = new Float64Array(S);
    // Capacity calling per hour, both directions: busy stations are well served.
    const service = new Float64Array(S);
    const tph = patternTph(sim);
    sim.patterns.forEach((p, i) => {
      const cap = (tph[i] ?? 0) * (sim.lineParams[p.line]?.cap ?? 0);
      for (const s of p.stations) service[s] = (service[s] ?? 0) + cap;
    });
    sim.net.stations.forEach((s, i) => {
      const r = kmFromCentre(s.lon, s.lat);
      const w = service[i] ?? 0;
      prod[i] = w * (0.25 + r / (r + 6));
      attr[i] = w * (0.15 + Math.exp(-r / 4));
    });
    let prodSum = 0;
    for (let o = 0; o < S; o++) {
      const ids: number[] = [];
      const w: number[] = [];
      for (let d = 0; d < S; d++) {
        const c = router.cost(o, d);
        if (!Number.isFinite(c)) continue;
        ids.push(d);
        w.push((attr[d] ?? 0) * Math.exp((-beta * (c - WALK.access)) / 60));
      }
      if (ids.length === 0) {
        this.dests.push(null);
        this.destIds.push(new Int32Array(0));
        prod[o] = 0;
        continue;
      }
      this.dests.push(new Alias(w));
      this.destIds.push(Int32Array.from(ids));
      prodSum += prod[o] ?? 0;
    }
    this.production = prod.map((p) => (prodSum > 0 ? p / prodSum : 0));
  }

  slot(startS: number): DemandSlot {
    const total = this.totalAm * profileShare(startS);
    const perOrigin = this.production.map((p) => p * total);
    return {
      perOrigin,
      dest: (o, rng) => {
        const a = this.dests[o];
        if (!a) return -1;
        return this.destIds[o]?.[a.draw(rng)] ?? -1;
      },
    };
  }
}

/**
 * OD from CSV `origin,destination,slot,trips` (station ids, slot as HH:MM,
 * expected trips in that 15 min): the format the prior OD of MODELS.md §2.3
 * writes. Slots missing from the file have no demand.
 */
export class OdCsvDemand implements DemandModel {
  readonly name: string;
  private readonly slots = new Map<number, Map<number, { ids: number[]; w: number[] }>>();
  private readonly S: number;

  constructor(sim: SimNetwork, csv: string, name = 'od-csv') {
    this.name = name;
    this.S = sim.stationCount;
    const idx = new Map(sim.net.stations.map((s, i) => [s.id, i]));
    const lines = csv.split('\n');
    const header = (lines[0] ?? '').trim();
    if (header !== 'origin,destination,slot,trips') {
      throw new Error('od csv: header must be origin,destination,slot,trips');
    }
    for (let n = 1; n < lines.length; n++) {
      const row = (lines[n] ?? '').trim();
      if (row === '') continue;
      const [o, d, slot, trips] = row.split(',');
      const oi = idx.get(o ?? '');
      const di = idx.get(d ?? '');
      const t = Number(trips);
      const m = /^(\d{1,2}):(\d{2})$/.exec(slot ?? '');
      if (oi === undefined || di === undefined || !m || !(t >= 0)) {
        throw new Error(`od csv line ${n + 1}: bad row`);
      }
      const s = Number(m[1]) * 3600 + Number(m[2]) * 60;
      const bySlot = this.slots.get(s) ?? new Map<number, { ids: number[]; w: number[] }>();
      const row2 = bySlot.get(oi) ?? { ids: [], w: [] };
      row2.ids.push(di);
      row2.w.push(t);
      bySlot.set(oi, row2);
      this.slots.set(s, bySlot);
    }
  }

  slot(startS: number): DemandSlot {
    const bySlot = this.slots.get(startS) ?? new Map<number, { ids: number[]; w: number[] }>();
    const perOrigin = new Float64Array(this.S);
    const alias = new Map<number, { ids: number[]; a: Alias }>();
    for (const [o, { ids, w }] of bySlot) {
      const sum = w.reduce((a, b) => a + b, 0);
      perOrigin[o] = sum;
      if (sum > 0) alias.set(o, { ids, a: new Alias(w) });
    }
    return {
      perOrigin,
      dest: (o, rng) => {
        const x = alias.get(o);
        return x ? (x.ids[x.a.draw(rng)] ?? -1) : -1;
      },
    };
  }
}

export interface Trips {
  origin: Int32Array;
  dest: Int32Array;
  /** Entry time at the origin's gate, seconds after midnight. */
  enter: Int32Array;
  readonly length: number;
}

/** Poisson trips per origin and slot, destinations from the slot's distribution, entry times uniform in the slot. */
export function sampleTrips(
  model: DemandModel,
  fromS: number,
  toS: number,
  rng: Rng,
  scale = 1,
): Trips {
  const o: number[] = [];
  const d: number[] = [];
  const e: number[] = [];
  for (let s = fromS; s < toS; s += SLOT_S) {
    const slot = model.slot(s);
    const len = Math.min(SLOT_S, toS - s);
    slot.perOrigin.forEach((lambda, origin) => {
      const n = rng.poisson(lambda * scale * (len / SLOT_S));
      for (let i = 0; i < n; i++) {
        const dest = slot.dest(origin, rng);
        if (dest < 0) continue;
        o.push(origin);
        d.push(dest);
        e.push(s + Math.floor(rng.next() * len));
      }
    });
  }
  // Counting sort by entry second, stable, so ids follow time.
  const n = e.length;
  const span = Math.max(1, toS - fromS);
  const count = new Int32Array(span + 1);
  for (const t of e) count[t - fromS + 1] = (count[t - fromS + 1] ?? 0) + 1;
  for (let i = 0; i < span; i++) count[i + 1] = (count[i + 1] ?? 0) + (count[i] ?? 0);
  const origin = new Int32Array(n);
  const dest = new Int32Array(n);
  const enter = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const t = e[i] ?? fromS;
    const j = count[t - fromS] ?? 0;
    count[t - fromS] = j + 1;
    origin[j] = o[i] ?? 0;
    dest[j] = d[i] ?? 0;
    enter[j] = t;
  }
  return { origin, dest, enter, length: n };
}
