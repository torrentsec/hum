// Gap heat (docs/SPEC.md §5.8): per directed segment, a level 0–3 from the time
// since a train last completed it, against the timetable's headway for this
// hour, stretched by how much of the line's planned service was seen in the last
// hour (line calibration), and only on segments the feed is seen to cover
// (segment guard). The learned per-segment EWMA is Phase 2b. Pure: `now` is
// passed in, arrivals come from the tracker.

import type { HeadwayDay, HeadwayFile } from '@hum/geo';
import type { Network } from './network.ts';
import { londonTime } from './trams.ts';
import type { Arrival } from './tracker.ts';

/** The timetable's trains per hour and service span, per day type, decoded. */
export interface Headways {
  /** Trains completing each segment per hour: [seg × 24 + hour], hour 0 = 04:00. */
  tph: Record<HeadwayDay, Uint8Array>;
  /** First and last timetabled arrival per segment, minutes after the service day's 00:00 (NaN: none). */
  first: Record<HeadwayDay, Float64Array>;
  last: Record<HeadwayDay, Float64Array>;
}

const DAYS: readonly HeadwayDay[] = ['monThu', 'fri', 'sat', 'sun'];
/** The service day starts at 04:00 London time. */
const DAY_START_MIN = 240;

/** Level k needs the gap to be at least `ratio` × expected and `excessMin` minutes over it. */
export const HEAT_STEPS: readonly { ratio: number; excessMin: number }[] = [
  { ratio: 1.5, excessMin: 2 },
  { ratio: 2, excessMin: 4 },
  { ratio: 3, excessMin: 8 },
];
/** A line with fewer trains than this on it gets no heat (§5.8). */
export const MIN_TRAINS = 3;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard base64 → bytes (the engine runs without `atob`: no DOM or Node globals). */
export function bytes(b64: string): Uint8Array {
  const clean = b64.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (const ch of clean) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new Error('base64: bad character');
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

/** Decodes a headways file built for this network; null if it was built for another one. */
export function loadHeadways(file: HeadwayFile, net: Network): Headways | null {
  if ((file as { v: unknown }).v !== 1 || file.net !== net.hash) return null;
  const n = net.segments.length;
  const out = { tph: {}, first: {}, last: {} } as Headways;
  for (const day of DAYS) {
    const d = file.days[day];
    const tph = bytes(d.tph);
    if (tph.length !== n * 24) return null;
    const first = new Float64Array(n).fill(NaN);
    const last = new Float64Array(n).fill(NaN);
    for (let i = 0; i + 2 < d.span.length; i += 3) {
      const s = d.span[i] ?? -1;
      if (s < 0 || s >= n) continue;
      first[s] = d.span[i + 1] ?? NaN;
      last[s] = d.span[i + 2] ?? NaN;
    }
    out.tph[day] = tph;
    out.first[day] = first;
    out.last[day] = last;
  }
  return out;
}

/**
 * The service day's type and the minutes since its 00:00 in London: before
 * 04:00 belongs to the day before (minute 1440 and over), as in the timetable.
 */
export function serviceTime(now: number): { day: HeadwayDay; min: number } {
  const t = londonTime(now - DAY_START_MIN * 60_000);
  const day: HeadwayDay =
    t.weekday === 0 ? 'sun' : t.weekday === 6 ? 'sat' : t.weekday === 5 ? 'fri' : 'monThu';
  return { day, min: t.min + DAY_START_MIN };
}

/** Whether a line's data is fresh this window, and how many trains it has. */
export type LineState = (line: number) => { fresh: boolean; trains: number };

/** Coverage (§5.8, line calibration): arrivals seen against planned, over this long. */
const COVER_WINDOW_MS = 60 * 60_000;
const COVER_BUCKET_MS = 5 * 60_000;
const COVER_BUCKETS = COVER_WINDOW_MS / COVER_BUCKET_MS;
/** Planned arrivals a line needs in the window before its coverage counts. */
const MIN_PLANNED = 10;
/** Below this coverage a line shows no heat: too little is seen to tell. */
export const MIN_COVERAGE = 0.4;
/** The longest step between two `levels` calls counted as planned time (a stalled loop adds nothing). */
const MAX_STEP_MS = 60_000;
/** Segment guard (§5.8): each segment's seen and planned counts decay with this time constant. */
const SEG_TAU_MS = 3 * 3_600_000;
/** Planned arrivals (decayed) a segment needs before it may glow. */
export const MIN_SEG_PLANNED = 4;

export class GapHeat {
  private readonly net: Network;
  private readonly hw: Headways;
  /** Last arrival at each segment's end, epoch ms (NaN: none since start). */
  private readonly last: Float64Array;
  /** When each line first answered since start, epoch ms (NaN: not yet). */
  private readonly since: Float64Array;
  /** Per bucket and line, arrivals seen and planned; `bucket` holds each slot's bucket number. */
  private readonly seen: Float64Array;
  private readonly planned: Float64Array;
  private readonly bucket: Float64Array;
  /** Per segment, arrivals seen and planned, decayed with `SEG_TAU_MS` (segment guard). */
  private readonly segSeen: Float64Array;
  private readonly segPlanned: Float64Array;
  private readonly guard: boolean;
  private lastLevels = NaN;

  /** `guard: false` turns the segment guard off (tests that look at plain gaps). */
  constructor(net: Network, hw: Headways, guard = true) {
    this.net = net;
    this.hw = hw;
    this.guard = guard;
    this.last = new Float64Array(net.segments.length).fill(NaN);
    this.since = new Float64Array(net.lines.length).fill(NaN);
    this.seen = new Float64Array(COVER_BUCKETS * net.lines.length);
    this.planned = new Float64Array(COVER_BUCKETS * net.lines.length);
    this.bucket = new Float64Array(COVER_BUCKETS).fill(-1);
    this.segSeen = new Float64Array(net.segments.length);
    this.segPlanned = new Float64Array(net.segments.length);
  }

  /** A line's data arrived at `at`: gaps on it count from its first answer, never from before. */
  answered(line: number, at: number): void {
    if (Number.isNaN(this.since[line] ?? 0)) this.since[line] = at;
  }

  arrived(arrivals: readonly Arrival[]): void {
    for (const a of arrivals) {
      const prev = this.last[a.seg];
      if (prev !== undefined && !(prev >= a.at)) this.last[a.seg] = a.at;
      if (a.seg < this.segSeen.length) this.segSeen[a.seg] = (this.segSeen[a.seg] ?? 0) + 1;
      const slot = this.slot(a.at);
      if (slot < 0) continue;
      const i = slot * this.net.lines.length + a.line;
      this.seen[i] = (this.seen[i] ?? 0) + 1;
    }
  }

  /**
   * Arrivals seen over planned for `line` in the last hour (§5.8), or null
   * while fewer than `MIN_PLANNED` were planned.
   */
  coverage(line: number, now: number): number | null {
    const nLines = this.net.lines.length;
    const current = Math.floor(now / COVER_BUCKET_MS);
    let seen = 0;
    let planned = 0;
    for (let b = 0; b < COVER_BUCKETS; b++) {
      const id = this.bucket[b] ?? -1;
      if (id < 0 || id > current || current - id >= COVER_BUCKETS) continue;
      seen += this.seen[b * nLines + line] ?? 0;
      planned += this.planned[b * nLines + line] ?? 0;
    }
    return planned >= MIN_PLANNED ? seen / planned : null;
  }

  /**
   * Whether the feed is seen to cover segment `s` (§5.8, segment guard): at
   * least `MIN_SEG_PLANNED` planned and `MIN_COVERAGE` of them seen, decayed.
   */
  observed(s: number): boolean {
    if (!this.guard) return true;
    const planned = this.segPlanned[s] ?? 0;
    return planned >= MIN_SEG_PLANNED && (this.segSeen[s] ?? 0) >= MIN_COVERAGE * planned;
  }

  /** Segments with enough planned but too little seen: the feed's blind spots. */
  blind(): number[] {
    const out: number[] = [];
    for (let s = 0; s < this.segPlanned.length; s++)
      if ((this.segPlanned[s] ?? 0) >= MIN_SEG_PLANNED && !this.observed(s)) out.push(s);
    return out;
  }

  /** Non-zero levels, `[seg, level]` in segment order. */
  levels(now: number, lines: LineState): [number, number][] {
    const step = Number.isNaN(this.lastLevels)
      ? 0
      : Math.min(MAX_STEP_MS, Math.max(0, now - this.lastLevels));
    this.lastLevels = now;
    const { day, min } = serviceTime(now);
    const hour = Math.floor(min / 60) - DAY_START_MIN / 60;
    if (hour < 0 || hour >= 24) return [];
    const tph = this.hw.tph[day];
    const first = this.hw.first[day];
    const lastPlanned = this.hw.last[day];
    const dayStart = now - min * 60_000;
    const state = this.net.lines.map((_, l) => lines(l));
    const inSpan = (s: number): number => {
      const perHour = tph[s * 24 + hour] ?? 0;
      const ok = min >= (first[s] ?? NaN) && min <= (lastPlanned[s] ?? NaN);
      return ok ? perHour : 0;
    };

    // Planned arrivals since the last call, on lines TfL answered for.
    const slot = this.slot(now);
    if (step > 0) {
      const nLines = this.net.lines.length;
      const decay = Math.exp(-step / SEG_TAU_MS);
      this.net.segments.forEach((seg, s) => {
        this.segSeen[s] = (this.segSeen[s] ?? 0) * decay;
        this.segPlanned[s] = (this.segPlanned[s] ?? 0) * decay;
        if (!state[seg.line]?.fresh || Number.isNaN(this.since[seg.line] ?? NaN)) return;
        const add = (inSpan(s) * step) / 3_600_000;
        this.segPlanned[s] = (this.segPlanned[s] ?? 0) + add;
        if (slot < 0) return;
        const i = slot * nLines + seg.line;
        this.planned[i] = (this.planned[i] ?? 0) + add;
      });
    }

    // Per line: whether it may glow, and how far to stretch its expected gaps.
    const scale = state.map((st, l) => {
      if (!st.fresh || st.trains < MIN_TRAINS || Number.isNaN(this.since[l] ?? NaN)) return 0;
      const c = this.coverage(l, now);
      if (c === null || c >= 1) return 1;
      return c < MIN_COVERAGE ? 0 : c;
    });

    const out: [number, number][] = [];
    this.net.segments.forEach((seg, s) => {
      const c = scale[seg.line] ?? 0;
      const perHour = inSpan(s);
      if (c === 0 || perHour === 0 || !this.observed(s)) return;
      const arrived = this.last[s] ?? NaN;
      const start = Math.max(
        Number.isNaN(arrived) ? -Infinity : arrived,
        this.since[seg.line] ?? -Infinity,
        dayStart + (first[s] ?? 0) * 60_000,
      );
      const level = heatLevel(now - start, 3_600_000 / perHour / c);
      if (level > 0) out.push([s, level]);
    });
    return out;
  }

  /** The coverage slot for time `t`, reset when it last held an older bucket; -1 if too old. */
  private slot(t: number): number {
    const id = Math.floor(t / COVER_BUCKET_MS);
    const b = id % COVER_BUCKETS;
    const held = this.bucket[b] ?? -1;
    if (held === id) return b;
    if (held > id) return -1;
    this.bucket[b] = id;
    const nLines = this.net.lines.length;
    this.seen.fill(0, b * nLines, (b + 1) * nLines);
    this.planned.fill(0, b * nLines, (b + 1) * nLines);
    return b;
  }
}

/** The level for a gap against the expected headway, both in ms (NaN start: no gap yet). */
export function heatLevel(gapMs: number, expectedMs: number): number {
  let level = 0;
  for (const step of HEAT_STEPS) {
    if (gapMs >= step.ratio * expectedMs && gapMs - expectedMs >= step.excessMin * 60_000) level++;
    else break;
  }
  return level;
}
