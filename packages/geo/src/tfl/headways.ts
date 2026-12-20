// Timetabled trains per hour on every directed segment (docs/SPEC.md §5.8):
// the expected headway behind gap heat. Each known journey of
// /Line/{id}/Timetable/{start} is run along its station intervals and counted
// on every segment it completes, per day type and London hour. Journeys that
// another start's timetable already lists (through trains) are dropped.

/** apps/web/public/geo/headways.v1.json */
export interface HeadwayFile {
  v: 1;
  /** The network build whose segment indexes this uses. */
  net: string;
  /** When the timetables were fetched (YYYY-MM-DD). */
  date: string;
  /** Hash of the raw answers. */
  ver: string;
  days: Record<HeadwayDay, HeadwayDayData>;
}

export interface HeadwayDayData {
  /**
   * Base64 of a Uint8Array, segments × 24: trains completing each segment per
   * hour, hour 0 = 04:00–04:59 London time … 23 = 03:00–03:59 the next morning.
   */
  tph: string;
  /**
   * Flat [segment, first, last, …]: the first and last timetabled arrival at
   * the segment's end, in minutes after 00:00 of the service day (1440 and over:
   * after midnight). Segments no journey completes are left out.
   */
  span: number[];
}

export type HeadwayDay = 'monThu' | 'fri' | 'sat' | 'sun';
export const HEADWAY_DAYS: readonly HeadwayDay[] = ['monThu', 'fri', 'sat', 'sun'];

/** Service day starts at 04:00: earlier journeys belong to the night before (not counted). */
export const DAY_START_MIN = 240;

/** Schedule names as TfL lists them (✅ 2026-12-20, tube and DLR). */
export function dayTypesOf(name: string): HeadwayDay[] | null {
  const n = name.toLowerCase();
  if (n.startsWith('monday - thursday') || n === 'mondays') return ['monThu'];
  if (n.startsWith('monday - friday') || n.startsWith('monday to friday')) return ['monThu', 'fri'];
  if (n === 'friday' || n === 'fridays') return ['fri'];
  if (n.startsWith('saturday')) return ['sat'];
  if (n.startsWith('sunday')) return ['sun'];
  return null;
}

/** Two journeys at the same stop within this many minutes are the same train. */
const SAME_TRAIN_MIN = 1;
/**
 * How long a train back at the stop it started from may wait there before it
 * goes on: the Circle line at Edgware Road, 0–7 min on weekdays (timetables of
 * 2026-12-20; its round-the-loop journey's later times leave the wait out).
 */
const LAYOVER_MIN = 8;
/** A timetable may skip stations (fast trains): the path between two stops is found up to this many segments. */
const MAX_SKIP = 8;
/** …and its run time must be at most twice the timetable's minutes, or this many seconds. */
const MIN_DETOUR_S = 180;

interface Answer {
  lineId?: string;
  timetable?: {
    departureStopId?: string;
    routes?: {
      stationIntervals?: {
        id?: string | number;
        intervals?: { stopId?: string; timeToArrival?: number }[];
      }[];
      schedules?: {
        name?: string;
        knownJourneys?: { hour?: string | number; minute?: string | number; intervalId?: number }[];
      }[];
    }[];
  };
}

export interface HeadwayNet {
  /** Line id → index. */
  lines: ReadonlyMap<string, number>;
  /** Station id → index. */
  stations: ReadonlyMap<string, number>;
  segments: readonly { line: number; from: number; to: number; runS: number }[];
}

export interface HeadwayReport {
  /** Journeys listed per day type, and of those dropped as another start's through trains. */
  listed: Record<HeadwayDay, number>;
  dropped: Record<HeadwayDay, number>;
  unknownDays: string[];
  unknownStops: string[];
  /** Consecutive stops with no path between them on the line (`line:from>to`). */
  noPath: string[];
  /** Segments with at least one timetabled train, per day type. */
  segments: Record<HeadwayDay, number>;
}

interface Journey {
  line: number;
  start: number;
  dep: number;
  /** Stations and minutes from the start. */
  stops: number[];
  mins: number[];
}

const empty = (): Record<HeadwayDay, number> => ({ monThu: 0, fri: 0, sat: 0, sun: 0 });

