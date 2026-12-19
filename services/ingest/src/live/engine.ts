// The TfL engine step for one tick (docs/SPEC.md §4.2 steps 2 and 4): the
// arrivals ingest already fetched → normalise → trips → tracker → snapshot and
// delta texts. No I/O; the tick time is passed in.

import {
  buildTrips,
  clockOffset,
  DeltaEncoder,
  emptyDropped,
  normalise,
  snapshot,
  Tracker,
  type Dropped,
  type Network,
  type Prediction,
  type TrackerState,
} from '@hum/engine';
import type { Fetched } from '../tfl/client.ts';

/** Modes the engine positions. Trams are logged but drawn from the timetable (SPEC §5.6). */
export const ENGINE_MODES: ReadonlySet<string> = new Set([
  'tube',
  'dlr',
  'overground',
  'elizabeth-line',
]);

/** Ticks are 30 s apart; `seq` is the tick's slot number, so a skipped tick leaves a gap clients see. */
export const TICK_MS = 30_000;

export interface ModeResponse {
  mode: string;
  fetched: Fetched;
}

export interface EngineStats {
  trains: number;
  /** Trains per mode (from each train's line). */
  byMode: Record<string, number>;
  gone: number;
  arrivals: number;
  pending: number;
  unresolved: number;
  predictions: number;
  dropped: Dropped;
  /** Modes whose fetch failed this tick: their trains coast on, marked stale. */
  failed: string[];
  offsetMs: number;
}

export interface Step {
  seq: number;
  /** Position time of the snapshot and delta (epoch ms, our clock). */
  ts: number;
  snap: string;
  delta: string;
  stats: EngineStats;
}

export class LiveEngine {
  readonly net: Network;
  private tracker: Tracker;
  private readonly encoder = new DeltaEncoder();

  /** `saved` is a previous `save()`; it is ignored when it belongs to another network build. */
  constructor(net: Network, saved: unknown = null) {
    this.net = net;
    this.tracker = saved === null ? new Tracker(net) : Tracker.restore(net, saved);
  }

  step(responses: readonly ModeResponse[], tickMs: number): Step {
    const used = responses.filter((r) => ENGINE_MODES.has(r.mode));
    const ok = used.filter((r) => r.fetched.ok && Array.isArray(r.fetched.body));
    const offsetMs = clockOffset(ok.map((r) => r.fetched));
    const dropped = emptyDropped();
    const preds: Prediction[] = [];
    for (const r of ok) {
      for (const p of normalise(r.fetched.body, offsetMs, tickMs, this.net, dropped)) preds.push(p);
    }
    const result = this.tracker.update(buildTrips(preds, this.net), tickMs);

    const byMode: Record<string, number> = {};
    for (const train of result.trains) {
      const mode = this.net.lines[train.line]?.mode ?? 'unknown';
      byMode[mode] = (byMode[mode] ?? 0) + 1;
    }
    const seq = Math.floor(tickMs / TICK_MS);
    const at = { seq, ts: tickMs };
    const snap = snapshot(result.trains, { ...at, net: this.net.hash });
    const delta = this.encoder.encode(result.trains, result.gone, at);
    return {
      seq,
      ts: tickMs,
      snap: JSON.stringify(snap),
      delta: JSON.stringify(delta),
      stats: {
        trains: result.trains.length,
        byMode,
        gone: result.gone.length,
        arrivals: result.arrivals.length,
        pending: result.pending,
        unresolved: result.unresolved,
        predictions: preds.length,
        dropped,
        failed: used.filter((r) => !ok.includes(r)).map((r) => r.mode),
        offsetMs,
      },
    };
  }

  save(): TrackerState {
    return this.tracker.save();
  }
}
