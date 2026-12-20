// The tracker's state across restarts (docs/SPEC.md §4.2 "Ingest's local
// state"). A JSON file replaced atomically each tick; SPEC's SQLite table
// arrives with the learned headways (Phase 2b), which need queries.

import { readFileSync, renameSync, writeFileSync } from 'node:fs';

/** A saved state older than this is ignored: its trains would be far from where they are now. */
export const MAX_STATE_AGE_MS = 5 * 60_000;

interface Saved {
  v: 1;
  savedAt: number;
  tracker: unknown;
}

/** The saved tracker state, or null when missing, unreadable or too old. */
export function loadTrackerState(path: string, now: number): unknown {
  let saved: unknown;
  try {
    saved = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
  if (typeof saved !== 'object' || saved === null) return null;
  const s = saved as Partial<Saved>;
  if (s.v !== 1 || typeof s.savedAt !== 'number' || now - s.savedAt > MAX_STATE_AGE_MS) return null;
  return s.tracker ?? null;
}

export function saveTrackerState(path: string, tracker: unknown, now: number): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify({ v: 1, savedAt: now, tracker } satisfies Saved));
  renameSync(tmp, path);
}
