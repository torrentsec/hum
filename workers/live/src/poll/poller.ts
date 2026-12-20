// Polling TfL inside the Durable Object (docs/SPEC.md §4.4): a 30 s window of
// slices, each a few lines fetched and run through the engine, then one merge
// that projects every train to one time and builds the snapshot and delta. No
// clock and no network of its own: the DO passes `now` and the fetch in.

import {
  buildTrips,
  clockOffset,
  DeltaEncoder,
  emptyDropped,
  normalise,
  project,
  snapshot,
  Tracker,
  type Network,
  type TrackerState,
} from '@hum/engine';
import {
  afterPoll,
  grow,
  initialBudget,
  MERGE_MS,
  pack,
  shrink,
  sliceTimes,
  WINDOW_MS,
  type Budget,
  type LineState,
} from './plan.ts';

/** One `/Line/{ids}/Arrivals` response. */
export interface Fetched {
  ok: boolean;
  status: number;
  /** When the response arrived (epoch ms, our clock). */
  receivedAt: number;
  /** HTTP `Date` (epoch ms), or null. */
  date: number | null;
  body: unknown;
  error: string | null;
}

export type FetchLines = (ids: readonly string[]) => Promise<Fetched>;

/** Modes the engine positions (trams are drawn from the timetable, §5.6). */
const MODES: ReadonlySet<string> = new Set(['tube', 'dlr', 'overground', 'elizabeth-line']);

/** Predictions per line at a Saturday peak (15:43, 2026-12-19): weights before a line's first poll. */
const PRIOR: Readonly<Record<string, number>> = {
  elizabeth: 1_800,
  windrush: 1_060,
  northern: 830,
  mildmay: 780,
  central: 580,
  piccadilly: 580,
  district: 500,
  jubilee: 440,
  weaver: 410,
  lioness: 320,
  victoria: 280,
  dlr: 270,
  'hammersmith-city': 250,
  metropolitan: 240,
  bakerloo: 220,
  suffragette: 210,
  circle: 90,
  liberty: 30,
  'waterloo-city': 10,
};
const DEFAULT_WEIGHT = 300;

/**
 * Warm parse + engine time per prediction (µs), measured per line on live
 * `/Line/{id}/Arrivals` responses (2026-12-20): tube 4.7–6.4, DLR 13.6 (no
 * vehicle ids, so larger groups to chain), Overground and Elizabeth line 2.4–2.7.
 */
const COST_US: Readonly<Record<string, number>> = {
  tube: 6,
  dlr: 14,
  overground: 3,
  'elizabeth-line': 3,
};
/** Per line in a slice: its request, its scope and its own groups. */
const LINE_US = 100;

/** A checkpoint older than this is not restored (as on the home server, §4.2). */
export const MAX_CHECKPOINT_AGE_MS = 5 * 60_000;
/** An alarm may run this early for its step. */
const EARLY_MS = 250;

type Step = { kind: 'slice'; at: number; lines: number[] } | { kind: 'merge'; at: number };

interface WindowStats {
  window: number;
  slices: number;
  lines: number;
  predictions: number;
  failedLines: string[];
  /** Why slices failed, e.g. `{ "HTTP 429": 3, "TimeoutError": 1 }`. */
  errors: Record<string, number>;
  /** Slowest TfL response this window (ms). */
  slowestMs: number;
}

export interface PollHealth {
  mode: 'poll';
  boot: number;
  budget: number;
  ssthresh: number;
  failures: number;
  trains: number;
  byMode: Record<string, number>;
  /** The last merged window. */
  window: WindowStats | null;
  /** Lines polled less often because they are empty. */
  backedOff: string[];
}

export interface Merged {
  seq: number;
  ts: number;
  boot: number;
  net: string;
  snap: string;
  delta: string;
  health: PollHealth;
}

interface Checkpoint {
  v: 1;
  at: number;
  tracker: TrackerState;
  budget: Budget;
  lines: [number, LineState][];
}

const emptyStats = (window: number): WindowStats => ({
  window,
  slices: 0,
  lines: 0,
  predictions: 0,
  failedLines: [],
  errors: {},
  slowestMs: 0,
});

