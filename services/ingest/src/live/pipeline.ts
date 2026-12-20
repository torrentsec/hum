// One live tick after the arrivals fetch (docs/SPEC.md §4.2 steps 2–4): run
// the engine, save its state, push the envelope. Never throws: a failure is
// counted and logged, and the next tick starts fresh.

import type { Network } from '@hum/engine';
import type { FetchFn } from '../tfl/client.ts';
import { LiveEngine, type EngineStats, type ModeResponse } from './engine.ts';
import { envelope, push } from './push.ts';
import { loadTrackerState, saveTrackerState } from './state.ts';

export interface PipelineOptions {
  url: string;
  token: string;
  /** Where the tracker state is kept between restarts. */
  statePath: string;
  /** Process start time (epoch ms). */
  boot: number;
  timeoutMs?: number;
  fetchFn?: FetchFn;
  now?: () => number;
  log?: { info: (line: string) => void; error: (line: string) => void };
}

export interface PipelineHealth {
  pushes: number;
  pushFailures: number;
  lastPushOk: number;
  engineMs: number;
  last: EngineStats | null;
}

/** While pushes keep failing, a line is logged on the first failure and then every 20th. */
const LOG_EVERY = 20;

export class LivePipeline {
  readonly health: PipelineHealth = {
    pushes: 0,
    pushFailures: 0,
    lastPushOk: 0,
    engineMs: 0,
    last: null,
  };
  private readonly engine: LiveEngine;
  private readonly options: PipelineOptions;
  private readonly now: () => number;
  private readonly log: NonNullable<PipelineOptions['log']>;
  private failingSince = 0;

  constructor(net: Network, options: PipelineOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console;
    const saved = loadTrackerState(options.statePath, this.now());
    this.engine = new LiveEngine(net, saved);
    this.log.info(`live: tracker ${saved === null ? 'starts empty' : 'restored'}`);
  }

  async tick(tickMs: number, responses: readonly ModeResponse[], extra: unknown): Promise<void> {
    const started = performance.now();
    let step;
    try {
      step = this.engine.step(responses, tickMs);
    } catch (error) {
      this.log.error(
        `engine failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      return;
    }
    this.health.engineMs = Math.round(performance.now() - started);
    this.health.last = step.stats;
    try {
      saveTrackerState(this.options.statePath, this.engine.save(), tickMs);
    } catch (error) {
      this.log.error(
        `tracker save failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const body = envelope({
      seq: step.seq,
      sent: this.now(),
      net: this.engine.net.hash,
      boot: this.options.boot,
      snap: step.snap,
      delta: step.delta,
      overlays: null,
      health: { ...step.stats, engineMs: this.health.engineMs, ...(extra as object) },
    });
    const result = await push(body, {
      url: this.options.url,
      token: this.options.token,
      timeoutMs: this.options.timeoutMs ?? 8_000,
      ...(this.options.fetchFn ? { fetchFn: this.options.fetchFn } : {}),
    });
    this.health.pushes++;
    if (result.ok) {
      if (this.failingSince > 0) this.log.info('push: recovered');
      this.failingSince = 0;
      this.health.lastPushOk = tickMs;
      return;
    }
    this.health.pushFailures++;
    if (this.failingSince === 0) this.failingSince = this.health.pushFailures;
    if ((this.health.pushFailures - this.failingSince) % LOG_EVERY === 0) {
      this.log.info(
        `push failed (${String(result.attempts)} attempts): ${result.error ?? 'unknown'}`,
      );
    }
  }
}
