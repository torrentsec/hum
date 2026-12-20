// Station complexes (docs/SPEC.md §11): stops the network lists separately that a
// rider knows as one station. Liverpool Street is three (the Tube, the Elizabeth
// line's platforms, the main line station), grouped by TfL's own hub id. Two
// Elizabeth line stations are long enough to reach a second station, so they
// belong to that one too. Used for the map's labels and links and the station
// sheet, by the web app and the Durable Object alike. Pure.

import { normaliseName, type NetStation } from '@hum/geo';

export interface Complex {
  /** The name shown: "Liverpool Street", "Hammersmith", "Shepherd's Bush". */
  name: string;
  /** Station indexes; the first is the primary: where the label sits, and the id the sheet asks with. */
  members: readonly number[];
}

export interface Complexes {
  list: readonly Complex[];
  /** Per station, its own complex (the one its hub puts it in). */
  home: Int32Array;
}

/**
 * Elizabeth line platforms that reach a second station, so riders board there
 * too: [that station, the Elizabeth line stop]. Farringdon's run to Barbican,
 * Liverpool Street's to Moorgate.
 */
export const REACHES: readonly (readonly [string, string])[] = [
  ['940GZZLUBBN', '910GFRNDXR'],
  ['940GZZLUMGT', '910GLIVSTLL'],
];

const TUBE = /^940GZZLU/;
const cache = new WeakMap<readonly NetStation[], Complexes>();

export function complexes(stations: readonly NetStation[]): Complexes {
  const hit = cache.get(stations);
  if (hit) return hit;
  const groups = new Map<string, number[]>();
  const list: { name: string; members: number[] }[] = [];
  const home = new Int32Array(stations.length).fill(-1);
  stations.forEach((s, i) => {
    const key = s.parent ?? `#${String(i)}`;
    const g = groups.get(key);
    if (g) g.push(i);
    else groups.set(key, [i]);
  });
  for (const members of groups.values()) {
    members.sort((a, b) => rank(stations, a, b));
    const c = list.length;
    for (const m of members) home[m] = c;
    list.push({ name: nameOf(stations, members), members });
  }
  const index = new Map(stations.map((s, i) => [s.id, i]));
  for (const [at, stop] of REACHES) {
    const a = index.get(at);
    const b = index.get(stop);
    const c = a === undefined ? undefined : list[home[a] ?? -1];
    if (b !== undefined && c && !c.members.includes(b)) c.members.push(b);
  }
  const out: Complexes = { list, home };
  cache.set(stations, out);
  return out;
}

/** The complex a station opens (its own), or null for an index off the network. */
export function complexOf(stations: readonly NetStation[], station: number): Complex | null {
  const { list, home } = complexes(stations);
  return list[home[station] ?? -1] ?? null;
}

/** Primary first: the most lines, then a Tube stop, then the lowest index. */
function rank(stations: readonly NetStation[], a: number, b: number): number {
  const sa = stations[a];
  const sb = stations[b];
  if (!sa || !sb) return a - b;
  return (
    sb.lines.length - sa.lines.length ||
    Number(TUBE.test(sb.id)) - Number(TUBE.test(sa.id)) ||
    a - b
  );
}

/**
 * The primary's name, less what only tells its stops apart: a leading "London "
 * or a trailing "(…)" when another stop's name is the rest ("Paddington (H&C
 * Line)" → "Paddington"), or when every stop has the same name without it
 * ("Hammersmith (H&C Line)" and "Hammersmith (Dist&Picc Line)").
 */
function nameOf(stations: readonly NetStation[], members: readonly number[]): string {
  const names = members.map((m) => stations[m]?.name ?? '');
  let name = names[0] ?? '';
  if (names.length < 2) return name;
  // Compared with what is in brackets kept: "Kensington (Olympia)" is not "Kensington".
  const plain = (x: string): string => normaliseName(x.replace(/[()]/g, ''));
  const others = new Set(names.slice(1).map(plain));
  const london = /^London (.+)$/.exec(name)?.[1];
  if (london !== undefined && others.has(plain(london))) name = london;
  const base = /^(.+?)\s*\([^)]*\)$/.exec(name)?.[1];
  if (base !== undefined) {
    const n = plain(base);
    const bases = names.map((x) => plain(x.replace(/^London /, '').replace(/\s*\([^)]*\)$/, '')));
    if (others.has(n) || (new Set(names).size > 1 && bases.every((b) => b === n))) name = base;
  }
  return name;
}
