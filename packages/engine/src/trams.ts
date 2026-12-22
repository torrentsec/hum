// Trams from the timetable (docs/SPEC.md §5.6): the live feed lists no tram
// predictions, so each tram is placed where its scheduled journey puts it at
// `now`, linearly between stops, and flagged "scheduled". Pure: `now` is passed in.

import type { DayType, NetworkFile, TramFile } from '@hum/geo';
import { FLAG_DWELL } from './tracker.ts';
import type { TrainTuple } from './wire.ts';

export const FLAG_SCHEDULED = 16;
/** A tram stays at its last stop this long, then goes. */
const HOLD_MIN = 1;

export interface TramTimetable {
  line: number;
  routes: { mins: readonly number[]; segs: readonly number[]; total: number }[];
  days: Readonly<Record<DayType, readonly number[]>>;
}

/**
 * The timetable over this network build, or null when it was built for
 * another one (its station indexes would point at the wrong stations).
 */
export function loadTrams(file: TramFile, net: NetworkFile): TramTimetable | null {
  const line = net.lines.findIndex((l) => l.id === 'tram');
  // The file is fetched at run time: its version is checked, whatever its type says.
  if ((file as { v: unknown }).v !== 1 || file.net !== net.hash || line < 0) return null;
  const segOf = new Map<string, number>();
  net.segments.forEach((s, i) => {
    if (s.line === line) segOf.set(`${String(s.from)}>${String(s.to)}`, i);
  });
  const routes: TramTimetable['routes'] = [];
  for (const r of file.routes) {
    const segs: number[] = [];
    for (let k = 0; k + 1 < r.stops.length; k++) {
      const seg = segOf.get(`${String(r.stops[k])}>${String(r.stops[k + 1])}`);
      if (seg === undefined) return null;
      segs.push(seg);
    }
    routes.push({ mins: r.mins, segs, total: r.mins[r.mins.length - 1] ?? 0 });
  }
  return { line, routes, days: file.days };
}

/** Local time in London at `now`: the date, the weekday (0 = Sunday) and minutes since midnight. */
export interface LondonTime {
  y: number;
  m: number;
  d: number;
  weekday: number;
  min: number;
}

const london = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
  hourCycle: 'h23',
});

export function londonTime(now: number): LondonTime {
  const part: Record<string, number> = {};
  for (const p of london.formatToParts(now)) part[p.type] = Number(p.value);
  const y = part['year'] ?? 1970;
  const m = part['month'] ?? 1;
  const d = part['day'] ?? 1;
  const min =
    (part['hour'] ?? 0) * 60 +
    (part['minute'] ?? 0) +
    (part['second'] ?? 0) / 60 +
    (((now % 1000) + 1000) % 1000) / 60_000;
  return { y, m, d, weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay(), min };
}

function dayType(weekday: number): DayType {
  return weekday === 0 ? 'sunday' : weekday === 6 ? 'saturday' : 'weekday';
}

/**
 * Every tram the timetable has running at `now`, as wire tuples (§8) flagged
 * scheduled: a departure counts on its own service day, so one after midnight
 * (minute 1440 and over) belongs to the day before. Ids are stable for a
 * journey and unique across two service days.
 */
export function scheduledTrams(tt: TramTimetable, now: number): TrainTuple[] {
  const out: TrainTuple[] = [];
  departures(tt, now, (dep, r, min, id) => {
    if (min < dep || min > dep + r.total + HOLD_MIN) return;
    const t = place(r, min - dep);
    if (t) out.push([id, tt.line, t.seg, t.f, t.eta, 0, FLAG_SCHEDULED | t.flags, -1]);
  });
  return out;
}

/** A scheduled tram calling at a stop: where it is going and when it is due, epoch ms. */
export interface TramCall {
  dest: number;
  at: number;
}

/**
 * The scheduled trams calling at `station` from half a minute ago to
 * `horizonMs` ahead, soonest first (the station sheet, §11). A journey's last
 * stop is not a call: it ends there.
 */
