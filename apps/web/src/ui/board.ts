// The station sheet's content (docs/SPEC.md §11): the live board from
// `GET /station/:naptan` (or the live socket), and scheduled trams from the
// timetable, grouped per line and platform for display. A board covers a whole
// station complex: Liverpool Street's three stops on one sheet. Pure: times are
// passed in.

import type { TramCall } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';

export interface BoardTrain {
  line: string;
  /** The stop's NaPTAN id within the complex; null from a server that does not say. */
  stop: string | null;
  platform: string | null;
  dest: string | null;
  eta: number;
  at: number;
}

/** How busy a station is (SPEC §13.2): shares of the busiest it has been. */
export interface Busy {
  now: number;
  /** When it was measured (epoch ms). */
  at: number;
  /** Usually, at that time on that weekday; null when not known. */
  usual: number | null;
}

export interface Board {
  id: string;
  now: number;
  live: boolean;
  trains: BoardTrain[];
  busy: Busy | null;
}

export interface BoardRow {
  dest: string;
  /** "due", or whole minutes: "4 min". */
  when: string;
}

export interface BoardGroup {
  line: string;
  name: string;
  colour: string;
  /** TfL's platform name, "Scheduled" for timetable trams, or "" when the feed gives none. */
  heading: string;
  scheduled: boolean;
  rows: BoardRow[];
}

/** Rows shown per platform. */
export const ROWS = 3;
/** Rows shown for trams, both ways mixed (the timetable names no platform). */
export const TRAM_ROWS = 4;
/** Shown when the feed names a destination the network doesn't know. */
export const UNKNOWN_DEST = 'Check front of train';

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStrOrNull = (v: unknown): v is string | null => v === null || typeof v === 'string';

/** A `/station` response, checked; null if it is not one. */
export function readBoard(body: unknown): Board | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (typeof b['id'] !== 'string' || !isNum(b['now']) || typeof b['live'] !== 'boolean') {
    return null;
  }
  if (!Array.isArray(b['trains'])) return null;
  const trains: BoardTrain[] = [];
  for (const t of b['trains'] as unknown[]) {
    if (typeof t !== 'object' || t === null) return null;
    const r = t as Record<string, unknown>;
    const { line, platform, dest, eta, at } = r;
    if (typeof line !== 'string' || !isStrOrNull(platform) || !isStrOrNull(dest)) return null;
    if (!isNum(eta) || !isNum(at)) return null;
    const stop = typeof r['stop'] === 'string' ? r['stop'] : null;
    trains.push({ line, stop, platform, dest, eta, at });
  }
  return { id: b['id'], now: b['now'], live: b['live'], trains, busy: readBusy(b['busy']) };
}

function readBusy(v: unknown): Busy | null {
  if (typeof v !== 'object' || v === null) return null;
  const { now, at, usual } = v as Record<string, unknown>;
  if (!isNum(now) || now < 0 || !isNum(at)) return null;
  return { now, at, usual: isNum(usual) && usual >= 0 ? usual : null };
}

/** Words for a share of the station's busiest (TfL's suggested cut-offs, SPEC §13.2). */
export function busyWord(share: number): 'quiet' | 'busy' | 'very busy' {
  return share < 0.4 ? 'quiet' : share < 0.7 ? 'busy' : 'very busy';
}

/** "Busy now; usually quiet at this time.", or null when there is no value. */
export function busyText(busy: Busy | null): string | null {
  if (!busy) return null;
  const now = busyWord(busy.now);
  const head = `${now.charAt(0).toUpperCase()}${now.slice(1)} now`;
  if (busy.usual === null) return `${head}.`;
  const usual = busyWord(busy.usual);
  return usual === now
    ? `${head}, as usual at this time.`
    : `${head}; usually ${usual} at this time.`;
}

/** "due" under a minute (or a little late), else whole minutes. */
export function whenText(ms: number): string {
  return ms < 60_000 ? 'due' : `${String(Math.floor(ms / 60_000))} min`;
}

