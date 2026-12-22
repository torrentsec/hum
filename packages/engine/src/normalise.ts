// Step 1 of the engine (docs/SPEC.md §5.2): raw arrivals → predictions on our
// clock, with everything the engine can't place dropped (never thrown).

import type { Network } from './network.ts';

/** One arrivals response as ingest received it. */
export interface ArrivalsResponse {
  /** Local time the response headers arrived (epoch ms). */
  receivedAt: number;
  /** HTTP `Date` (epoch ms), or null when absent or unparsable. */
  date: number | null;
  body: unknown;
}

export interface Prediction {
  line: number;
  /** Null when blank or all zeros (every DLR prediction, some tube ones; §5.5). */
  vehicle: string | null;
  station: number;
  /** Expected arrival at `station`, epoch ms on our clock. */
  eta: number;
  /** Destination station on this line, when the feed names one the network has. */
  dest: number | null;
  platform: string | null;
  direction: 'inbound' | 'outbound' | null;
  /** Raw `currentLocation` (tube only), or null when empty. */
  loc: string | null;
  /** The branch it takes, when the feed says so ("Morden via Bank"): "Bank". */
  via?: string;
}

/** Why predictions were dropped, counted for /health. */
export interface Dropped {
  /** Not an object, or no parsable line, stop or expected arrival. */
  garbage: number;
  /** `lineId` the network doesn't have. */
  line: number;
  /** `naptanId` not on that line. */
  station: number;
  /** `timestamp` more than 120 s old. */
  stale: number;
  /** Expected more than 30 min ahead. */
  far: number;
  /** Expected more than 120 s ago: a station already passed, still listed. */
  past: number;
}

export const emptyDropped = (): Dropped => ({
  garbage: 0,
  line: 0,
  station: 0,
  stale: 0,
  far: 0,
  past: 0,
});

const MAX_OFFSET_MS = 120_000;
const MAX_AGE_MS = 120_000;
const MAX_AHEAD_MS = 30 * 60_000;
/**
 * Overground and Elizabeth line predictions stay listed for minutes after the
 * train has passed (ETAs down to −8 min, 2026-12-19), which would put the train
 * back at a station it has left. A due train is held at the platform anyway.
 */
const MAX_PAST_MS = 120_000;

/**
 * Our clock minus TfL's: the median of `receivedAt − Date` over the tick's
 * responses, clamped to ±120 s; 0 when none has a `Date`. On a CDN hit `Date` is
 * the serve time, so `Age` plays no part (SPEC §5.2).
 */
export function clockOffset(responses: readonly ArrivalsResponse[]): number {
  const xs = responses
    .filter((r) => r.date !== null && Number.isFinite(r.date))
    .map((r) => r.receivedAt - (r.date ?? 0))
    .sort((a, b) => a - b);
  if (xs.length === 0) return 0;
  const mid = Math.floor(xs.length / 2);
  const median = xs.length % 2 === 1 ? (xs[mid] ?? 0) : ((xs[mid - 1] ?? 0) + (xs[mid] ?? 0)) / 2;
  return Math.max(-MAX_OFFSET_MS, Math.min(MAX_OFFSET_MS, Math.round(median)));
}

function text(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** "Edgware via CX" → "Charing Cross"; null when no branch is named. */
function viaOf(towards: string | null): string | null {
  const via = towards === null ? null : /\svia\s+(\S.*)$/i.exec(towards)?.[1];
  if (via == null) return null;
  return /^(?:CX|Charing X)$/i.test(via) ? 'Charing Cross' : via;
}

/** Predictions from one arrivals body; `dropped` counts what was left out. */
export function normalise(
  body: unknown,
  offsetMs: number,
  now: number,
  net: Network,
  dropped: Dropped,
): Prediction[] {
  if (!Array.isArray(body)) return [];
  const out: Prediction[] = [];
  for (const item of body as unknown[]) {
    if (typeof item !== 'object' || item === null) {
      dropped.garbage++;
      continue;
    }
    const r = item as Record<string, unknown>;
    const lineId = text(r, 'lineId');
    const naptan = text(r, 'naptanId');
    const expected = Date.parse(text(r, 'expectedArrival') ?? '');
    if (lineId === null || naptan === null || !Number.isFinite(expected)) {
      dropped.garbage++;
      continue;
    }
    const line = net.lineIdx.get(lineId);
    if (line === undefined) {
      dropped.line++;
      continue;
    }
    const stops = net.stops[line];
    const station = stops?.get(naptan);
    if (station === undefined) {
      dropped.station++;
      continue;
    }
    const stamp = Date.parse(text(r, 'timestamp') ?? '');
    if (Number.isFinite(stamp) && now - (stamp + offsetMs) > MAX_AGE_MS) {
      dropped.stale++;
      continue;
    }
    const eta = expected + offsetMs;
    if (eta - now > MAX_AHEAD_MS) {
      dropped.far++;
      continue;
    }
    if (now - eta > MAX_PAST_MS) {
      dropped.past++;
      continue;
    }
    const vehicle = text(r, 'vehicleId');
    const dir = text(r, 'direction');
    const destId = text(r, 'destinationNaptanId');
    const p: Prediction = {
      line,
      vehicle: vehicle === null || /^0+$/.test(vehicle) ? null : vehicle,
      station,
      eta,
      dest: destId === null ? null : (stops?.get(destId) ?? null),
      platform: text(r, 'platformName'),
      direction: dir === 'inbound' || dir === 'outbound' ? dir : null,
      loc: text(r, 'currentLocation'),
    };
    const via = viaOf(text(r, 'towards'));
    if (via !== null) p.via = via;
    out.push(p);
  }
  return out;
}
