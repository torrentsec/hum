// The train card's content (docs/SPEC.md §11), from the dot on the map, the
// server's answer for the train, or the timetable for a tram. Pure: times are
// passed in.

import { complexOf, FLAG_DWELL, FLAG_STALE, FLAG_UNCERTAIN, type TramJourney } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import type { TrainLook } from '../live/trains.ts';
import { whenText } from './board.ts';
import { simple } from './find.ts';

export interface Journey {
  id: number;
  now: number;
  live: boolean;
  line: string | null;
  at: number | null;
  dest: string | null;
  via: string | null;
  stops: { id: string; platform: string | null; eta: number }[];
  /** Seconds behind the train in front, and until the one behind. */
  ahead: number | null;
  behind: number | null;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const numOrNull = (v: unknown): number | null => (isNum(v) ? v : null);

/** The server's answer for a train, checked; null if it is not one. */
export function readJourney(body: unknown): Journey | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const { id, now, live, stops } = b;
  if (!isNum(id) || !isNum(now) || typeof live !== 'boolean' || !Array.isArray(stops)) return null;
  const list: Journey['stops'] = [];
  for (const s of stops as unknown[]) {
    if (typeof s !== 'object' || s === null) return null;
    const r = s as Record<string, unknown>;
    if (typeof r['id'] !== 'string' || !isNum(r['eta'])) return null;
    list.push({ id: r['id'], platform: strOrNull(r['platform']), eta: r['eta'] });
  }
  return {
    id,
    now,
    live,
    line: strOrNull(b['line']),
    at: numOrNull(b['at']),
    dest: strOrNull(b['dest']),
    via: strOrNull(b['via']),
    stops: list,
    ahead: numOrNull(b['ahead']),
    behind: numOrNull(b['behind']),
  };
}

export interface StopRow {
  station: number;
  name: string;
  /** "Westbound - Platform 1 · Last stop", or "". */
  detail: string;
  when: string;
}

export interface TrainView {
  title: string;
  where: string;
  stops: StopRow[];
  gaps: string;
  note: string;
}

/** Where the train is, in words: the feed's own when it gives any, else from the dot. */
export function whereText(net: NetworkFile, look: TrainLook): string {
  const seg = net.segments[look.seg];
  const name = (i: number | undefined): string =>
    (i === undefined ? undefined : complexOf(net.stations, i)?.name) ?? 'a station';
  const from = name(seg?.from);
  const to = name(seg?.to);
  if (look.flags & FLAG_DWELL)
    return look.f < 0.5 ? `At ${from}, waiting to leave` : `At ${to}, where this journey ends`;
  if (look.loc !== null) {
    if (/^At Pla?t?f?orm/i.test(look.loc)) return `At ${to}`;
    // The feed's words can lag a stop behind its own predictions, which place the
    // dot: used only when they are about the stretch the dot is on.
    const said = simple(look.loc);
    const about = (n: string): boolean => said.includes(simple(n));
    if (about(to) || (about(from) && !/\bbetween\b/.test(said)))
      return look.loc.replace(/\s+/g, ' ');
  }
  if (look.f >= 0.98) return `At ${to}`;
  if (look.f <= 0.02) return `At ${from}`;
  return `Between ${from} and ${to}`;
}

/** "Southbound - Platform 2" as it is; the Elizabeth line's bare "B" as "Platform B". */
const platformText = (p: string | null): string | null =>
  p !== null && /^[a-z0-9]{1,2}$/i.test(p) ? `Platform ${p}` : p;

const gapText = (s: number): string =>
  s < 60 ? 'under a minute' : `${String(Math.floor(s / 60))} min`;

/** "4 min behind the train in front. The next one is 6 min behind.", or "". */
export function gapsText(ahead: number | null, behind: number | null): string {
  const parts: string[] = [];
  if (ahead !== null) parts.push(`${gapText(ahead)} behind the train in front.`);
  if (behind !== null)
    parts.push(
      ahead === null
        ? `The next train is ${gapText(behind)} behind.`
        : `The next one is ${gapText(behind)} behind.`,
    );
  const s = parts.join(' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export interface TrainState {
  look: TrainLook;
  /** The live train's journey: null until the server answers. */
  journey: Journey | null;
  /** The last question got no answer. */
  failed: boolean;
  /** A tram's journey from the timetable; `scheduled` marks a tram. */
  tram: TramJourney | null;
  scheduled: boolean;
  /** Now, on the clock the times are on (the server's, or ours for trams). */
  now: number;
}

export function trainView(
  net: NetworkFile,
  index: ReadonlyMap<string, number>,
  s: TrainState,
  clock: (ms: number) => string,
): TrainView {
  const { look, journey, now } = s;
  const name = (i: number): string => complexOf(net.stations, i)?.name ?? '';
  const home = (i: number | undefined): unknown =>
    i === undefined ? null : complexOf(net.stations, i);

  let calls: { station: number; platform: string | null; at: number }[] = [];
  let dest: number | undefined;
  if (s.scheduled) {
    calls = (s.tram?.stops ?? []).map((c) => ({ ...c, platform: null }));
    dest = s.tram?.dest;
  } else if (journey) {
    for (const c of journey.stops) {
      const station = index.get(c.id);
      if (station !== undefined) calls.push({ station, platform: c.platform, at: c.eta });
    }
    dest = journey.dest === null ? undefined : index.get(journey.dest);
  }
  // The dot may be past the stop the answer began with.
  const to = net.segments[look.seg]?.to;
  const next = calls.findIndex((c) => home(c.station) === home(to));
  if (next > 0) calls = calls.slice(next);
  calls = calls.filter((c) => c.at >= now - 60_000);
  // Nothing listed: the map still knows the next station.
  if (calls.length === 0 && to !== undefined && look.arrive !== null && !look.gone)
    calls = [{ station: to, platform: null, at: look.arrive }];

  const stops = calls.map((c): StopRow => {
    const last = dest !== undefined && home(c.station) === home(dest);
    const detail = [platformText(c.platform), last ? 'Last stop' : null]
      .filter((x) => x !== null)
      .join(' · ');
    return { station: c.station, name: name(c.station), detail, when: whenText(c.at - now) };
  });

  const line = net.lines[look.line]?.name ?? '';
  const via = journey?.via ? ` via ${journey.via}` : '';
  const title =
    dest === undefined ? `${line} ${s.scheduled ? 'service' : 'train'}` : `To ${name(dest)}${via}`;

  const notes: string[] = [];
  if (look.gone) {
    notes.push('This train has finished its journey or left the live data.');
  } else if (s.scheduled) {
    notes.push('From the timetable, not live tracking.');
  } else {
    if (look.flags & FLAG_STALE)
      notes.push('The live data has lost sight of this train, so its place is a guess.');
    else if (look.flags & FLAG_UNCERTAIN) notes.push('Its place on the map is less certain.');
    if (s.failed) notes.push('Its journey is unavailable right now.');
    else if (!journey) notes.push('Loading its journey…');
    else if (!journey.live || journey.at === null) notes.push('No live times for it right now.');
    else notes.push(`Live predictions as of ${clock(journey.at)}.`);
  }
  return {
    title,
    where: look.gone ? '' : whereText(net, look),
    stops: look.gone ? [] : stops,
    gaps: look.gone || !journey ? '' : gapsText(journey.ahead, journey.behind),
    note: notes.join(' '),
  };
}