/** The day data of a HeadwayFile (without its header), and what was dropped or unmatched. */
export function buildHeadways(
  answers: readonly unknown[],
  net: HeadwayNet,
): { days: Record<HeadwayDay, HeadwayDayData>; report: HeadwayReport } {
  const report: HeadwayReport = {
    listed: empty(),
    dropped: empty(),
    unknownDays: [],
    unknownStops: [],
    noPath: [],
    segments: empty(),
  };
  const unknownDays = new Set<string>();
  const unknownStops = new Set<string>();
  const byDay: Record<HeadwayDay, Journey[]> = { monThu: [], fri: [], sat: [], sun: [] };

  for (const raw of answers) {
    const a = raw as Answer;
    const tt = a.timetable;
    const line = net.lines.get(a.lineId ?? '');
    const from = tt?.departureStopId;
    if (!tt || line === undefined || from === undefined) continue;
    for (const r of tt.routes ?? []) {
      const sets = new Map<string, { stops: number[]; mins: number[] }>();
      for (const set of r.stationIntervals ?? []) {
        const ids = [from, ...(set.intervals ?? []).map((i) => i.stopId ?? '')];
        const stops = ids.map((id) => net.stations.get(id) ?? -1);
        const bad = ids.filter((_, k) => stops[k] === -1);
        if (bad.length > 0) {
          for (const id of bad) unknownStops.add(id);
          continue;
        }
        const mins = [0, ...(set.intervals ?? []).map((i) => i.timeToArrival ?? NaN)];
        sets.set(String(set.id), { stops, mins });
      }
      for (const s of r.schedules ?? []) {
        const days = dayTypesOf(s.name ?? '');
        if (!days) {
          unknownDays.add(s.name ?? '');
          continue;
        }
        for (const j of s.knownJourneys ?? []) {
          const set = sets.get(String(j.intervalId));
          const dep = Number(j.hour) * 60 + Number(j.minute);
          if (!set || !Number.isFinite(dep) || dep < DAY_START_MIN) continue;
          for (const day of days) byDay[day].push({ line, start: set.stops[0] ?? -1, dep, ...set });
        }
      }
    }
  }

  // Segments by line and station pair, and each segment's successors, for paths over skipped stations.
  const pair = new Map<string, number>();
  const outOf = new Map<string, number[]>();
  net.segments.forEach((s, i) => {
    pair.set(`${String(s.line)}:${String(s.from)}>${String(s.to)}`, i);
    const k = `${String(s.line)}:${String(s.from)}`;
    outOf.set(k, [...(outOf.get(k) ?? []), i]);
  });
  const paths = new Map<string, number[] | null>();
  const pathOf = (line: number, a: number, b: number): number[] | null => {
    const key = `${String(line)}:${String(a)}>${String(b)}`;
    const known = paths.get(key);
    if (known !== undefined) return known;
    let found: number[] | null = null;
    const direct = pair.get(key);
    if (direct !== undefined) found = [direct];
    else {
      // Breadth first over the line's segments, never straight back.
      let frontier: { at: number; back: number; path: number[] }[] = [
        { at: a, back: -1, path: [] },
      ];
      for (let hop = 0; hop < MAX_SKIP && !found; hop++) {
        const next: typeof frontier = [];
        for (const f of frontier) {
          for (const s of outOf.get(`${String(line)}:${String(f.at)}`) ?? []) {
            const seg = net.segments[s];
            if (!seg || seg.to === f.back) continue;
            const p = [...f.path, s];
            if (seg.to === b) {
              found = p;
              break;
            }
            next.push({ at: seg.to, back: f.at, path: p });
          }
          if (found) break;
        }
        frontier = next;
      }
    }
    paths.set(key, found);
    return found;
  };

  const n = net.segments.length;
  const days = {} as Record<HeadwayDay, HeadwayDayData>;
  const noPath = new Set<string>();
  for (const day of HEADWAY_DAYS) {
    const all = byDay[day];
    report.listed[day] = all.length;
    const kept = dedupe(all);
    report.dropped[day] = all.length - kept.length;
    const tph = new Uint8Array(n * 24);
    const first = new Float64Array(n).fill(Infinity);
    const last = new Float64Array(n).fill(-Infinity);
    for (const j of kept) {
      for (let k = 0; k + 1 < j.stops.length; k++) {
        const a = j.stops[k] ?? -1;
        const b = j.stops[k + 1] ?? -1;
        const ta = j.dep + (j.mins[k] ?? NaN);
        const tb = j.dep + (j.mins[k + 1] ?? NaN);
        // The same station twice in a row is two of its platforms, not a journey.
        if (a === b || !(tb >= ta)) continue;
        const path = pathOf(j.line, a, b);
        const run = (path ?? []).reduce((sum, s) => sum + (net.segments[s]?.runS ?? 0), 0);
        // A path over skipped stations must fit the timetable's time, so a loop is never taken.
        if (!path || (path.length > 1 && run > Math.max(MIN_DETOUR_S, 2 * (tb - ta) * 60))) {
          noPath.add(`${String(j.line)}:${String(a)}>${String(b)}`);
          continue;
        }
        // Arrival at each segment's end, by its share of the run time.
        let done = 0;
        for (const s of path) {
          done += net.segments[s]?.runS ?? 0;
          const t = run > 0 ? ta + ((tb - ta) * done) / run : tb;
          const hour = Math.floor(t / 60) - DAY_START_MIN / 60;
          if (hour < 0 || hour >= 24) continue;
          const cell = s * 24 + hour;
          tph[cell] = Math.min(255, (tph[cell] ?? 0) + 1);
          first[s] = Math.min(first[s] ?? Infinity, t);
          last[s] = Math.max(last[s] ?? -Infinity, t);
        }
      }
    }
    const span: number[] = [];
    for (let s = 0; s < n; s++) {
      const f = first[s] ?? Infinity;
      if (Number.isFinite(f)) span.push(s, Math.round(f), Math.round(last[s] ?? f));
    }
    report.segments[day] = span.length / 3;
    days[day] = { tph: toBase64(tph), span };
  }
  report.unknownDays = [...unknownDays].sort();
  report.unknownStops = [...unknownStops].sort();
  report.noPath = [...noPath].sort();
  return { days, report };
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Bytes → standard base64. Plain code, so readers of this module's types need no Node globals. */
export function toBase64(data: Uint8Array): string {
  let out = '';
  for (let i = 0; i < data.length; i += 3) {
    const a = data[i] ?? 0;
    const b = data[i + 1] ?? 0;
    const c = data[i + 2] ?? 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63] ?? '';
    out += B64[(n >> 12) & 63] ?? '';
    out += i + 1 < data.length ? (B64[(n >> 6) & 63] ?? '') : '=';
    out += i + 2 < data.length ? (B64[n & 63] ?? '') : '=';
  }
  return out;
}

