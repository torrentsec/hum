// The client's trains (docs/SPEC.md §11): the last tuple the server sent for
// each, and where its dot is drawn. Each frame a dot chases the server's
// trajectory, never moves backwards, glides through intermediate segments, and
// cross-fades only when its new segment is not reachable going forward.

import type { Delta, Snapshot, TrainTuple } from '@hum/engine';
import type { Tracks } from './tracks.ts';

/** Time constant of the chase, seconds. */
export const CHASE_TAU_S = 1.2;
/** A frame gap longer than this (a hidden tab coming back) snaps dots to their targets. */
export const SNAP_AFTER_S = 2;
export const FADE_IN_MS = 1_000;
export const FADE_OUT_MS = 2_000;

const FLAG_UNCERTAIN = 2;
const FLAG_STALE = 4;
/** Placed from the timetable, not a live prediction (trams, SPEC §5.6). */
const FLAG_SCHEDULED = 16;

interface Shown {
  id: number;
  line: number;
  tuple: TrainTuple;
  /** Server time the tuple's position refers to (epoch ms). */
  ts: number;
  /** Drawn position. */
  seg: number;
  f: number;
  /** Client time the dot appeared (fade in). */
  born: number;
  /** Client time it was reported gone (fade out), or null. */
  goneAt: number | null;
  /** The old position fading out after a jump. */
  ghost: { seg: number; f: number; since: number; alpha: number } | null;
}

/** Fractional position the server's trajectory gives at `serverNow` (SPEC §8's extrapolation). */
export function targetF(tuple: TrainTuple, ts: number, serverNow: number): number {
  const f0 = tuple[3] / 1000;
  const eta = tuple[4];
  if (eta <= 0) return f0;
  const dt = Math.max(0, (serverNow - ts) / 1000);
  return f0 + (1 - f0) * Math.min(1, dt / eta);
}

/** Per-frame output, reused across frames. */
export interface Frame {
  count: number;
  positions: Float32Array;
  /** Line index per dot. */
  lines: Uint16Array;
  /** 0..1 per dot. */
  alpha: Float32Array;
}

export function makeFrame(capacity: number): Frame {
  return {
    count: 0,
    positions: new Float32Array(capacity * 2),
    lines: new Uint16Array(capacity),
    alpha: new Float32Array(capacity),
  };
}

export class TrainStore {
  private readonly tracks: Tracks;
  private readonly trains = new Map<number, Shown>();
  private lastFrame: number | null = null;

  constructor(tracks: Tracks) {
    this.tracks = tracks;
  }

  get size(): number {
    return this.trains.size;
  }

  /** A full snapshot: every listed train is updated or added; the rest fade out. */
  reset(snap: Snapshot, now: number): void {
    this.replace(snap.t, snap.ts, now);
  }

  /** Every train in `tuples` (positions at server time `ts`) is updated or added; the rest fade out. */
  replace(tuples: readonly TrainTuple[], ts: number, now: number): void {
    const listed = new Set<number>();
    for (const t of tuples) {
      listed.add(t[0]);
      this.put(t, ts, now);
    }
    for (const train of this.trains.values()) {
      if (!listed.has(train.id) && train.goneAt === null) train.goneAt = now;
    }
  }

  apply(delta: Delta, now: number): void {
    for (const t of delta.t) this.put(t, delta.ts, now);
    for (const id of delta.gone) {
      const train = this.trains.get(id);
      if (train && train.goneAt === null) train.goneAt = now;
    }
  }

  private put(t: TrainTuple, ts: number, now: number): void {
    const known = this.trains.get(t[0]);
    if (known && known.goneAt === null) {
      known.tuple = t;
      known.ts = ts;
      known.line = t[1];
      return;
    }
    this.trains.set(t[0], {
      id: t[0],
      line: t[1],
      tuple: t,
      ts,
      seg: t[2],
      f: t[3] / 1000,
      born: now,
      goneAt: null,
      ghost: null,
    });
  }

