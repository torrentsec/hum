// The interim TfL logger (docs/SPEC.md §14.1, Q8): every 30 s, all arrivals
// predictions for five modes; every 2 min, line status on change. No engine
// yet, so `tt` is empty and `rows` is "all". A tick never throws.

import type { Context, SpoolRow } from './obs/format.ts';
import type { ObsWriter } from './obs/writer.ts';
import { clockOffset, MODES, predictionRows, responseOffset } from './tfl/arrivals.ts';
import { getJson, type ClientOptions } from './tfl/client.ts';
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

export interface Health {
  ticks: number;
  lastTick: number;
  lastWrite: number;
  lastPredictions: number;
  fetchFailures: number;
  writeFailures: number;
}

export class TflLogger {
  readonly health: Health = {
    ticks: 0,
    lastTick: 0,
    lastWrite: 0,
    lastPredictions: 0,
    fetchFailures: 0,
    writeFailures: 0,
  };
  private readonly status = new StatusTracker();
  private readonly writer: ObsWriter;
  private readonly client: ClientOptions;
  private readonly log: (line: string) => void;

  constructor(
    writer: ObsWriter,
    client: ClientOptions,
    log: (line: string) => void = console.info,
  ) {
    this.writer = writer;
    this.client = client;
    this.log = log;
  }

  async tick(tickMs: number): Promise<void> {
    const pollStatus = this.health.ticks % STATUS_EVERY === 0;
    this.health.ticks++;
    this.health.lastTick = tickMs;
    this.guard('recover', () => {
      this.writer.recover(tickMs);
    });

    const [results, statusResult] = await Promise.all([
      Promise.all(MODES.map((mode) => getJson(`/Mode/${mode}/Arrivals?count=-1`, this.client))),
      pollStatus ? getJson(STATUS_PATH, this.client) : Promise.resolve(null),
    ]);

    const offset = clockOffset(results);
    const rows: SpoolRow[] = [];
    let predictions = 0;
    results.forEach((r, i) => {
      const mode = MODES[i] ?? 'unknown';
      const preds = r.ok ? predictionRows(r.body, tickMs, offset) : [];
      predictions += preds.length;
      rows.push([
        'q',
        tickMs,
        mode,
        responseOffset(r),
        r.ok ? r.age : null,
        r.ok ? preds.length : -1,
      ]);
      for (const p of preds) rows.push(p);
      if (!r.ok) {
        this.health.fetchFailures++;
        this.log(`arrivals ${mode}: ${r.error ?? 'failed'}`);
      }
    });
    this.health.lastPredictions = predictions;
    if (
      this.guard('write tfl', () => {
        this.writer.append(TFL_CTX, tickMs, rows);
      })
    ) {
      this.health.lastWrite = tickMs;
    }

    if (statusResult) {
      const statuses = statusResult.ok ? parseStatus(statusResult.body) : null;
      if (statuses) {
        const changed = this.status.diff(statuses, tickMs);
        if (changed.length > 0) {
          this.guard('write status', () => {
            this.writer.append(STATUS_CTX, tickMs, changed);
          });
        }
      } else {
        this.health.fetchFailures++;
        this.log(`status: ${statusResult.error ?? 'unexpected body'}`);
      }
    }
  }

  /** Runs a write step; a failure is logged and counted, never thrown. */
  private guard(what: string, step: () => void): boolean {
    try {
      step();
      return true;
    } catch (error) {
      this.health.writeFailures++;
      this.log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
