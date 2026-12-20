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
  afterFailure,
  afterPoll,
  CEILING,
  coasts,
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

import type { Fetched, FetchLine } from './tfl.ts';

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
 * CPU per prediction (µs) on Cloudflare: a least-squares fit of 742 slices'
 * `cpuTimeMs` against their lines' predictions (Preview `cf-poll`, 2026-12-20,
 * with the key): tube 8.6, DLR 14.5 (no vehicle ids, so larger groups to
 * chain), Overground 4.0, Elizabeth line 4.5. About 1.4× this container's.
 */
const COST_US: Readonly<Record<string, number>> = {
  tube: 9,
  dlr: 15,
  overground: 4,
  'elizabeth-line': 5,
};
/** Per line in a slice: its request, its parse and its scope (fit: 0.26 ms). */
const LINE_US = 300;
/** Per slice, whatever its lines (fit: 0.16 ms). */
const SLICE_US = 200;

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
  /** TfL requests, retries included. */
  requests: number;
  /** Responses the cache answered (`x-cache: HIT`). */
  hits: number;
  retries: number;
  /** Lines TfL did not answer for, after retries. */
  failedLines: string[];
  /** Of those, the lines whose trains were left as they were (they answered last window). */
  coasted: string[];
  /** Why lines failed, e.g. `{ "HTTP 429": 3, "Timeout": 1 }`. */
  errors: Record<string, number>;
  /** One failure's status, headers and start of body (never the URL). */
  detail: string | null;
  /** Slowest line this window, retries included (ms). */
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

/**
 * What the last step did, for the log (§4.4): joined with the platform's CPU
 * time per invocation, it shows which estimates are off.
 */
export interface StepLog {
  kind: 'slice' | 'merge';
  window: number;
  /** The budget the window was planned under (µs of estimate). */
  budget: number;
  /** Slice: per line, its id, estimate (µs) before the poll, predictions and body length. */
  lines?: { id: string; est: number; rows: number; bytes: number; ok: boolean }[];
  /** Merge: trains sent. */
  trains?: number;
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
  requests: 0,
  hits: 0,
  retries: 0,
  failedLines: [],
  coasted: [],
  errors: {},
  detail: null,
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
  /** The last step run, for the log. */
  lastStep: StepLog | null = null;

