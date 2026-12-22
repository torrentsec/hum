// Finding a station by name (docs/SPEC.md §11): pure, over the station complexes,
// so Liverpool Street is one result. Forgives case, punctuation, word order and
// small typing mistakes.

import { complexes } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import { linesAt } from './board.ts';

export interface Place {
  /** The complex's primary station: what the sheet opens. */
  station: number;
  name: string;
  lines: number[];
  /** Its name and its stops' names, simplified. */
  keys: string[];
}

export const MAX_RESULTS = 8;

/** "King's Cross & St. Pancras" → "kings cross and st pancras". */
export function simple(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f'’.]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function places(net: NetworkFile): Place[] {
  return complexes(net.stations).list.flatMap((c) => {
    const station = c.members[0];
    const lines = linesAt(net, c.members);
    if (station === undefined || lines.length === 0) return [];
    // A stop reached from another station keeps its own name out of this one's.
    const { home } = complexes(net.stations);
    const own = c.members.filter((m) => home[m] === home[station]);
    const names = [c.name, ...own.map((m) => net.stations[m]?.name ?? '')];
    return [{ station, name: c.name, lines, keys: [...new Set(names.map(simple))] }];
  });
}

/**
 * Fewest single-letter mistakes (a letter wrong, missing, extra, or two swapped)
 * between `q` and the start of `text`.
 */
function mistakes(q: string, text: string): number {
  let before: number[] = [];
  let prev = Array.from({ length: text.length + 1 }, (_, j) => j);
  for (let i = 1; i <= q.length; i++) {
    const row = [i];
    for (let j = 1; j <= text.length; j++) {
      const same = q[i - 1] === text[j - 1];
      let d = Math.min(
        (prev[j - 1] ?? 0) + (same ? 0 : 1),
        (prev[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
      );
      if (i > 1 && j > 1 && q[i - 1] === text[j - 2] && q[i - 2] === text[j - 1])
        d = Math.min(d, (before[j - 2] ?? 0) + 1);
      row.push(d);
    }
    before = prev;
    prev = row;
  }
  return Math.min(...prev);
}

/** How well a name answers `q` (lower is better), or null. */
function score(q: string, key: string): number | null {
  if (key === q) return 0;
  if (key.startsWith(q)) return 1;
  if (` ${key}`.includes(` ${q}`)) return 2;
  const words = key.split(' ');
  if (q.split(' ').every((t) => words.some((w) => w.startsWith(t)))) return 3;
  if (q.length >= 3 && key.replaceAll(' ', '').includes(q.replaceAll(' ', ''))) return 4;
  return null;
}

/** The stations a query finds, best first; mistakes are allowed only when nothing fits as typed. */
export function find(all: readonly Place[], query: string): Place[] {
  const q = simple(query);
  if (q === '') return [];
  const rank = (fn: (key: string) => number | null): Place[] =>
    all
      .flatMap((p) => {
        const s = p.keys.map(fn).filter((x) => x !== null);
        return s.length > 0 ? [{ p, s: Math.min(...s) }] : [];
      })
      .sort(
        (a, b) =>
          a.s - b.s || b.p.lines.length - a.p.lines.length || a.p.name.localeCompare(b.p.name),
      )
      .slice(0, MAX_RESULTS)
      .map(({ p }) => p);
  const exact = rank((key) => score(q, key));
  if (exact.length > 0 || q.length < 4) return exact;
  const allowed = q.length >= 8 ? 2 : 1;
  return rank((key) => {
    const words = key.split(' ');
    const n = Math.min(...words.map((_, i) => mistakes(q, words.slice(i).join(' '))));
    return n <= allowed ? n : null;
  });
}