  /**
   * Advances every dot to client time `now` (server time `serverNow`) and writes
   * the dots to draw into `out` from dot `start` on (the dots before it are
   * kept), growing it if needed. Returns `out` or its replacement.
   */
  frame(now: number, serverNow: number, out: Frame, start = 0): Frame {
    const dtS = this.lastFrame === null ? 0 : (now - this.lastFrame) / 1000;
    this.lastFrame = now;
    const k = dtS > SNAP_AFTER_S ? 1 : 1 - Math.exp(-dtS / CHASE_TAU_S);
    let frame = out;
    const need = start + this.trains.size * 2;
    if (frame.lines.length < need) {
      frame = makeFrame(Math.ceil(need * 1.5));
      frame.positions.set(out.positions.subarray(0, 2 * start));
      frame.lines.set(out.lines.subarray(0, start));
      frame.alpha.set(out.alpha.subarray(0, start));
    }
    let n = start;
    for (const train of this.trains.values()) {
      const fadeIn = Math.min(1, (now - train.born) / FADE_IN_MS);
      let alpha = fadeIn * flagAlpha(train.tuple[6]);
      if (train.goneAt !== null) {
        const left = 1 - (now - train.goneAt) / FADE_OUT_MS;
        if (left <= 0) {
          this.trains.delete(train.id);
          continue;
        }
        alpha *= left;
      } else {
        this.chase(train, serverNow, k, now);
      }
      if (train.ghost) {
        const ghostAlpha = train.ghost.alpha * (1 - (now - train.ghost.since) / FADE_IN_MS);
        if (ghostAlpha <= 0) train.ghost = null;
        else
          n = emit(frame, n, this.tracks, train.ghost.seg, train.ghost.f, train.line, ghostAlpha);
      }
      n = emit(frame, n, this.tracks, train.seg, train.f, train.line, alpha);
    }
    frame.count = n;
    return frame;
  }

  private chase(train: Shown, serverNow: number, k: number, now: number): void {
    const targetSeg = train.tuple[2];
    const targetF0 = targetF(train.tuple, train.ts, serverNow);
    if (train.seg === targetSeg) {
      // Never backwards: a target behind the dot means the dot waits.
      if (targetF0 > train.f) train.f += (targetF0 - train.f) * k;
      return;
    }
    const path = this.tracks.forwardPath(train.seg, targetSeg);
    if (path === null) {
      // Not reachable going forward (a reversal or a re-placement): cross-fade.
      const alpha = Math.min(1, (now - train.born) / FADE_IN_MS) * flagAlpha(train.tuple[6]);
      train.ghost = { seg: train.seg, f: train.f, since: now, alpha };
      train.seg = targetSeg;
      train.f = targetF0;
      train.born = now;
      return;
    }
    // Glide along the path: cover a share k of the remaining distance.
    const len = this.tracks.length;
    let remaining = (1 - train.f) * (len[train.seg] ?? 1) + targetF0 * (len[targetSeg] ?? 1);
    for (let i = 1; i < path.length - 1; i++) remaining += len[path[i] ?? 0] ?? 1;
    let move = remaining * k;
    let i = 0;
    while (move > 0 && i < path.length - 1) {
      const segLen = len[train.seg] ?? 1;
      const rest = (1 - train.f) * segLen;
      if (move < rest) {
        train.f += move / segLen;
        return;
      }
      move -= rest;
      i++;
      train.seg = path[i] ?? targetSeg;
      train.f = 0;
    }
    if (train.seg === targetSeg)
      train.f = Math.min(targetF0, train.f + move / (len[targetSeg] ?? 1));
  }
}

function flagAlpha(flags: number): number {
  if (flags & FLAG_STALE) return 0.35;
  if (flags & FLAG_SCHEDULED) return 0.55;
  if (flags & FLAG_UNCERTAIN) return 0.6;
  return 1;
}

function emit(
  frame: Frame,
  n: number,
  tracks: Tracks,
  seg: number,
  f: number,
  line: number,
  alpha: number,
): number {
  tracks.pointAt(seg, f, frame.positions, 2 * n);
  frame.lines[n] = line;
  frame.alpha[n] = alpha;
  return n + 1;
}
