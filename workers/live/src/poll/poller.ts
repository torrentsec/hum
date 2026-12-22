// Polling TfL inside the Durable Object (docs/SPEC.md §4.4): a 30 s window of
// slices, each a few lines fetched and run through the engine, then one merge
// that projects every train to one time and builds the snapshot and delta. No
// clock and no network of its own: the DO passes `now` and the fetch in.

import {
  buildTrips,
  clockOffset,
  complexes,
  DeltaEncoder,
  emptyDropped,
  GapHeat,
  normalise,
  project,
  snapshot,
  Tracker,
  type Headways,
  type Network,
  type Prediction,
  type TrackerState,
  type Trip,
} from '@hum/engine';
import { board, stationOf, type Board, type LineBoard } from './board.ts';
import { trainCard, type TrainCard } from './train.ts';
import { Crowd, type Busy, type CrowdHealth, type CrowdSaved } from './crowd.ts';
import {
  afterFailure,
  afterPoll,
  coasts,
  grow,
  initialBudget,
  MERGE_MS,
  pack,
  parts,
  shrink,
  sliceTimes,
  topUp,
  WINDOW_MS,
  type Budget,
  type LineState,
} from './plan.ts';

import { MAX_TRIES, type Fetched, type FetchLine, type FetchPath } from './tfl.ts';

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
/**
 * A crowding request (§13.2), planned as an item of its own in a slice: an
 * estimate until fitted from the step log (a live value is 128 B; a usual
 * day, rarer, 5.4 KB).
 */
const CROWD_US = 300;
/** In a slice's `lines`, one crowding request. */
const CROWD = -1;
/** At most this many crowding requests a window (260 stations every 10 min is 13, plus usual days). */
const CROWD_PER_WINDOW = 30;
/** Subrequests per invocation on the free plan, less a margin of two. */
const SUBREQUESTS = 48;

/** A checkpoint older than this is not restored (as on the home server, §4.2). */
export const MAX_CHECKPOINT_AGE_MS = 5 * 60_000;
/** An alarm may run this early for its step. */
const EARLY_MS = 250;

/**
 * A slice runs its lines whole. A heavy line runs in parts, one alarm each
 * (§4.4): part 0 fetches, parses and normalises; of 2, part 1 builds trips and
 * updates the tracker; of 3, part 1 builds trips and part 2 updates.
 */
type Part = { kind: 'part'; at: number; line: number; part: number; of: number };
type Step = { kind: 'slice'; at: number; lines: number[] } | Part | { kind: 'merge'; at: number };

/** The lines of `steps`, each once, in order (crowding requests left out). */
function linesOf(steps: readonly Step[]): number[] {
  const seen = new Set<number>();
  for (const s of steps) {
    if (s.kind === 'slice') for (const l of s.lines) if (l !== CROWD) seen.add(l);
    if (s.kind === 'part') seen.add(s.line);
  }
  return [...seen];
}

/** A heavy line between its parts: its response (without the body) and what the last part made. */
interface Held {
  f: Fetched;
  rows: number;
  preds: Prediction[];
  trips: Trip[] | null;
}

interface WindowStats {
  window: number;
  /** Alarms that ran lines: slices and parts. */
  slices: number;
  lines: number;
  /** Lines run in parts. */
  split: string[];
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
  /** Crowding requests this window (§13.2), and how many failed. */
  crowd: { asked: number; failed: number };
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
  /** Segments glowing at the last merge, per level 1–3 (§5.8); null without headways. */
  heat: [number, number, number] | null;
  /**
   * Arrivals the tracker recorded per line since `since` (this poller's start):
   * against the timetable's trains, how much of each line heat can see.
   */
  arrivals: { since: number; byLine: Record<string, number>; cover: Record<string, number> };
  /** Segments held back from heat because the feed is not seen to cover them (§5.8, segment guard). */
  blind: string[];
  /** Live station busyness (§13.2): stations with data, without, not asked yet, fresh values. */
  crowd: CrowdHealth;
}

/**
 * What the last step did, for the log (§4.4): joined with the platform's CPU
 * time per invocation, it shows which estimates are off.
 */
