// Live station busyness (docs/SPEC.md §13.2, B2): which stations TfL has
// crowding data for, when each is asked next, and its latest value and usual
// day. Pure: `now` is passed in. The poller makes the requests inside its
// slices, so the calls to TfL stay constant whatever the audience.

import { londonTime, type Network } from '@hum/engine';
import type { Fetched } from './tfl.ts';

/**
 * A station with data is asked again this often: ≈ 13 requests a window for
 * 260 stations, which fit in the slices with room to spare for usual days.
 */
export const LIVE_EVERY_MS = 10 * 60_000;
/** A station that said it has no data is asked again after this. */
export const NONE_EVERY_MS = 24 * 3_600_000;
/**
 * A station that has had data and now says it has none (closed for the night,
 * an upstream fault) waits this long, doubling up to `NONE_EVERY_MS`.
 */
export const MISS_MS = 15 * 60_000;
/** After a failed request. */
export const RETRY_MS = 2 * 60_000;
/** A value older than this, by TfL's own time, is not shown. */
export const MAX_AGE_MS = 30 * 60_000;
/** Lines whose stations have data (✅ 2026-12-20: tube 252 of 272, Elizabeth line 8 of 40, none elsewhere). */
const MODES: ReadonlySet<string> = new Set(['tube', 'elizabeth-line']);
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const BANDS = 96;

/** How busy a station is (§13.2): shares of the busiest it has been. */
export interface Busy {
  /** Now: TfL's ratio, usually 0–1, can exceed 1. */
  now: number;
  /** When TfL measured it (epoch ms). */
  at: number;
  /** Usually, at that time on that weekday; null when not known. */
  usual: number | null;
}

/** One request to make: a station's live value, or its usual day. */
export interface CrowdJob {
  station: number;
  kind: 'live' | 'day';
  path: string;
  /** For `day`: the London date it is for, `y-m-d`. */
  date?: string;
}

interface Entry {
  /** Whether TfL has data for it; null until asked. */
  has: boolean | null;
  /** When its live value is due. */
  next: number;
  live: { ratio: number; at: number } | null;
  /** Its usual day for one London date (bands null: TfL had none). */
  day: { date: string; bands: Float32Array | null } | null;
  /** When its usual day may be asked again after a failure. */
  dayNext: number;
  /** "No data" answers in a row since it last had data. */
  misses: number;
}

/**
 * What the checkpoint keeps (§13.2): per station asked, `[NaPTAN id, has,
 * ratio, at, next]`. By id, not index: a rebuilt network may order its
 * stations differently.
 */
export type CrowdSaved = [string, 0 | 1, number | null, number | null, number][];

export interface CrowdHealth {
  /** Stations with data, without, and not asked yet. */
  has: number;
  none: number;
  unknown: number;
  /** Stations with a value recent enough to show. */
  fresh: number;
  /** With today's usual day. */
  days: number;
}

const dateKey = (t: { y: number; m: number; d: number }): string =>
  `${String(t.y)}-${String(t.m)}-${String(t.d)}`;

export class Crowd {
  private readonly net: Network;
  private readonly entries = new Map<number, Entry>();

  constructor(net: Network) {
    this.net = net;
    net.stations.forEach((s, i) => {
      if (s.lines.some((l) => MODES.has(net.lines[l]?.mode ?? '')))
        this.entries.set(i, { has: null, next: 0, live: null, day: null, dayNext: 0, misses: 0 });
    });
  }

  /** Stations it asks about. */
  get size(): number {
    return this.entries.size;
  }

  /** How many requests are due at `t` (what `take` would give, without a limit). */
  due(t: number): number {
    const date = dateKey(londonTime(t));
    let n = 0;
    for (const e of this.entries) {
      const v = e[1];
      if (v.next <= t) n++;
      if (v.has === true && v.day?.date !== date && v.dayNext <= t) n++;
    }
    return n;
  }

  /**
   * Up to `n` requests due by `until` (the end of the window they were planned
   * for, so a slice that runs early still finds them): live values first, the
   * longest due first, then usual days for today that stations with data lack.
   */
  take(now: number, n: number, until = now): CrowdJob[] {
    if (n <= 0) return [];
    const due: [number, number][] = [];
    for (const [i, e] of this.entries) if (e.next <= until) due.push([i, e.next]);
    due.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    const jobs: CrowdJob[] = due.slice(0, n).map(([station]) => ({
      station,
      kind: 'live',
      path: `/crowding/${this.id(station)}/Live`,
    }));
    if (jobs.length >= n) return jobs;
    const t = londonTime(now);
    const date = dateKey(t);
    for (const [station, e] of this.entries) {
      if (jobs.length >= n) break;
      if (e.has !== true || e.day?.date === date || e.dayNext > until) continue;
      jobs.push({
        station,
        kind: 'day',
        path: `/crowding/${this.id(station)}/${DAYS[t.weekday] ?? 'Mon'}`,
        date,
      });
    }
    return jobs;
  }

