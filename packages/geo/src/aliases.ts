// Alternative station names seen in arrivals' `currentLocation` text that don't
// match the station's own name after normalisation (docs/SPEC.md §5.9). Found by
// `pnpm --filter @hum/geo check:locations` against a live tube capture. Pure.

import { normaliseName } from './names.ts';
import type { NetLine, NetStation } from './network.ts';

/** line id → alias text (as seen) → NaPTAN id. */
export const MANUAL_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // ✅ 2026-12-19: "Between Heathrow Terminal 4 and Heathrow Terminal 2,3".
  piccadilly: { 'Heathrow Terminal 2,3': '940GZZLUHRC' },
};

/** Resolves the table to station indexes, keyed by normalised alias. Throws on a stale entry. */
export function buildAliases(
  lines: readonly NetLine[],
  stations: readonly NetStation[],
): Record<string, Record<string, number>> {
  const index = new Map(stations.map((s, i) => [s.id, i]));
  const out: Record<string, Record<string, number>> = {};
  for (const [lineId, table] of Object.entries(MANUAL_ALIASES)) {
    const li = lines.findIndex((l) => l.id === lineId);
    if (li < 0) throw new Error(`alias table: unknown line ${lineId}`);
    const resolved: Record<string, number> = {};
    for (const [alias, id] of Object.entries(table)) {
      const si = index.get(id);
      if (si === undefined || !(stations[si]?.lines.includes(li) ?? false)) {
        throw new Error(`alias table: ${id} ("${alias}") is not a ${lineId} station`);
      }
      resolved[normaliseName(alias)] = si;
    }
    out[lineId] = resolved;
  }
  return out;
}