export class Poller {
  readonly net: Network;
  /** When this poller started: a new one makes the DO send every socket a fresh hello. */
  readonly boot: number;
  private readonly tracker: Tracker;
  private readonly encoder = new DeltaEncoder();
  private budget: Budget;
  private readonly lines = new Map<number, LineState>();
  private plan: { window: number; steps: Step[] } | null = null;
  /** When an invocation last failed (epoch ms): no growth for that window. */
  private failedAt = -Infinity;
  private gone: number[] = [];
  private stats = emptyStats(-1);
  private last: WindowStats | null = null;

  private constructor(net: Network, boot: number, tracker: Tracker, budget: Budget) {
    this.net = net;
    this.boot = boot;
    this.tracker = tracker;
    this.budget = budget;
    net.lines.forEach((l, i) => {
      if (MODES.has(l.mode))
        this.lines.set(i, { weight: PRIOR[l.id] ?? DEFAULT_WEIGHT, empty: 0, next: 0 });
    });
  }

  /**
   * A poller, from a checkpoint when it is recent and for this network build
   * (the budget then restarts from the floor, keeping what it learned in `ssthresh`).
   */
  static create(net: Network, now: number, saved: unknown = null): Poller {
    const c = saved as Partial<Checkpoint> | null;
    const fresh =
      c !== null &&
      typeof c === 'object' &&
      c.v === 1 &&
      typeof c.at === 'number' &&
      now - c.at < MAX_CHECKPOINT_AGE_MS &&
      now >= c.at;
    if (!fresh) return new Poller(net, now, new Tracker(net), initialBudget());
    const b = c.budget;
    const budget =
      b && typeof b.ssthresh === 'number' && typeof b.failures === 'number'
        ? { ...initialBudget(), ssthresh: b.ssthresh, failures: b.failures }
        : initialBudget();
    const p = new Poller(net, now, Tracker.restore(net, c.tracker), budget);
    for (const e of Array.isArray(c.lines) ? c.lines : []) {
      const [line, s] = Array.isArray(e) ? e : [];
      const known = typeof line === 'number' ? p.lines.get(line) : undefined;
      if (
        known &&
        typeof s?.weight === 'number' &&
        typeof s.empty === 'number' &&
        typeof s.next === 'number'
      )
        p.lines.set(line as number, { weight: s.weight, empty: s.empty, next: s.next });
    }
    return p;
  }

  /** When the next step is due (epoch ms). */
  nextAt(now: number): number {
    return this.planFor(now).steps[0]?.at ?? now + WINDOW_MS;
  }

  /**
   * Runs the step due at `now`, if any; a merge returns the message. `retried`:
   * the platform is retrying the invocation before this one, which failed.
   */
  async step(now: number, fetch: FetchLines, retried = false): Promise<Merged | null> {
    if (retried) this.fail(now);
    const plan = this.planFor(now);
    const next = plan.steps[0];
    if (!next || next.at > now + EARLY_MS) return null;
    if (next.kind === 'slice') {
      await this.slice(next.lines, fetch, plan.window, now);
      plan.steps.shift();
      return null;
    }
    plan.steps.shift();
    return this.merge(now, plan.window);
  }

  /** The poller's state for SQLite: one row, written at each merge. */
  checkpoint(now: number): string {
    const c: Checkpoint = {
      v: 1,
      at: now,
      tracker: this.tracker.save(),
      budget: this.budget,
      lines: [...this.lines],
    };
    return JSON.stringify(c);
  }

  health(): PollHealth {
    const trains = this.tracker.current();
    const byMode: Record<string, number> = {};
    for (const t of trains) {
      const mode = this.net.lines[t.line]?.mode ?? 'unknown';
      byMode[mode] = (byMode[mode] ?? 0) + 1;
    }
    return {
      mode: 'poll',
      boot: this.boot,
      budget: this.budget.budget,
      ssthresh: this.budget.ssthresh,
      failures: this.budget.failures,
      trains: trains.length,
      byMode,
      window: this.last,
      backedOff: [...this.lines]
        .filter(([, s]) => s.empty > 0)
        .map(([l]) => this.net.lines[l]?.id ?? ''),
    };
  }

