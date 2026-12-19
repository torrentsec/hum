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
 * changed since the last commit, a `[line, null, null]` row for a line that left
 * the feed, and every line on the first diff of each UTC day, so each daily file
 * stands on its own. Call `commit()` only after the rows were written, so a
 * failed write is retried on the next poll.
 */
export class StatusTracker {
  private last = new Map<string, string>();
  private day = -1;

  diff(statuses: readonly LineStatus[], tickMs: number): { rows: SpoolRow[]; commit: () => void } {
    const day = Math.floor(tickMs / 86_400_000);
    const newDay = day !== this.day;
    const byLine = new Map<string, LineStatus[]>();
    for (const s of statuses) byLine.set(s.line, [...(byLine.get(s.line) ?? []), s]);
    const next = new Map<string, string>();
    const rows: SpoolRow[] = [];
    for (const [line, list] of byLine) {
      const json = JSON.stringify(list.map((s) => [s.severity, s.reason]));
      next.set(line, json);
      if (!newDay && this.last.get(line) === json) continue;
      for (const s of list) rows.push(['p', tickMs, line, s.severity, s.reason]);
    }
    if (!newDay) {
      for (const line of this.last.keys()) {
        if (!next.has(line)) rows.push(['p', tickMs, line, null, null]);
      }
    }
    return {
      rows,
      commit: () => {
        this.last = next;
        this.day = day;
      },
    };
  }
}
