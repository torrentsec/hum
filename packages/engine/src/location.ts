// `currentLocation` text (tube only) → where the train says it is
// (docs/SPEC.md §5.9). Pure and total: anything it can't place on the train's
// own line gives null.

import { normaliseName } from '@hum/geo';
import type { Network } from './network.ts';

export type Location =
  /** On the segment from → to (`Reversing Between`: turning back there). */
  | { kind: 'between'; from: number; to: number; reversing: boolean }
  /** At a station's platform; null for "At Platform" (the station the prediction is for). */
  | { kind: 'at'; station: number | null }
  | { kind: 'approaching' | 'left' | 'near'; station: number };

/** ✅ Also misspelt: "London Bridge Plaform 1". */
const PLATFORM = /\s+Pla?t?f?orm\s+\S+$/i;
const AT_PLATFORM = /^At\s+Pla?t?f?orm(?:\s+\S+)?$/i;
const PATTERNS: [Location['kind'] | 'reversing', RegExp][] = [
  ['reversing', /^Reversing\s+Between\s+(.+)$/i],
  ['between', /^(?:In\s+)?Between\s+(.+)$/i],
  ['at', /^At\s+(.+)$/i],
  ['approaching', /^Approaching\s+(.+)$/i],
  ['left', /^(?:Left|Leaving|Departing|Departed)\s+(.+)$/i],
  ['near', /^(?:Near|Around|(?:North|South|East|West)\s+of)\s+(.+)$/i],
];
/** Shortest text accepted as a truncated name. */
const MIN_PREFIX = 4;
/** A name two stations of one line share (Circle "Paddington"). */
const AMBIGUOUS = -1;

const tables = new WeakMap<Network, Map<number, Map<string, number>>>();

/** Normalised station name (and alias) → station index, for one line. */
function names(net: Network, line: number): Map<string, number> {
  let perLine = tables.get(net);
  if (!perLine) {
    perLine = new Map();
    tables.set(net, perLine);
  }
  let table = perLine.get(line);
  if (table) return table;
  table = new Map();
  for (const [i, s] of net.stations.entries()) {
    if (!s.lines.includes(line)) continue;
    const key = normaliseName(s.name);
    const had = table.get(key);
    table.set(key, had === undefined || had === i ? i : AMBIGUOUS);
  }
  const lineId = net.lines[line]?.id ?? '';
  for (const [alias, i] of Object.entries(net.aliases[lineId] ?? {})) table.set(alias, i);
  perLine.set(line, table);
  return table;
}

/** A station of the line by name: exact, else the one station a truncated name starts. */
function find(
  table: Map<string, number>,
  text: string,
): { station: number; exact: boolean } | null {
  const n = normaliseName(text);
  if (n === '') return null;
  const hit = table.get(n);
  if (hit !== undefined) return hit === AMBIGUOUS ? null : { station: hit, exact: true };
  if (n.length < MIN_PREFIX) return null;
  const starts = new Set<number>();
  for (const [key, i] of table) if (key.startsWith(n)) starts.add(i);
  const [only] = starts;
  return starts.size === 1 && only !== undefined && only !== AMBIGUOUS
    ? { station: only, exact: false }
    : null;
}

/** "X and Y", where X or Y may contain "and" too: the split that names two stations. */
function between(table: Map<string, number>, rest: string): [number, number] | null {
  const parts = rest.split(/\s+and\s+/i);
  let best: [number, number] | null = null;
  let bestExact = -1;
  for (let i = 1; i < parts.length; i++) {
    const x = find(table, parts.slice(0, i).join(' and '));
    const y = find(table, parts.slice(i).join(' and '));
    if (!x || !y || x.station === y.station) continue;
    const exact = Number(x.exact) + Number(y.exact);
    if (exact > bestExact) {
      best = [x.station, y.station];
      bestExact = exact;
    }
  }
  return best;
}

export function parseLocation(text: unknown, line: number, net: Network): Location | null {
  if (typeof text !== 'string' || net.lines[line] === undefined) return null;
  const t = text.replace(/\s+/g, ' ').trim();
  if (t === '') return null;
  if (AT_PLATFORM.test(t)) return { kind: 'at', station: null };
  const table = names(net, line);
  for (const [kind, re] of PATTERNS) {
    const rest = re.exec(t)?.[1];
    if (rest === undefined) continue;
    if (kind === 'between' || kind === 'reversing') {
      const pair = between(table, rest.replace(PLATFORM, ''));
      return pair
        ? { kind: 'between', from: pair[0], to: pair[1], reversing: kind === 'reversing' }
        : null;
    }
    const hit = find(table, rest.replace(PLATFORM, ''));
    return hit ? { kind, station: hit.station } : null;
  }
  // A bare name: "Finchley Central Platform 3" is at the platform; a bare
  // place ("Barking Sidings") is off the line.
  const bare = t.replace(PLATFORM, '');
  if (bare === t) return null;
  const hit = find(table, bare);
  return hit ? { kind: 'at', station: hit.station } : null;
}