  /** A job's response. */
  got(job: CrowdJob, f: Fetched, now: number): void {
    const e = this.entries.get(job.station);
    if (!e) return;
    const body = f.ok && typeof f.body === 'object' && f.body !== null ? f.body : null;
    // A refusal other than "too many" will not change in minutes.
    const wait =
      !f.ok && f.status >= 400 && f.status < 500 && f.status !== 429 ? NONE_EVERY_MS : RETRY_MS;
    if (job.kind === 'day') {
      if (!body) {
        e.dayNext = now + wait;
        return;
      }
      e.day = { date: job.date ?? '', bands: bandsOf(body) };
      return;
    }
    if (!body) {
      e.next = now + wait;
      return;
    }
    const b = body as {
      dataAvailable?: unknown;
      percentageOfBaseline?: unknown;
      timeUtc?: unknown;
    };
    if (b.dataAvailable === false) {
      if (e.has === true) {
        // Had data: closed for now, or a fault upstream. Its last value ages out.
        e.misses++;
        e.next = now + Math.min(NONE_EVERY_MS, MISS_MS * 2 ** (e.misses - 1));
        return;
      }
      e.has = false;
      e.live = null;
      e.next = now + NONE_EVERY_MS;
      return;
    }
    const ratio = b.percentageOfBaseline;
    const at = typeof b.timeUtc === 'string' ? Date.parse(b.timeUtc) : NaN;
    if (b.dataAvailable !== true || typeof ratio !== 'number' || !(ratio >= 0) || !(at > 0)) {
      e.next = now + RETRY_MS;
      return;
    }
    e.has = true;
    e.misses = 0;
    e.live = { ratio, at };
    e.next = now + LIVE_EVERY_MS;
  }

  /** How busy a station is, or null when TfL has no recent value for it. */
  busy(station: number, now: number): Busy | null {
    const live = this.entries.get(station)?.live;
    if (!live || now - live.at > MAX_AGE_MS) return null;
    return { now: live.ratio, at: live.at, usual: this.usual(station, live.at) };
  }

  /** For the checkpoint: the stations asked so far and their last values. */
  save(): CrowdSaved {
    const out: CrowdSaved = [];
    for (const [i, e] of this.entries) {
      const id = this.net.stations[i]?.id;
      if (e.has === null || id === undefined) continue;
      out.push([id, e.has ? 1 : 0, e.live?.ratio ?? null, e.live?.at ?? null, e.next]);
    }
    return out;
  }

  /**
   * From a checkpoint: each station keeps its value and when it is next due.
   * Rows are matched by NaPTAN id; any other row (an older checkpoint's, by
   * index) is skipped, so those stations are asked afresh.
   */
  restore(saved: unknown, now: number): void {
    if (!Array.isArray(saved)) return;
    const index = new Map<string, number>();
    for (const i of this.entries.keys()) {
      const id = this.net.stations[i]?.id;
      if (id !== undefined) index.set(id, i);
    }
    for (const row of saved as unknown[]) {
      if (!Array.isArray(row)) continue;
      const [id, has, ratio, at, next] = row as unknown[];
      const i = typeof id === 'string' ? index.get(id) : undefined;
      const e = i === undefined ? undefined : this.entries.get(i);
      if (!e || (has !== 0 && has !== 1)) continue;
      e.has = has === 1;
      e.next =
        typeof next === 'number' && Number.isFinite(next)
          ? Math.min(next, now + NONE_EVERY_MS)
          : has === 1
            ? now
            : now + NONE_EVERY_MS;
      e.live =
        has === 1 && typeof ratio === 'number' && typeof at === 'number' ? { ratio, at } : null;
    }
  }

  /** Counts for `/health`; cheap (one date for all), as every merge reports it. */
  health(now: number): CrowdHealth {
    const h: CrowdHealth = { has: 0, none: 0, unknown: 0, fresh: 0, days: 0 };
    const date = dateKey(londonTime(now));
    for (const e of this.entries.values()) {
      if (e.has === true) h.has++;
      else if (e.has === false) h.none++;
      else h.unknown++;
      if (e.live && now - e.live.at <= MAX_AGE_MS) h.fresh++;
      if (e.day?.date === date && e.day.bands) h.days++;
    }
    return h;
  }

  private id(station: number): string {
    return encodeURIComponent(this.net.stations[station]?.id ?? '');
  }

  /** The usual share at `at` from the station's usual day, if it is for that date. */
  private usual(station: number, at: number): number | null {
    const day = this.entries.get(station)?.day;
    if (!day?.bands) return null;
    const t = londonTime(at);
    if (day.date !== dateKey(t)) return null;
    const v = day.bands[Math.min(BANDS - 1, Math.floor(t.min / 15))];
    return v === undefined || Number.isNaN(v) ? null : v;
  }
}

/** A usual day's 96 quarter-hour shares from 00:00 (`percentageOfBaseLine`, capital L), or null. */
function bandsOf(body: object): Float32Array | null {
  const b = body as { isFound?: unknown; timeBands?: unknown };
  if (b.isFound === false || !Array.isArray(b.timeBands) || b.timeBands.length !== BANDS)
    return null;
  const out = new Float32Array(BANDS);
  for (let k = 0; k < BANDS; k++) {
    const v = (b.timeBands[k] as { percentageOfBaseLine?: unknown } | null)?.percentageOfBaseLine;
    out[k] = typeof v === 'number' && v >= 0 ? v : NaN;
  }
  return out;
}