export function tramsAt(
  tt: TramTimetable,
  segments: readonly { from: number; to: number }[],
  station: number,
  now: number,
  horizonMs = 30 * 60_000,
): TramCall[] {
  const out: TramCall[] = [];
  departures(tt, now, (dep, r, min) => {
    const last = r.segs.length - 1;
    const dest = segments[r.segs[last] ?? -1]?.to;
    if (dest === undefined || min > dep + r.total) return;
    for (let k = 0; k <= last; k++) {
      if (segments[r.segs[k] ?? -1]?.from !== station) continue;
      const at = now + (dep + (r.mins[k] ?? 0) - min) * 60_000;
      if (at >= now - 30_000 && at <= now + horizonMs) out.push({ dest, at });
    }
  });
  return out.sort((a, b) => a.at - b.at);
}

/** The rest of a scheduled tram's journey (the train card, §11). */
export interface TramJourney {
  dest: number;
  /** Stops still ahead (or just reached), in order; `at` in epoch ms. */
  stops: { station: number; at: number }[];
}

/** The journey of the tram `scheduledTrams` gave this id, or null when it is not running. */
export function tramJourney(
  tt: TramTimetable,
  segments: readonly { from: number; to: number }[],
  id: number,
  now: number,
): TramJourney | null {
  let out: TramJourney | null = null;
  departures(tt, now, (dep, r, min, journey) => {
    if (journey !== id || min < dep || min > dep + r.total + HOLD_MIN) return;
    const stops: TramJourney['stops'] = [];
    let dest = -1;
    r.segs.forEach((seg, k) => {
      dest = segments[seg]?.to ?? -1;
      const at = now + (dep + (r.mins[k + 1] ?? 0) - min) * 60_000;
      if (at >= now - 30_000) stops.push({ station: dest, at });
    });
    if (dest >= 0) out = { dest, stops };
  });
  return out;
}

/**
 * Every departure of yesterday's and today's service days: its time (minutes
 * after its day's midnight), route, `now` in that day's minutes, and an id
 * stable for the journey and unique across the two days.
 */
function departures(
  tt: TramTimetable,
  now: number,
  fn: (dep: number, r: TramTimetable['routes'][number], min: number, id: number) => void,
): void {
  const today = londonTime(now);
  for (const back of [1, 0]) {
    const day = new Date(Date.UTC(today.y, today.m - 1, today.d - back));
    // No service on Christmas Day.
    if (day.getUTCMonth() === 11 && day.getUTCDate() === 25) continue;
    const min = today.min + back * 1440;
    const dayNo = Math.floor(day.getTime() / 86_400_000);
    const list = tt.days[dayType(day.getUTCDay())];
    for (let i = 0; i + 1 < list.length; i += 2) {
      const r = tt.routes[list[i + 1] ?? -1];
      if (r) fn(list[i] ?? 0, r, min, (dayNo % 2) * 1_000_000 + i / 2 + 1);
    }
  }
}

/** Where a journey is `e` minutes after it left: segment, fraction × 1000, seconds to the segment's end. */
function place(
  r: TramTimetable['routes'][number],
  e: number,
): { seg: number; f: number; eta: number; flags: number } | null {
  const last = r.segs.length - 1;
  if (last < 0) return null;
  if (e >= r.total) return { seg: r.segs[last] ?? -1, f: 1000, eta: -1, flags: FLAG_DWELL };
  let k = 0;
  while (k < last && (r.mins[k + 1] ?? 0) <= e) k++;
  const from = r.mins[k] ?? 0;
  const to = r.mins[k + 1] ?? from;
  const span = to - from;
  const f = span > 0 ? Math.min(1, Math.max(0, (e - from) / span)) : 1;
  return {
    seg: r.segs[k] ?? -1,
    f: Math.round(f * 1000),
    eta: Math.max(0, Math.round((to - e) * 60)),
    flags: 0,
  };
}
