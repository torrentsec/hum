// The network file (packages/geo, docs/SPEC.md §5.1) with the lookups the engine
// needs. Built once per network build; read-only afterwards.

import type { NetLine, NetPattern, NetSegment, NetStation, NetworkFile } from '@hum/geo';

export interface Network {
  hash: string;
  lines: readonly NetLine[];
  stations: readonly NetStation[];
  segments: readonly NetSegment[];
  patterns: readonly NetPattern[];
  /** Line id → line index. */
  lineIdx: ReadonlyMap<string, number>;
  /** Per line: NaPTAN id → station index, for the stations on that line only. */
  stops: readonly ReadonlyMap<string, number>[];
  /** Per line: `${from}>${to}` (station indexes) → directed segment index. */
  segByPair: readonly ReadonlyMap<string, number>[];
  /** Per line: its pattern indexes. */
  linePatterns: readonly (readonly number[])[];
  /** Per segment: the segments of the same line that leave its `to` station. */
  next: readonly (readonly number[])[];
  /** Per line: station indexes where some pattern starts (termini and short-turn points). */
  starts: readonly ReadonlySet<number>[];
  /** Per line: station indexes where some pattern ends. */
  ends: readonly ReadonlySet<number>[];
  /** Line id → normalised alias → station index (`currentLocation` names, §5.9). */
  aliases: Readonly<Record<string, Readonly<Record<string, number>>>>;
}

export function loadNetwork(file: NetworkFile): Network {
  const nLines = file.lines.length;
  const lineIdx = new Map(file.lines.map((l, i) => [l.id, i]));
  const stops = Array.from({ length: nLines }, () => new Map<string, number>());
  file.stations.forEach((s, i) => {
    for (const li of s.lines) stops[li]?.set(s.id, i);
  });
  const segByPair = Array.from({ length: nLines }, () => new Map<string, number>());
  const leaving = new Map<string, number[]>();
  file.segments.forEach((seg, i) => {
    segByPair[seg.line]?.set(`${String(seg.from)}>${String(seg.to)}`, i);
    const key = `${String(seg.line)}:${String(seg.from)}`;
    const list = leaving.get(key);
    if (list) list.push(i);
    else leaving.set(key, [i]);
  });
  const next = file.segments.map(
    (seg) => leaving.get(`${String(seg.line)}:${String(seg.to)}`) ?? [],
  );
  const linePatterns = Array.from({ length: nLines }, (): number[] => []);
  const starts = Array.from({ length: nLines }, () => new Set<number>());
  const ends = Array.from({ length: nLines }, () => new Set<number>());
  file.patterns.forEach((p, i) => {
    linePatterns[p.line]?.push(i);
    const first = p.stations[0];
    const last = p.stations.at(-1);
    if (first !== undefined) starts[p.line]?.add(first);
    if (last !== undefined) ends[p.line]?.add(last);
  });
  return {
    hash: file.hash,
    lines: file.lines,
    stations: file.stations,
    segments: file.segments,
    patterns: file.patterns,
    lineIdx,
    stops,
    segByPair,
    linePatterns,
    next,
    starts,
    ends,
    aliases: file.aliases,
  };
}

/**
 * Same stop: the same station, or stations sharing a hub that the feed lists
 * one train under twice (Liverpool Street 910GLIVST and 910GLIVSTLL).
 */
export function sameStop(net: Network, a: number, b: number): boolean {
  if (a === b) return true;
  const parent = net.stations[a]?.parent;
  return parent !== undefined && parent === net.stations[b]?.parent;
}

/**
 * Whether a line's feed names journeys rather than trains (2026-12-19): the
 * Overground and Elizabeth line give each journey its own "vehicle" id, list
 * its origin at a placeholder ETA ≈ 50 s past however far off it leaves, and
 * keep listing stations a train has left. Elsewhere a due listing is a train
 * at the platform.
 */
export function journeyIds(net: Network, line: number): boolean {
  const mode = net.lines[line]?.mode;
  return mode === 'overground' || mode === 'elizabeth-line';
}

/** The directed segment from → to on a line, if the network has one. */
export function segmentOf(
  net: Network,
  line: number,
  from: number,
  to: number,
): number | undefined {
  return net.segByPair[line]?.get(`${String(from)}>${String(to)}`);
}
