// Gap heat (docs/SPEC.md §5.8): per directed segment, a level 0–3 from the time
// since a train last completed it, against the timetable's headway for this
// hour. The timetable prior alone for now (the learned EWMA is Phase 2b). Pure:
// `now` is passed in, arrivals come from the tracker.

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

export class GapHeat {
  private readonly net: Network;
  private readonly hw: Headways;
  /** Last arrival at each segment's end, epoch ms (NaN: none since start). */
  private readonly last: Float64Array;
  /** When each line first answered since start, epoch ms (NaN: not yet). */
  private readonly since: Float64Array;

  constructor(net: Network, hw: Headways) {
    this.net = net;
    this.hw = hw;
    this.last = new Float64Array(net.segments.length).fill(NaN);
    this.since = new Float64Array(net.lines.length).fill(NaN);
  }

  /** A line's data arrived at `at`: gaps on it count from its first answer, never from before. */
  answered(line: number, at: number): void {
    if (Number.isNaN(this.since[line] ?? 0)) this.since[line] = at;
  }

  arrived(arrivals: readonly Arrival[]): void {
    for (const a of arrivals) {
      const prev = this.last[a.seg];
      if (prev !== undefined && !(prev >= a.at)) this.last[a.seg] = a.at;
    }
  }

  /** Non-zero levels, `[seg, level]` in segment order. */
  levels(now: number, lines: LineState): [number, number][] {
    const { day, min } = serviceTime(now);
    const hour = Math.floor(min / 60) - DAY_START_MIN / 60;
    if (hour < 0 || hour >= 24) return [];
    const tph = this.hw.tph[day];
    const first = this.hw.first[day];
    const lastPlanned = this.hw.last[day];
    const dayStart = now - min * 60_000;
    const ok = new Map<number, boolean>();
    const out: [number, number][] = [];
    this.net.segments.forEach((seg, s) => {
      const perHour = tph[s * 24 + hour] ?? 0;
      const from = first[s] ?? NaN;
      if (perHour === 0 || !(min >= from && min <= (lastPlanned[s] ?? NaN))) return;
      let live = ok.get(seg.line);
      if (live === undefined) {
        const st = lines(seg.line);
        live = st.fresh && st.trains >= MIN_TRAINS && !Number.isNaN(this.since[seg.line] ?? NaN);
        ok.set(seg.line, live);
      }
      if (!live) return;
      const arrived = this.last[s] ?? NaN;
      const start = Math.max(
        Number.isNaN(arrived) ? -Infinity : arrived,
        this.since[seg.line] ?? -Infinity,
        dayStart + from * 60_000,
      );
      const level = heatLevel(now - start, 3_600_000 / perHour);
      if (level > 0) out.push([s, level]);
    });
    return out;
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