/** Every line at a station complex's stops, in the network's order. */
export function linesAt(net: NetworkFile, members: readonly number[]): number[] {
  const lines = new Set<number>();
  for (const m of members) for (const li of net.stations[m]?.lines ?? []) lines.add(li);
  return [...lines].sort((a, b) => a - b);
}

/**
 * Groups for a station complex: its lines in the network's order; per line,
 * live platforms (per stop) by their soonest train, or the timetable's trams.
 * `now` is on the server's clock for the live board (the client's plus the
 * measured offset).
 */
export function boardGroups(
  net: NetworkFile,
  members: readonly number[],
  board: Board | null,
  trams: readonly TramCall[] | null,
  now: number,
): BoardGroup[] {
  const out: BoardGroup[] = [];
  for (const li of linesAt(net, members)) {
    const line = net.lines[li];
    if (!line) continue;
    const base = { line: line.id, name: line.name, colour: line.colour };
    if (line.id === 'tram') {
      if (!trams || trams.length === 0) continue;
      const rows = trams.slice(0, TRAM_ROWS).map((c) => ({
        dest: net.stations[c.dest]?.name ?? UNKNOWN_DEST,
        when: whenText(c.at - now),
      }));
      out.push({ ...base, heading: 'Scheduled', scheduled: true, rows });
      continue;
    }
    // Per stop and platform: a line can call at two stops of one complex.
    const byPlatform = new Map<
      string,
      { stop: string | null; heading: string; rows: BoardRow[] }
    >();
    for (const t of board?.trains ?? []) {
      if (t.line !== line.id) continue;
      const heading = t.platform ?? '';
      const key = `${t.stop ?? ''}|${heading}`;
      const g = byPlatform.get(key) ?? { stop: t.stop, heading, rows: [] };
      if (g.rows.length < ROWS)
        g.rows.push({ dest: t.dest ?? UNKNOWN_DEST, when: whenText(t.eta - now) });
      byPlatform.set(key, g);
    }
    // Two stops' platforms of one name are told apart by the stop's name.
    const seen = new Map<string, number>();
    for (const g of byPlatform.values()) seen.set(g.heading, (seen.get(g.heading) ?? 0) + 1);
    // The board is sorted by time, so platforms come in order of their soonest train.
    for (const g of byPlatform.values()) {
      const name = g.stop === null ? undefined : net.stations.find((s) => s.id === g.stop)?.name;
      const heading =
        (seen.get(g.heading) ?? 0) > 1 && name !== undefined
          ? [g.heading, name].filter(Boolean).join(' · ')
          : g.heading;
      out.push({ ...base, heading, scheduled: false, rows: g.rows });
    }
  }
  return out;
}

/** The oldest data time among the board's trains, or null. */
export function asOf(board: Board | null): number | null {
  if (!board || board.trains.length === 0) return null;
  return Math.min(...board.trains.map((t) => t.at));
}

export interface NoteState {
  /** The station has lines with live times (any line but trams). */
  live: boolean;
  /** It has trams. */
  tram: boolean;
  /** The tram timetable has loaded. */
  timetable: boolean;
  /** Scheduled trams are listed. */
  trams: boolean;
  /** The last request for live times failed. */
  failed: boolean;
  board: Board | null;
}

/** The line under the sheet's times: where they come from, or why there are none. */
export function stationNote(s: NoteState, clock: (ms: number) => string): string {
  const parts: string[] = [];
  if (s.live) {
    const at = asOf(s.board);
    if (s.failed) parts.push('Live times are unavailable right now.');
    else if (!s.board) parts.push('Loading live times…');
    else if (!s.board.live) parts.push('No live times for this station right now.');
    else if (at === null) parts.push('No trains listed right now.');
    else parts.push(`Live predictions as of ${clock(at)}.`);
  }
  if (s.board?.busy) parts.push(`How busy: an estimate for ${clock(s.board.busy.at)}.`);
  if (s.tram) {
    if (!s.timetable) parts.push('Loading the tram timetable…');
    else if (s.trams) parts.push('Trams are from the timetable.');
    else parts.push('No trams due in the next 30 minutes.');
  }
  return parts.join(' ');
}
