// Arrivals → log rows (docs/SPEC.md §5.2 normalise, §14.1 rows). Pure.

import type { SpoolRow } from '../obs/format.ts';
import type { Fetched } from './client.ts';

/** Polled once per tick each. Trams are included to recheck daytime tram predictions (SPEC §5.6). */
export const MODES = ['tube', 'dlr', 'overground', 'elizabeth-line', 'tram'] as const;

const MAX_OFFSET_MS = 120_000;

/**
 * Our clock minus TfL's for one response, or null without a usable `Date`.
 * On a CDN hit `Date` is the serve time, so `Age` is not part of it (SPEC §5.2).
 */
export function responseOffset(r: Fetched): number | null {
  if (!r.ok || r.date === null) return null;
  return r.receivedAt - r.date;
}

/** Median offset over the tick's responses, clamped to ±120 s; 0 when none is usable. */
export function clockOffset(responses: readonly Fetched[]): number {
  const xs = responses
    .map(responseOffset)
    .filter((x): x is number => x !== null)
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

function direction(value: string | null): number {
  if (value === 'inbound') return 1;
  if (value === 'outbound') return 2;
  return 0;
}

/**
 * One row per prediction: `["p", tickMs, veh, line, dir, nap, eta, dest, plat, loc]`.
 * `eta` = whole seconds from the tick to `expectedArrival` on our clock.
 * `dest` is the destination NaPTAN id, or the destination name when the id is missing.
 * Records without a line, stop or parsable `expectedArrival` are skipped.
 */
export function predictionRows(body: unknown, tickMs: number, offsetMs: number): SpoolRow[] {
  if (!Array.isArray(body)) return [];
  const rows: SpoolRow[] = [];
  for (const item of body as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const line = text(record, 'lineId');
    const nap = text(record, 'naptanId');
    const expected = Date.parse(text(record, 'expectedArrival') ?? '');
    if (line === null || nap === null || !Number.isFinite(expected)) continue;
    rows.push([
      'p',
      tickMs,
      text(record, 'vehicleId'),
      line,
      direction(text(record, 'direction')),
      nap,
      Math.round((expected + offsetMs - tickMs) / 1000),
      text(record, 'destinationNaptanId') ?? text(record, 'destinationName'),
      text(record, 'platformName'),
      text(record, 'currentLocation'),
    ]);
  }
  return rows;
}
