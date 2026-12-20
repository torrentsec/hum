// Snapshot and delta messages (docs/SPEC.md §8). Positions are projected to
// the message time `ts`; a delta carries only the trains a client extrapolating
// from what it last received would draw wrongly.

import { flagsOf, type Train } from './tracker.ts';

export type TrainTuple = [
  id: number,
  lineIdx: number,
  segIdx: number,
  /** Fraction × 1000, 0..1000. */
  f: number,
  /** Seconds until f reaches 1000; -1 = holding. */
  eta: number,
  /** Seconds, signed; 0 for TfL modes. */
  delay: number,
  /** 1 dwell · 2 uncertain · 4 stale · 8 national rail · 16 scheduled. */
  flags: number,
  /** Index into the message's `locs`, -1 = none. */
  loc: number,
];

export interface Snapshot {
  v: 1;
  seq: number;
  ts: number;
  net: string;
  t: TrainTuple[];
  locs: string[];
  heat: [segIdx: number, level: number][];
  quiet?: true;
}

export interface Delta {
  v: 1;
  seq: number;
  ts: number;
  t: TrainTuple[];
  locs: string[];
  gone: number[];
  heat: [segIdx: number, level: number][];
  quiet?: true;
}

/** A client redraws a train when its extrapolation is off by more than this (f units, 2 %). */
const MAX_F_ERROR = 20;
/** …or by more than this many seconds of eta. */
const MAX_ETA_ERROR_S = 5;

/** Builds the tuples of one message, numbering its location strings. */
class Tuples {
  readonly t: TrainTuple[] = [];
  readonly locs: string[] = [];
  private readonly locIdx = new Map<string, number>();

  add(train: Train): TrainTuple {
    let loc = -1;
    if (train.loc !== null) {
      loc = this.locIdx.get(train.loc) ?? -1;
      if (loc === -1) {
        loc = this.locs.push(train.loc) - 1;
        this.locIdx.set(train.loc, loc);
      }
    }
    const tuple: TrainTuple = [
      train.id,
      train.line,
      train.seg,
      Math.round(train.fraction * 1000),
      train.eta,
      0,
      flagsOf(train),
      loc,
    ];
    this.t.push(tuple);
    return tuple;
  }
}

export function snapshot(
  trains: readonly Train[],
  at: { seq: number; ts: number; net: string; heat?: [number, number][] },
): Snapshot {
  const b = new Tuples();
  for (const train of trains) b.add(train);
  return {
    v: 1,
    seq: at.seq,
    ts: at.ts,
    net: at.net,
    t: b.t,
    locs: b.locs,
    heat: at.heat ?? [],
    ...(trains.length === 0 ? { quiet: true as const } : {}),
  };
}

/** Where a client puts a train `dtS` seconds after receiving it: linear to f = 1000, held when eta ≤ 0. */
function extrapolate(t: TrainTuple, dtS: number): { f: number; eta: number } {
  const f = t[3];
  const eta = t[4];
  if (eta <= 0) return { f, eta };
  return { f: f + (1000 - f) * Math.min(1, dtS / eta), eta: Math.max(0, eta - dtS) };
}

/**
 * Trains as a client would draw them at `ts`, each moved on from when its line
 * was last updated (`from`) by the same linear extrapolation (SPEC §4.4: lines
 * are polled at different moments, one message carries one `ts`). Trains whose
 * line has no time, holding trains and trains already at `ts` are returned as is.
 */
export function project(
  trains: readonly Train[],
  from: (line: number) => number | null,
  ts: number,
): Train[] {
  return trains.map((train) => {
    const t = from(train.line);
    if (t === null || ts <= t || train.eta <= 0) return train;
    const dtS = (ts - t) / 1000;
    return {
      ...train,
      fraction: train.fraction + (1 - train.fraction) * Math.min(1, dtS / train.eta),
      eta: Math.max(0, Math.round(train.eta - dtS)),
    };
  });
}

interface Sent {
  tuple: TrainTuple;
  ts: number;
  loc: string | null;
}

/** Deltas for one stream: remembers what each train was last sent as. */
export class DeltaEncoder {
  private readonly sent = new Map<number, Sent>();

  encode(
    trains: readonly Train[],
    gone: readonly number[],
    at: { seq: number; ts: number; heat?: [number, number][] },
  ): Delta {
    const b = new Tuples();
    const live = new Set<number>();
    for (const train of trains) {
      live.add(train.id);
      const last = this.sent.get(train.id);
      if (last && !this.changed(last, train, at.ts)) continue;
      const tuple = b.add(train);
      this.sent.set(train.id, { tuple, ts: at.ts, loc: train.loc });
    }
    const ended = new Set(gone);
    // A train that left the list without a `gone` (never expected) ends too.
    for (const id of this.sent.keys()) if (!live.has(id)) ended.add(id);
    for (const id of ended) this.sent.delete(id);
    return {
      v: 1,
      seq: at.seq,
      ts: at.ts,
      t: b.t,
      locs: b.locs,
      gone: [...ended].sort((x, y) => x - y),
      heat: at.heat ?? [],
      ...(trains.length === 0 ? { quiet: true as const } : {}),
    };
  }

  private changed(last: Sent, train: Train, ts: number): boolean {
    const prev = last.tuple;
    if (prev[1] !== train.line || prev[2] !== train.seg || prev[6] !== flagsOf(train)) return true;
    if (last.loc !== train.loc) return true;
    const p = extrapolate(prev, (ts - last.ts) / 1000);
    const f = Math.round(train.fraction * 1000);
    if (Math.abs(p.f - f) > MAX_F_ERROR) return true;
    if (p.eta < 0 !== train.eta < 0) return true;
    return p.eta >= 0 && Math.abs(p.eta - train.eta) > MAX_ETA_ERROR_S;
  }
}