/**
 * Drops journeys that lie within another one from a different start: it passes
 * the first's start when that leaves, and its last stop when that gets there
 * (±1 min). Exact repeats keep one copy. And drops each listing of a train
 * going on from the stop it started from (`goingOn`).
 */
function dedupe(all: readonly Journey[]): Journey[] {
  // Where each journey is at each of its stops (after its first), by line and station.
  const at = new Map<string, { j: number; k: number; t: number }[]>();
  all.forEach((j, idx) => {
    for (let k = 1; k < j.stops.length; k++) {
      const key = `${String(j.line)}:${String(j.stops[k])}`;
      const list = at.get(key) ?? [];
      list.push({ j: idx, k, t: j.dep + (j.mins[k] ?? NaN) });
      at.set(key, list);
    }
  });
  const again = goingOn(all);
  const seen = new Set<string>();
  return all.filter((a, self) => {
    if (again.has(self)) return false;
    const id = `${String(a.line)}|${String(a.dep)}|${a.stops.join(',')}|${a.mins.join(',')}`;
    if (seen.has(id)) return false;
    seen.add(id);
    const lastStop = a.stops[a.stops.length - 1];
    const end = a.dep + (a.mins[a.mins.length - 1] ?? 0);
    for (const c of at.get(`${String(a.line)}:${String(a.start)}`) ?? []) {
      const b = all[c.j];
      if (!b || b.start === a.start || Math.abs(c.t - a.dep) > SAME_TRAIN_MIN) continue;
      for (let q = c.k + 1; q < b.stops.length; q++) {
        if (b.stops[q] === lastStop && Math.abs(b.dep + (b.mins[q] ?? NaN) - end) <= SAME_TRAIN_MIN)
          return false;
      }
    }
    return true;
  });
}

/**
 * A train that comes back to the stop it started from and goes on is listed
 * twice from there: the Circle line leaves Edgware Road, runs round the loop,
 * and leaves Edgware Road again for Hammersmith. For each such return, the one
 * listing from that stop that leaves nearest to it (up to `LAYOVER_MIN` later)
 * and ends at a stop the train goes on to: the indexes to drop.
 */
function goingOn(all: readonly Journey[]): Set<number> {
  const from = new Map<string, number[]>();
  all.forEach((j, i) => {
    const key = `${String(j.line)}:${String(j.start)}`;
    from.set(key, [...(from.get(key) ?? []), i]);
  });
  const drop = new Set<number>();
  all.forEach((b, bi) => {
    for (let k = 1; k < b.stops.length; k++) {
      if (b.stops[k] !== b.start) continue;
      const back = b.dep + (b.mins[k] ?? NaN);
      const onward = new Set(b.stops.slice(k + 1));
      let best = -1;
      let bestGap = Infinity;
      for (const ai of from.get(`${String(b.line)}:${String(b.start)}`) ?? []) {
        const a = all[ai];
        if (!a || ai === bi || drop.has(ai)) continue;
        const gap = a.dep - back;
        if (gap < -SAME_TRAIN_MIN || gap > LAYOVER_MIN) continue;
        if (!onward.has(a.stops[a.stops.length - 1] ?? -1)) continue;
        if (Math.abs(gap) < bestGap) [best, bestGap] = [ai, Math.abs(gap)];
      }
      if (best >= 0) drop.add(best);
    }
  });
  return drop;
}