  /** The current window's plan, made at its first step. */
  private planFor(now: number): { window: number; steps: Step[] } {
    const w = Math.floor(now / WINDOW_MS);
    const plan = this.plan;
    if (plan && plan.window >= w && plan.steps.length > 0) return plan;
    // Too late for this window's merge, or this window is done: plan the next one.
    const window =
      (plan?.window === w && plan.steps.length === 0) || now > w * WINDOW_MS + MERGE_MS ? w + 1 : w;
    const start = window * WINDOW_MS;
    const due = [...this.lines]
      .filter(([, s]) => s.next <= window)
      .map(([line, s]) => ({ line, weight: this.cost(line, s.weight) }));
    const groups = pack(due, this.budget.budget);
    const times = sliceTimes(start, now, groups.length);
    const steps: Step[] = groups.map((lines, i) => ({
      kind: 'slice',
      at: times[i] ?? now,
      lines,
    }));
    steps.push({ kind: 'merge', at: Math.max(start + MERGE_MS, now) });
    this.plan = { window, steps };
    this.stats = emptyStats(window);
    return this.plan;
  }

  /** A failed invocation: shrink the budget and split the slices still to run. */
  private fail(now: number): void {
    this.budget = shrink(this.budget);
    this.failedAt = now;
    const plan = this.plan;
    if (!plan) return;
    const left = plan.steps.flatMap((s) => (s.kind === 'slice' ? s.lines : []));
    const merge = plan.steps.find((s) => s.kind === 'merge');
    const groups = pack(
      left.map((line) => ({
        line,
        weight: this.cost(line, this.lines.get(line)?.weight ?? DEFAULT_WEIGHT),
      })),
      this.budget.budget,
    );
    const times = sliceTimes(plan.window * WINDOW_MS, now, groups.length);
    plan.steps = groups.map((lines, i): Step => ({ kind: 'slice', at: times[i] ?? now, lines }));
    if (merge) plan.steps.push(merge);
  }

  /** A line's estimated CPU (µs) for `rows` predictions. */
  private cost(line: number, rows: number): number {
    return LINE_US + rows * (COST_US[this.net.lines[line]?.mode ?? ''] ?? 6);
  }

  private async slice(
    lines: readonly number[],
    fetch: FetchLines,
    window: number,
    now: number,
  ): Promise<void> {
    const ids = lines.map((l) => this.net.lines[l]?.id ?? '');
    const scope = new Set(lines);
    const f = await fetch(ids);
    this.stats.slices++;
    this.stats.lines += lines.length;
    this.stats.slowestMs = Math.max(this.stats.slowestMs, f.receivedAt - now);
    if (!f.ok || !Array.isArray(f.body)) {
      const why = f.error ?? `HTTP ${String(f.status)}`;
      this.stats.errors[why] = (this.stats.errors[why] ?? 0) + 1;
      // Their trains go stale and age out as when a mode fails (§4.2); no backoff.
      const r = this.tracker.update([], f.receivedAt, scope);
      this.gone.push(...r.gone);
      this.stats.failedLines.push(...ids);
      for (const l of lines) {
        const s = this.lines.get(l);
        if (s) this.lines.set(l, { ...s, next: window + 1 });
      }
      return;
    }
    const body = f.body as unknown[];
    const rows = new Map<string, number>();
    for (const item of body) {
      const id = (item as { lineId?: unknown } | null)?.lineId;
      if (typeof id === 'string') rows.set(id, (rows.get(id) ?? 0) + 1);
    }
    const offset = clockOffset([f]);
    const preds = normalise(body, offset, f.receivedAt, this.net, emptyDropped());
    const r = this.tracker.update(buildTrips(preds, this.net), f.receivedAt, scope);
    this.gone.push(...r.gone);
    this.stats.predictions += body.length;
    const trains = new Map<number, number>();
    for (const t of r.trains)
      if (scope.has(t.line)) trains.set(t.line, (trains.get(t.line) ?? 0) + 1);
    for (const l of lines) {
      const s = this.lines.get(l);
      const id = this.net.lines[l]?.id ?? '';
      if (s) this.lines.set(l, afterPoll(s, rows.get(id) ?? 0, trains.get(l) ?? 0, window));
    }
  }

  private merge(now: number, window: number): Merged {
    const trains = project(this.tracker.current(), (l) => this.tracker.lineTime(l), now);
    const at = { seq: window, ts: now };
    const snap = JSON.stringify(snapshot(trains, { ...at, net: this.net.hash }));
    const delta = JSON.stringify(this.encoder.encode(trains, this.gone, at));
    this.gone = [];
    if (this.failedAt < window * WINDOW_MS) this.budget = grow(this.budget);
    this.last = this.stats;
    return {
      seq: window,
      ts: now,
      boot: this.boot,
      net: this.net.hash,
      snap,
      delta,
      health: this.health(),
    };
  }
}