export interface StepLog {
  kind: 'slice' | 'part' | 'merge';
  window: number;
  /** The budget the window was planned under (µs of estimate). */
  budget: number;
  /** Part: which, e.g. "2/3". */
  part?: string;
  /**
   * Slice or part: per line, its id, its whole estimate (µs) before the poll,
   * predictions and body length.
   */
  lines?: { id: string; est: number; rows: number; bytes: number; ok: boolean }[];
  /** Merge: trains sent. */
  trains?: number;
  /** Slice: crowding requests made (§13.2), live values and usual days, and failures. */
  crowd?: { live: number; day: number; failed: number };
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
  /** Stations asked for crowding and their last values (§13.2); absent before B2. */
  crowd?: CrowdSaved;
}

const emptyStats = (window: number): WindowStats => ({
  window,
  slices: 0,
  lines: 0,
  split: [],
  predictions: 0,
  requests: 0,
  hits: 0,
  retries: 0,
  failedLines: [],
  coasted: [],
  errors: {},
  detail: null,
  slowestMs: 0,
  crowd: { asked: 0, failed: 0 },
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
  /** Heavy lines between their parts, this window. */
  private readonly held = new Map<number, Held>();
  /** When an invocation last failed (epoch ms): no growth for that window. */
  private failedAt = -Infinity;
  private gone: number[] = [];
  private stats = emptyStats(-1);
  private last: WindowStats | null = null;
  /** Long gaps (§5.8); null when the headways are not for this network. */
  private readonly heat: GapHeat | null;
  /** Each line's latest predictions, for station boards (§11). */
  private readonly boards = new Map<number, LineBoard>();
  /** Live station busyness (§13.2), asked for inside slices. */
  private readonly crowd: Crowd;
  /** The last step's time, for health between steps. */
  private lastNow = 0;
  /** Whether steps are given a crowding fetch: windows are then planned with its requests. */
  private crowdOn = false;
  private heated: [number, number, number] | null = null;
  private readonly arrivedByLine = new Map<number, number>();
  /** Each line's coverage at the last merge (§5.8, line calibration), rounded. */
  private cover: Record<string, number> = {};
  /** The last step run, for the log. */
  lastStep: StepLog | null = null;

  private constructor(
    net: Network,
    boot: number,
    tracker: Tracker,
    budget: Budget,
    hw: Headways | null,
    guard: boolean,
  ) {
    this.net = net;
    this.boot = boot;
    this.tracker = tracker;
    this.budget = budget;
    this.heat = hw ? new GapHeat(net, hw, guard) : null;
    this.crowd = new Crowd(net);
    this.lastNow = boot;
    net.lines.forEach((l, i) => {
      if (MODES.has(l.mode))
        this.lines.set(i, { weight: PRIOR[l.id] ?? DEFAULT_WEIGHT, empty: 0, next: 0, ok: -1 });
    });
  }

  /**
   * A poller, from a checkpoint when it is recent and for this network build
   * (the budget then restarts from the floor, keeping what it learned in `ssthresh`).
   * Gap heat starts afresh either way: a gap counts only from the first answer seen.
   */
  static create(
    net: Network,
    now: number,
    saved: unknown = null,
    hw: Headways | null = null,
    /** The segment guard (§5.8); tests turn it off to look at plain gaps. */
    guard = true,
  ): Poller {
    const c = saved as Partial<Checkpoint> | null;
    const fresh =
      c !== null &&
      typeof c === 'object' &&
      c.v === 1 &&
      typeof c.at === 'number' &&
      now - c.at < MAX_CHECKPOINT_AGE_MS &&
      now >= c.at;
    if (!fresh) return new Poller(net, now, new Tracker(net), initialBudget(), hw, guard);
    const b = c.budget;
    const budget =
      b && typeof b.ssthresh === 'number' && typeof b.failures === 'number'
        ? { ...initialBudget(), ssthresh: b.ssthresh, failures: b.failures }
        : initialBudget();
    const p = new Poller(net, now, Tracker.restore(net, c.tracker), budget, hw, guard);
    p.crowd.restore(c.crowd, now);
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
   * `crowd`: fetches live station busyness in the slices' spare room (§13.2).
   */
  async step(
    now: number,
    fetch: FetchLine,
    retried = false,
    crowd: FetchPath | null = null,
  ): Promise<Merged | null> {
    this.lastNow = now;
    this.crowdOn = crowd !== null;
    if (retried) this.fail(now);
    const plan = this.planFor(now);
    const next = plan.steps[0];
    this.lastStep = null;
    if (!next || next.at > now + EARLY_MS) return null;
    if (next.kind === 'slice') {
      await this.slice(next.lines, fetch, plan.window, now, crowd);
      plan.steps.shift();
      return null;
    }
    if (next.kind === 'part') {
      await this.part(next, fetch, plan, now);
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
      crowd: this.crowd.save(),
    };
    return JSON.stringify(c);
  }

  health(now = this.lastNow): PollHealth {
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
      heat: this.heated,
      arrivals: {
        since: this.boot,
        byLine: Object.fromEntries(
          [...this.arrivedByLine].map(([l, n]) => [this.net.lines[l]?.id ?? String(l), n]),
        ),
        cover: this.cover,
      },
      blind: (this.heat?.blind() ?? []).map((i) => {
        const seg = this.net.segments[i];
        if (!seg) return String(i);
        const name = (st: number) => this.net.stations[st]?.name ?? String(st);
        return `${this.net.lines[seg.line]?.id ?? ''} ${name(seg.from)}>${name(seg.to)}`;
      }),
      crowd: this.crowd.health(now),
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
    const due = [...this.lines].filter(([, s]) => s.next <= window).map(([line]) => line);
    this.held.clear();
    this.plan = { window, steps: this.schedule(window, now, due) };
    this.stats = emptyStats(window);
    return this.plan;
  }

  /**
   * The steps for `lines` in `window` from `now`, ending with the merge: first
   * the parts still to run of lines under way (`resume`), then each heavy line's
   * parts, heaviest first, then the other lines packed into slices under the
   * budget, with the crowding requests due this window as small items that fill
   * the gaps (§13.2).
   */
  private schedule(window: number, now: number, lines: number[], resume: Part[] = []): Step[] {
    const whole: { line: number; weight: number }[] = [];
    const start = window * WINDOW_MS;
    // A replan (after a failure) counts what this window has asked already.
    const asked = this.stats.window === window ? this.stats.crowd.asked : 0;
    const crowd = this.crowdOn
      ? Math.max(0, Math.min(CROWD_PER_WINDOW - asked, this.crowd.due(start + WINDOW_MS)))
      : 0;
    const heavy: { line: number; weight: number; of: number }[] = [];
    for (const line of lines) {
      const weight = this.cost(line);
      const of = parts(weight + SLICE_US);
      if (of > 1) heavy.push({ line, weight, of });
      else whole.push({ line, weight });
    }
    heavy.sort((a, b) => b.weight - a.weight || a.line - b.line);
    const room = this.budget.budget - SLICE_US;
    const weightOf = new Map(whole.map((w) => [w.line, w.weight]));
    const groups = pack(whole, room);
    const loads = groups.map((g) => g.reduce((sum, l) => sum + (weightOf.get(l) ?? 0), 0));
    const todo: Step[] = [
      ...resume,
      ...heavy.flatMap(({ line, of }) =>
        Array.from({ length: of }, (_, part): Step => ({ kind: 'part', at: 0, line, part, of })),
      ),
      ...topUp(groups, loads, crowd, CROWD_US, room, CROWD).map((group): Step => ({
        kind: 'slice',
        at: 0,
        lines: group,
      })),
    ];
    const times = sliceTimes(start, now, todo.length);
    todo.forEach((s, i) => (s.at = times[i] ?? now));
    todo.push({ kind: 'merge', at: Math.max(start + MERGE_MS, now) });
    return todo;
  }

  /**
   * A failed invocation: shrink the budget, set aside what may have killed it,
   * and replan the steps still to run. A step with one line that ran out of CPU
   * (a slice of one line, or a part) cannot be split further, so that line sits
   * out this window (its trains coast): retried as it was, it would fail again
   * until the platform gave up on the alarm, ending the loop. When this poller
   * was just restored (the isolate was reset), what ran is unknown: every line
   * heavy enough to run in parts sits out instead.
   */
  private fail(now: number): void {
    this.budget = shrink(this.budget);
    this.failedAt = now;
    const known = this.plan;
    const plan = this.planFor(now);
    const out = new Set<number>();
    const first = plan.steps[0];
    if (known === plan) {
      if (first?.kind === 'part') out.add(first.line);
      const only = first?.kind === 'slice' && first.lines.length === 1 ? first.lines[0] : undefined;
      if (only !== undefined && only !== CROWD) out.add(only);
    } else {
      for (const line of linesOf(plan.steps))
        if (parts(this.cost(line) + SLICE_US) > 1) out.add(line);
    }
    for (const line of out) this.held.delete(line);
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
    // Lines under way keep their parts still to run; the rest are planned afresh.
    const resume = plan.steps.filter(
      (s): s is Part => s.kind === 'part' && !out.has(s.line) && this.held.has(s.line),
    );
    const going = new Set(resume.map((s) => s.line));
    const left = linesOf(plan.steps).filter((l) => !out.has(l) && !going.has(l));
    plan.steps = this.schedule(plan.window, now, left, resume);
  }

  /** A line's estimated CPU (µs) as a slice of its own, for `rows` predictions (default: its last poll's). */
  private cost(line: number, rows = this.lines.get(line)?.weight ?? DEFAULT_WEIGHT): number {
    return LINE_US + rows * (COST_US[this.net.lines[line]?.mode ?? ''] ?? 6);
  }

  private async slice(
    lines: readonly number[],
    fetch: FetchLine,
    window: number,
    now: number,
    crowd: FetchPath | null,
  ): Promise<void> {
    const slots = lines.filter((l) => l === CROWD).length;
    lines = lines.filter((l) => l !== CROWD);
    const est = lines.map((l) => this.cost(l));
    const jobs =
      crowd && slots > 0
        ? this.crowd.take(
            now,
            Math.min(slots, SUBREQUESTS - MAX_TRIES * lines.length),
            (window + 1) * WINDOW_MS,
          )
        : [];
    // Lines first: an invocation has six connections open at once, and a
    // crowding request's timer would run while it queued behind them.
    const results = await Promise.all(lines.map((l) => fetch(this.net.lines[l]?.id ?? '')));
    const crowded = crowd ? await Promise.all(jobs.map((j) => crowd(j.path))) : [];
    const tally = { live: 0, day: 0, failed: 0 };
    jobs.forEach((j, i) => {
      const f = crowded[i];
      if (!f) return;
      this.crowd.got(j, f, now);
      tally[j.kind]++;
      if (!f.ok) tally.failed++;
    });
    this.stats.crowd.asked += jobs.length;
    this.stats.crowd.failed += tally.failed;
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
      ...(jobs.length > 0 ? { crowd: tally } : {}),
    };
    this.stats.slices++;
    this.stats.lines += lines.length;
    const answered: { line: number; rows: number; preds: Prediction[]; at: number }[] = [];
    const failed: { line: number; f: Fetched }[] = [];
    results.forEach((f, i) => {
      const line = lines[i] ?? -1;
      this.counted(f, now);
      if (f.ok && Array.isArray(f.body))
        answered.push({
          line,
          rows: f.body.length,
          preds: this.normalised(f, line),
          at: f.receivedAt,
        });
      else failed.push({ line, f });
    });
    if (answered.length > 0)
      this.apply(
        answered,
        buildTrips(
          answered.flatMap(({ preds }) => preds),
          this.net,
        ),
        Math.max(...answered.map(({ at }) => at)),
        window,
      );
    if (failed.length > 0) this.failed(failed, window);
  }

  /**
   * One part of a heavy line (§4.4). Part 0 fetches, parses and normalises,
   * and holds the predictions; the next builds trips; the last updates the
   * tracker. If the fetch fails, the line's other parts are dropped.
   */
  private async part(
    step: Part,
    fetch: FetchLine,
    plan: { window: number; steps: Step[] },
    now: number,
  ): Promise<void> {
    const { line, part, of } = step;
    const id = this.net.lines[line]?.id ?? '';
    const est = this.cost(line);
    const st = this.stats;
    st.slices++;
    let entry: NonNullable<StepLog['lines']>[number];
    if (part === 0) {
      this.held.delete(line);
      const f = await fetch(id);
      st.lines++;
      st.split.push(id);
      this.counted(f, now);
      entry = { id, est, rows: 0, bytes: f.bytes, ok: f.ok };
      if (f.ok && Array.isArray(f.body)) {
        entry.rows = f.body.length;
        const preds = this.normalised(f, line);
        this.held.set(line, { f: { ...f, body: null }, rows: f.body.length, preds, trips: null });
      } else {
        this.failed([{ line, f }], plan.window);
        plan.steps = plan.steps.filter((s) => s.kind !== 'part' || s.line !== line || s === step);
      }
    } else {
      const h = this.held.get(line);
      entry = { id, est, rows: h?.rows ?? 0, bytes: h?.f.bytes ?? 0, ok: h !== undefined };
      if (h) {
        const trips = h.trips ?? buildTrips(h.preds, this.net);
        if (part < of - 1) {
          h.trips = trips;
          h.preds = [];
        } else {
          this.held.delete(line);
          this.apply([{ line, rows: h.rows }], trips, h.f.receivedAt, plan.window);
        }
      }
    }
    this.lastStep = {
      kind: 'part',
      window: plan.window,
      budget: this.budget.budget,
      part: `${String(part + 1)}/${String(of)}`,
      lines: [entry],
    };
  }

  /** A response's predictions, with its own clock offset; kept as the line's board (§11). */
  private normalised(f: Fetched, line: number): Prediction[] {
    const body = Array.isArray(f.body) ? (f.body as unknown[]) : [];
    const preds = normalise(body, clockOffset([f]), f.receivedAt, this.net, emptyDropped());
    this.boards.set(line, { at: f.receivedAt, preds });
    return preds;
  }

  /**
   * Next trains at a station by NaPTAN id (§11, station sheet), and how busy it
   * is (§13.2); null if the network has no such station.
   */
  board(id: string, now: number): Board | null {
    const station = stationOf(this.net, id);
    if (station === null) return null;
    const b = board(this.net, station, this.boards, now);
    // The complex's first stop with a value: its primary is the Tube's, where TfL
    // measures. Not a reached stop's (Barbican's is not Farringdon's).
    const { list, home } = complexes(this.net.stations);
    const own = home[station] ?? -1;
    let busy: Busy | null = null;
    for (const m of list[own]?.members ?? [station])
      if (home[m] === own) busy ??= this.crowd.busy(m, now);
    return { ...b, busy };
  }

  /** A train's journey by its id (§11, train card); null when it is not running. */
  train(id: number, now: number): TrainCard | null {
    const t = this.tracker.train(id);
    return t && trainCard(this.net, t, this.boards.get(t.line), now);
  }

  /** A response in the window's request counts. */
  private counted(f: Fetched, now: number): void {
    const st = this.stats;
    st.requests += f.tries;
    st.retries += f.tries - 1;
    if (f.cache?.toUpperCase().startsWith('HIT')) st.hits++;
    st.slowestMs = Math.max(st.slowestMs, f.receivedAt - now);
  }

  /** Lines TfL answered for, as trips: one update scoped to them. */
  private apply(
    lines: readonly { line: number; rows: number }[],
    trips: readonly Trip[],
    receivedAt: number,
    window: number,
  ): void {
    const scope = new Set(lines.map(({ line }) => line));
    const r = this.tracker.update(trips, receivedAt, scope);
    this.gone.push(...r.gone);
    if (this.heat) {
      for (const line of scope) this.heat.answered(line, receivedAt);
      this.heat.arrived(r.arrivals);
    }
    for (const a of r.arrivals)
      this.arrivedByLine.set(a.line, (this.arrivedByLine.get(a.line) ?? 0) + 1);
    const trains = new Map<number, number>();
    for (const t of r.trains)
      if (scope.has(t.line)) trains.set(t.line, (trains.get(t.line) ?? 0) + 1);
    for (const { line, rows } of lines) {
      this.stats.predictions += rows;
      const s = this.lines.get(line);
      if (s) this.lines.set(line, afterPoll(s, rows, trains.get(line) ?? 0, window));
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
    const at = { seq: window, ts: now, heat: this.levels(now, window, trains) };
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

  /**
   * Long gaps at `now` (§5.8). A line counts only if TfL answered for it this
   * window (not failed, not coasting, not backed off) and has enough trains.
   */
  private levels(
    now: number,
    window: number,
    trains: readonly { line: number }[],
  ): [number, number][] {
    if (!this.heat) return [];
    const count = new Map<number, number>();
    for (const t of trains) count.set(t.line, (count.get(t.line) ?? 0) + 1);
    const out = this.heat.levels(now, (line) => ({
      fresh: this.lines.get(line)?.ok === window,
      trains: count.get(line) ?? 0,
    }));
    const cover: Record<string, number> = {};
    this.net.lines.forEach((l, i) => {
      const c = this.heat?.coverage(i, now) ?? null;
      if (c !== null) cover[l.id] = Math.round(c * 100) / 100;
    });
    this.cover = cover;
    const heated: [number, number, number] = [0, 0, 0];
    for (const [, level] of out)
      if (level >= 1 && level <= 3) heated[level - 1] = (heated[level - 1] ?? 0) + 1;
    this.heated = heated;
    return out;
  }
}
