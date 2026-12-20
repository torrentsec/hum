// The tram timetable (docs/SPEC.md §5.6): the answers of
// /Line/tram/Timetable/{stop} from each stop where a tram pattern starts, as
// journeys over the network's stations. A stop's timetable also lists trams
// that only pass it, so a journey that lies within another one is dropped.

/** apps/web/public/geo/trams.v1.json */
export interface TramFile {
  v: 1;
  /** The network build whose station indexes the routes use. */
  net: string;
  /** When the timetables were fetched (YYYY-MM-DD). */
  date: string;
  /** Hash of the raw answers. */
  ver: string;
  /** Runs of stations, with the minutes from the first to each. */
  routes: { stops: number[]; mins: number[] }[];
  /**
   * Departures per day type, sorted: flat pairs of [local minute after
   * midnight (1440 and over: after the next midnight), route index].
   */
  days: Record<DayType, number[]>;
}

export type DayType = 'weekday' | 'saturday' | 'sunday';

const DAY_TYPES: Readonly<Record<string, DayType>> = {
  'Monday to Friday': 'weekday',
  Saturday: 'saturday',
  Sunday: 'sunday',
};

/** Two journeys at the same stop within this many minutes are the same tram. */
const SAME_TRAM_MIN = 1;

interface Answer {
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

export interface TramInputs {
  /** Raw timetable answers. */
  answers: readonly unknown[];
  /** NaPTAN id → station index, for the tram's stations. */
  stops: ReadonlyMap<string, number>;
  /** Whether the network has the tram segment from → to (station indexes). */
  segment: (from: number, to: number) => boolean;
}

export interface TramReport {
  /** Journeys per day type before dropping trams that only pass their first stop. */
  listed: Record<DayType, number>;
  /** Of those, dropped. */
  dropped: Record<DayType, number>;
  /** Schedule names that are not a known day type (ignored). */
  unknownDays: string[];
}

interface Journey {
  dep: number;
  route: number;
}

/** The routes and departures of a TramFile (without its header), and what was dropped. */
export function buildTrams(input: TramInputs): {
  routes: TramFile['routes'];
  days: TramFile['days'];
  report: TramReport;
} {
  const routes: TramFile['routes'] = [];
  const routeKey = new Map<string, number>();
  const byDay: Record<DayType, Journey[]> = { weekday: [], saturday: [], sunday: [] };
  const unknownDays = new Set<string>();

  for (const raw of input.answers) {
    const tt = (raw as Answer).timetable;
    const from = tt?.departureStopId;
    if (!tt || from === undefined) continue;
    for (const r of tt.routes ?? []) {
      // This answer's interval set id → route index.
      const local = new Map<string, number>();
      for (const set of r.stationIntervals ?? []) {
        const ids = [from, ...(set.intervals ?? []).map((i) => i.stopId ?? '')];
        const mins = [0, ...(set.intervals ?? []).map((i) => i.timeToArrival ?? NaN)];
        const stops = ids.map((id) => {
          const st = input.stops.get(id);
          if (st === undefined) throw new Error(`tram timetable: unknown stop ${id}`);
          return st;
        });
        for (let k = 0; k + 1 < stops.length; k++) {
          const a = stops[k] ?? -1;
          const b = stops[k + 1] ?? -1;
          if (!input.segment(a, b))
            throw new Error(`tram timetable: no segment ${ids[k]} → ${ids[k + 1]}`);
          if (!((mins[k + 1] ?? NaN) >= (mins[k] ?? NaN)))
            throw new Error(`tram timetable: minutes go backwards at ${ids[k + 1]}`);
        }
        const key = `${stops.join(',')}|${mins.join(',')}`;
        let idx = routeKey.get(key);
        if (idx === undefined) {
          idx = routes.length;
          routes.push({ stops, mins });
          routeKey.set(key, idx);
        }
        local.set(String(set.id), idx);
      }
      for (const s of r.schedules ?? []) {
        const day = DAY_TYPES[s.name ?? ''];
        if (!day) {
          unknownDays.add(s.name ?? '');
          continue;
        }
        for (const j of s.knownJourneys ?? []) {
          const route = local.get(String(j.intervalId));
          const dep = Number(j.hour) * 60 + Number(j.minute);
          if (route === undefined || !Number.isFinite(dep)) continue;
          byDay[day].push({ dep, route });
        }
      }
    }
  }

  const listed = { weekday: 0, saturday: 0, sunday: 0 };
  const dropped = { weekday: 0, saturday: 0, sunday: 0 };
  const days = { weekday: [] as number[], saturday: [] as number[], sunday: [] as number[] };
  for (const day of ['weekday', 'saturday', 'sunday'] as const) {
    const all = byDay[day];
    listed[day] = all.length;
    const kept = all.filter((a, i) => !all.some((b, j) => j !== i && within(a, b, routes)));
    // The same journey listed twice keeps one copy.
    const seen = new Set<string>();
    const unique = kept.filter((j) => {
      const k = `${String(j.dep)}:${String(j.route)}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    dropped[day] = all.length - unique.length;
    unique.sort((x, y) => x.dep - y.dep || x.route - y.route);
    days[day] = unique.flatMap((j) => [j.dep, j.route]);
  }
  return { routes, days, report: { listed, dropped, unknownDays: [...unknownDays] } };
}

/**
 * Whether journey `a` is part of journey `b`: `b` passes `a`'s first stop when
 * `a` leaves it, then calls at `a`'s last stop when `a` gets there (±1 min),
 * and starts elsewhere.
 */
function within(a: Journey, b: Journey, routes: TramFile['routes']): boolean {
  const ra = routes[a.route];
  const rb = routes[b.route];
  if (!ra || !rb || ra.stops[0] === rb.stops[0]) return false;
  const first = ra.stops[0];
  const last = ra.stops[ra.stops.length - 1];
  const end = a.dep + (ra.mins[ra.mins.length - 1] ?? 0);
  for (let p = 0; p < rb.stops.length; p++) {
    if (rb.stops[p] !== first) continue;
    if (Math.abs(b.dep + (rb.mins[p] ?? 0) - a.dep) > SAME_TRAM_MIN) continue;
    for (let q = p + 1; q < rb.stops.length; q++)
      if (rb.stops[q] === last && Math.abs(b.dep + (rb.mins[q] ?? 0) - end) <= SAME_TRAM_MIN)
        return true;
  }
  return false;
}
