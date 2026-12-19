// Checks that the station names in live tube `currentLocation` text match the
// network's station names (normalised, per line) or the alias table, and lists
// the ones that don't (docs/SPEC.md §5.9). One anonymous arrivals call.
// Run: pnpm --filter @hum/geo check:locations   (after build:tfl)

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normaliseName } from '../src/names.ts';
import type { NetworkFile } from '../src/network.ts';
import { OUT_DIR } from './paths.ts';

const net = JSON.parse(readFileSync(join(OUT_DIR, 'network.v1.json'), 'utf8')) as NetworkFile;

/** Per line id: normalised name → station index. */
const names = new Map<string, Map<string, number>>();
net.lines.forEach((line, li) => {
  const table = new Map<string, number>();
  net.stations.forEach((s, si) => {
    if (s.lines.includes(li)) table.set(normaliseName(s.name), si);
  });
  for (const [alias, si] of Object.entries(net.aliases[line.id] ?? {})) table.set(alias, si);
  names.set(line.id, table);
});

/** Exact match, or a unique prefix (truncated text, SPEC §5.9). */
function match(lineId: string, text: string): boolean {
  const table = names.get(lineId);
  const n = normaliseName(text);
  if (!table || n === '') return false;
  if (table.has(n)) return true;
  return [...table.keys()].filter((k) => k.startsWith(n)).length === 1;
}

// ✅ Also misspelt: "London Bridge Plaform 1".
const PLATFORM = /\s+Pla?t?f?orm\s+\S+$/i;
const PATTERNS: [string, RegExp][] = [
  ['between', /^(?:Reversing )?Between (.+)$/],
  ['at', /^At (.+)$/],
  ['approaching', /^Approaching (.+)$/],
  ['left', /^(?:Left|Leaving|Departing|Departed) (.+)$/],
  ['near', /^Near (.+)$/],
];

/** For "Between X and Y", some split on " and " where both sides match. */
function matchBetween(lineId: string, rest: string): string[] {
  const parts = rest.split(/\s+and\s+/);
  for (let i = 1; i < parts.length; i++) {
    const x = parts.slice(0, i).join(' and ');
    const y = parts.slice(i).join(' and ');
    if (match(lineId, x) && match(lineId, y)) return [];
  }
  return [rest];
}

const url = 'https://api.tfl.gov.uk/Mode/tube/Arrivals?count=-1';
const res = await fetch(url, { headers: { accept: 'application/json' } });
if (!res.ok) throw new Error(`arrivals: HTTP ${res.status}`);
const body = (await res.json()) as { lineId?: string; currentLocation?: string }[];

let total = 0;
let unmatchedCount = 0;
const unmatched = new Map<string, number>();
for (const p of body) {
  const lineId = p.lineId ?? '';
  const text = (p.currentLocation ?? '').replace(/\s+/g, ' ').trim();
  if (text === '' || text === 'At Platform') continue;
  const hit = PATTERNS.find(([, re]) => re.test(text));
  if (!hit) continue; // a bare place ("Barking Sidings"): off-route, no name to match
  total++;
  const rest = (hit[1].exec(text)?.[1] ?? '').replace(PLATFORM, '');
  const misses =
    hit[0] === 'between' ? matchBetween(lineId, rest) : match(lineId, rest) ? [] : [rest];
  for (const miss of misses) {
    unmatchedCount++;
    const key = `${lineId}: ${hit[0]} "${miss}"`;
    unmatched.set(key, (unmatched.get(key) ?? 0) + 1);
  }
}
console.info(
  `${body.length} predictions, ${total} with a named location, ${unmatchedCount} unmatched ` +
    `(${((100 * unmatchedCount) / Math.max(total, 1)).toFixed(1)} %)`,
);
for (const [key, n] of [...unmatched].sort((a, b) => b[1] - a[1])) console.info(`  ${n}× ${key}`);