  private constructor(net: Network, boot: number, tracker: Tracker, budget: Budget) {
    this.net = net;
    this.boot = boot;
    this.tracker = tracker;
    this.budget = budget;
    net.lines.forEach((l, i) => {
      if (MODES.has(l.mode))
        this.lines.set(i, { weight: PRIOR[l.id] ?? DEFAULT_WEIGHT, empty: 0, next: 0, ok: -1 });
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
        p.lines.set(line as number, {
          weight: s.weight,
          empty: s.empty,
          next: s.next,
          ok: typeof s.ok === 'number' ? s.ok : -1,
        });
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
  async step(now: number, fetch: FetchLine, retried = false): Promise<Merged | null> {
    if (retried) this.fail(now);
    const plan = this.planFor(now);
    const next = plan.steps[0];
    this.lastStep = null;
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
    const groups = pack(due, this.budget.budget - SLICE_US);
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

  /**
   * A failed invocation: shrink the budget, set aside what may have killed it,
   * and split the slices still to run. A line that ran out of CPU on its own
   * cannot be split, so it sits out this window (its trains coast): retried as
   * it was, it would fail again until the platform gave up on the alarm, ending
   * the loop. When this poller was just restored (the isolate was reset), what
   * ran is unknown: every line too heavy to share a slice sits out instead.
   */
  private fail(now: number): void {
    this.budget = shrink(this.budget);
    this.failedAt = now;
    const known = this.plan;
    const plan = this.planFor(now);
    const out = new Set<number>();
    const first = plan.steps[0];
    if (known === plan) {
      if (first?.kind === 'slice' && first.lines.length === 1) out.add(first.lines[0] ?? -1);
    } else {
      for (const step of plan.steps)
        if (step.kind === 'slice')
          for (const line of step.lines)
            if (this.cost(line, this.lines.get(line)?.weight ?? DEFAULT_WEIGHT) > CEILING)
              out.add(line);
    }
    if (out.size > 0) {
      const f: Fetched = {
        ok: false,
        status: 0,
        receivedAt: now,
        date: null,
        body: null,
        error: 'Killed',
        cache: null,
        tries: 0,
        bytes: 0,
        detail: null,
      };
      this.failed(
        [...out].map((line) => ({ line, f })),
        plan.window,
      );
    }
    const left = plan.steps.flatMap((s) =>
      s.kind === 'slice' ? s.lines.filter((l) => !out.has(l)) : [],
    );
    const merge = plan.steps.find((s) => s.kind === 'merge');
    const groups = pack(
      left.map((line) => ({
        line,
        weight: this.cost(line, this.lines.get(line)?.weight ?? DEFAULT_WEIGHT),
      })),
      this.budget.budget - SLICE_US,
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
    fetch: FetchLine,
    window: number,
    now: number,
  ): Promise<void> {
    const est = lines.map((l) => this.cost(l, this.lines.get(l)?.weight ?? DEFAULT_WEIGHT));
    const results = await Promise.all(lines.map((l) => fetch(this.net.lines[l]?.id ?? '')));
    this.lastStep = {
      kind: 'slice',
      window,
      budget: this.budget.budget,
      lines: results.map((f, i) => ({
        id: this.net.lines[lines[i] ?? -1]?.id ?? '',
        est: est[i] ?? 0,
        rows: Array.isArray(f.body) ? f.body.length : 0,
        bytes: f.bytes,
        ok: f.ok,
      })),
    };
    const st = this.stats;
    st.slices++;
    st.lines += lines.length;
    const answered: { line: number; f: Fetched; body: unknown[] }[] = [];
    const failed: { line: number; f: Fetched }[] = [];
    results.forEach((f, i) => {
      const line = lines[i] ?? -1;
      st.requests += f.tries;
      st.retries += f.tries - 1;
      if (f.cache?.toUpperCase().startsWith('HIT')) st.hits++;
      st.slowestMs = Math.max(st.slowestMs, f.receivedAt - now);
      if (f.ok && Array.isArray(f.body)) answered.push({ line, f, body: f.body as unknown[] });
      else failed.push({ line, f });
    });
    if (answered.length > 0) this.answered(answered, window);
    if (failed.length > 0) this.failed(failed, window);
  }

  /** Lines TfL answered for: one scoped update for all of them. */
  private answered(
    answered: { line: number; f: Fetched; body: unknown[] }[],
    window: number,
  ): void {
    const preds = answered.flatMap(({ f, body }) =>
      normalise(body, clockOffset([f]), f.receivedAt, this.net, emptyDropped()),
    );
    const receivedAt = Math.max(...answered.map(({ f }) => f.receivedAt));
    const scope = new Set(answered.map(({ line }) => line));
    const r = this.tracker.update(buildTrips(preds, this.net), receivedAt, scope);
    this.gone.push(...r.gone);
    const trains = new Map<number, number>();
    for (const t of r.trains)
      if (scope.has(t.line)) trains.set(t.line, (trains.get(t.line) ?? 0) + 1);
    for (const { line, body } of answered) {
      this.stats.predictions += body.length;
      const s = this.lines.get(line);
      if (s) this.lines.set(line, afterPoll(s, body.length, trains.get(line) ?? 0, window));
    }
  }

  /**
   * Lines TfL did not answer for. Those that answered last window keep their
   * trains as they are (the merge still moves them on); the others are updated
   * with no trips, so their trains go stale and age out as when a mode fails (§4.2).
   */
  private failed(failed: { line: number; f: Fetched }[], window: number): void {
    const st = this.stats;
    const stale = new Set<number>();
    let at = 0;
    for (const { line, f } of failed) {
      const id = this.net.lines[line]?.id ?? '';
      const why = f.error ?? `HTTP ${String(f.status)}`;
      st.errors[why] = (st.errors[why] ?? 0) + 1;
      st.detail = f.detail ?? st.detail;
      st.failedLines.push(id);
      const s = this.lines.get(line);
      if (!s) continue;
      if (coasts(s, window)) st.coasted.push(id);
      else stale.add(line);
      this.lines.set(line, afterFailure(s, window));
      at = Math.max(at, f.receivedAt);
    }
    if (stale.size > 0) this.gone.push(...this.tracker.update([], at, stale).gone);
  }

  private merge(now: number, window: number): Merged {
    const trains = project(this.tracker.current(), (l) => this.tracker.lineTime(l), now);
    const at = { seq: window, ts: now };
    const snap = JSON.stringify(snapshot(trains, { ...at, net: this.net.hash }));
    const delta = JSON.stringify(this.encoder.encode(trains, this.gone, at));
    this.gone = [];
    this.lastStep = { kind: 'merge', window, budget: this.budget.budget, trains: trains.length };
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
