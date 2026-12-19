// Line status → change-only log rows (docs/SPEC.md §14.1). Pure.

import type { SpoolRow } from '../obs/format.ts';

export const STATUS_PATH = '/Line/Mode/tube,dlr,overground,elizabeth-line,tram/Status';

export interface LineStatus {
  line: string;
  severity: number;
  reason: string | null;
}

/** All statuses per line, in feed order. Null when the body is not a list. */
export function parseStatus(body: unknown): LineStatus[] | null {
  if (!Array.isArray(body)) return null;
  const out: LineStatus[] = [];
  for (const item of body as unknown[]) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const line = record['id'];
    const statuses = record['lineStatuses'];
    if (typeof line !== 'string' || !Array.isArray(statuses)) continue;
    for (const s of statuses as unknown[]) {
      if (typeof s !== 'object' || s === null) continue;
      const status = s as Record<string, unknown>;
      const severity = status['statusSeverity'];
      const reason = status['reason'];
      if (typeof severity !== 'number') continue;
      out.push({
        line,
        severity,
        reason: typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null,
      });
    }
  }
  return out;
}

/**
 * Emits `["p", tickMs, line, severity, reason]` rows for lines whose statuses
 * changed since the last call, and for every line on the first call of each UTC
 * day, so each daily file stands on its own.
 */
export class StatusTracker {
  private readonly last = new Map<string, string>();
  private day = -1;

  diff(statuses: readonly LineStatus[], tickMs: number): SpoolRow[] {
    const day = Math.floor(tickMs / 86_400_000);
    const newDay = day !== this.day;
    this.day = day;
    const byLine = new Map<string, LineStatus[]>();
    for (const s of statuses) byLine.set(s.line, [...(byLine.get(s.line) ?? []), s]);
    const rows: SpoolRow[] = [];
    for (const [line, list] of byLine) {
      const json = JSON.stringify(list.map((s) => [s.severity, s.reason]));
      if (!newDay && this.last.get(line) === json) continue;
      this.last.set(line, json);
      for (const s of list) rows.push(['p', tickMs, line, s.severity, s.reason]);
    }
    return rows;
  }
}
