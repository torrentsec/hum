// The TfL logger (docs/SPEC.md §14.1, Q8): every 30 s, all arrivals
// predictions for five modes; every 2 min, line status on change. The live
// engine runs on the same responses through `onArrivals` (no second fetch);
// its train tuples are not logged yet, so `tt` is empty and `rows` is "all".
// A tick never throws.

import type { Context, SpoolRow } from './obs/format.ts';
import type { ObsWriter } from './obs/writer.ts';
import { clockOffset, MODES, predictionRows, responseOffset } from './tfl/arrivals.ts';
import { getJson, type ClientOptions, type Fetched } from './tfl/client.ts';
import { parseStatus, STATUS_PATH, StatusTracker } from './tfl/status.ts';

export const ENGINE_VERSION = 'logger-0.1.0';

const TFL_CTX: Context = { stream: 'tfl', rows: 'all', engine: ENGINE_VERSION, net: null, tt: [] };
const STATUS_CTX: Context = {
  stream: 'status',
  rows: 'change',
  engine: ENGINE_VERSION,
  net: null,
  tt: [],
};

/** Status is polled on every 4th tick (2 min). */
const STATUS_EVERY = 4;
/** A gap between ticks longer than this (or a step back) is logged. */
const GAP_MS = 5 * 60_000;
/** While no arrivals fetch succeeds, an error is logged this often. */
const ALERT_EVERY_MS = 15 * 60_000;

export interface Health {
  ticks: number;
  /** Time of the first tick (epoch ms), 0 before it. */
  started: number;
  lastTick: number;
  lastWrite: number;
  /** Last tick with at least one usable arrivals response. */
  lastFetchOk: number;
  lastPredictions: number;
  fetchFailures: number;
  writeFailures: number;
}

export interface Log {
  info: (line: string) => void;
  error: (line: string) => void;
}

/** One mode's arrivals response, as fetched this tick. */
export interface ArrivalsFetch {
  mode: string;
  fetched: Fetched;
}

/**
 * Runs on each tick's arrivals before they are logged (SPEC §4.2: the push goes
 * first). Its failures are caught and logged; it never stops the logger.
 */
export type ArrivalsHook = (tickMs: number, responses: readonly ArrivalsFetch[]) => Promise<void>;

const iso = (ms: number): string => new Date(ms).toISOString();

export class TflLogger {
  readonly health: Health = {
    ticks: 0,
    started: 0,
    lastTick: 0,
    lastWrite: 0,
    lastFetchOk: 0,
    lastPredictions: 0,
    fetchFailures: 0,
    writeFailures: 0,
  };
  private readonly status = new StatusTracker();
  private readonly writer: ObsWriter;
  private readonly client: ClientOptions;
  private readonly log: Log;
  private readonly onArrivals: ArrivalsHook | null;
  private lastAlert = 0;

  constructor(
    writer: ObsWriter,
    client: ClientOptions,
    log: Log = console,
    onArrivals: ArrivalsHook | null = null,
  ) {
    this.writer = writer;
    this.client = client;
    this.log = log;
    this.onArrivals = onArrivals;
  }

  async tick(tickMs: number): Promise<void> {
    const health = this.health;
    const prev = health.lastTick;
    if (prev > 0 && (tickMs <= prev || tickMs - prev > GAP_MS)) {
      this.log.info(`clock: tick ${iso(tickMs)} follows ${iso(prev)}`);
    }
    if (health.started === 0) health.started = tickMs;
    const pollStatus = health.ticks % STATUS_EVERY === 0;
    health.ticks++;
    health.lastTick = tickMs;
    this.guard('recover', () => {
      this.writer.recover(tickMs);
    });

    const [results, statusResult] = await Promise.all([
      Promise.all(MODES.map((mode) => getJson(`/Mode/${mode}/Arrivals?count=-1`, this.client))),
      pollStatus ? getJson(STATUS_PATH, this.client) : Promise.resolve(null),
    ]);

    if (this.onArrivals) {
      try {
        await this.onArrivals(
          tickMs,
          results.map((fetched, i) => ({ mode: MODES[i] ?? 'unknown', fetched })),
        );
      } catch (error) {
        this.log.error(
          `arrivals hook failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const offset = clockOffset(results);
    const rows: SpoolRow[] = [['o', tickMs, offset]];
    let predictions = 0;
    let usable = 0;
    results.forEach((r, i) => {
      const mode = MODES[i] ?? 'unknown';
      const ok = r.ok && Array.isArray(r.body);
      const preds = ok ? predictionRows(r.body, tickMs, offset) : [];
      predictions += preds.length;
      if (ok) usable++;
      rows.push([
        'q',
        tickMs,
        mode,
        responseOffset(r),
        r.ok ? r.age : null,
        ok ? preds.length : -1,
        r.status,
      ]);
      for (const p of preds) rows.push(p);
      if (!ok) {
        health.fetchFailures++;
        this.log.info(`arrivals ${mode}: ${r.error ?? 'unexpected body'}`);
      }
    });
    health.lastPredictions = predictions;
    if (usable > 0) health.lastFetchOk = tickMs;
    this.alertIfStale(tickMs);
    if (
      this.guard('write tfl', () => {
        this.writer.append(TFL_CTX, tickMs, rows);
      })
    ) {
      health.lastWrite = tickMs;
    }

    if (statusResult) {
      const statuses = statusResult.ok ? parseStatus(statusResult.body) : null;
      if (statuses) {
        const { rows: changed, commit } = this.status.diff(statuses, tickMs);
        // Committed only once written, so a failed write is retried next poll.
        if (
          changed.length === 0 ||
          this.guard('write status', () => {
            this.writer.append(STATUS_CTX, tickMs, changed);
          })
        ) {
          commit();
        }
      } else {
        health.fetchFailures++;
        this.log.info(`status: ${statusResult.error ?? 'unexpected body'}`);
      }
    }
  }

  /** Logs an error every 15 min while no arrivals fetch has succeeded. */
  private alertIfStale(tickMs: number): void {
    const since = Math.max(this.health.lastFetchOk, this.health.started);
    if (tickMs - since < ALERT_EVERY_MS || tickMs - this.lastAlert < ALERT_EVERY_MS) return;
    this.lastAlert = tickMs;
    const last = this.health.lastFetchOk === 0 ? 'never' : iso(this.health.lastFetchOk);
    const minutes = Math.round((tickMs - since) / 60_000);
    this.log.error(`no usable arrivals response for ${String(minutes)} min (last: ${last})`);
  }

  /** Runs a write step; a failure is logged and counted, never thrown. */
  private guard(what: string, step: () => void): boolean {
    try {
      step();
      return true;
    } catch (error) {
      this.health.writeFailures++;
      this.log.error(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
