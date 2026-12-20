// Next trains at one station (docs/SPEC.md §11, station sheet), from the
// poller's latest predictions per line. Pure: `now` is passed in; never an
// upstream call.

import type { Network, Prediction } from '@hum/engine';

/** One line's latest normalised predictions and when they were received. */
export interface LineBoard {
  at: number;
  preds: readonly Prediction[];
}

export interface BoardTrain {
  line: string;
  /** TfL's platform name, plain text ("Westbound - Platform 1"), or null. */
  platform: string | null;
  /** Destination station's name, or null when the network doesn't know it. */
  dest: string | null;
  /** Expected arrival, epoch ms on our clock. */
  eta: number;
  /** When the predictions were received, epoch ms. */
  at: number;
}

export interface Board {
  id: string;
  now: number;
  /** False when none of the station's lines has predictions yet. */
  live: boolean;
  trains: BoardTrain[];
}

/** Trains kept per line and platform. */
export const PER_PLATFORM = 4;
/** A train expected this long ago is still listed (it may be at the platform). */
export const PAST_MS = 30_000;

const byId = new WeakMap<Network, Map<string, number>>();

/** The station index for a NaPTAN id, or null. */
export function stationOf(net: Network, id: string): number | null {
  let m = byId.get(net);
  if (!m) {
    m = new Map(net.stations.map((s, i) => [s.id, i]));
    byId.set(net, m);
  }
  return m.get(id) ?? null;
}

export function board(
  net: Network,
  station: number,
  lines: ReadonlyMap<number, LineBoard>,
  now: number,
): Board {
  const st = net.stations[station];
  const out: Board = { id: st?.id ?? '', now, live: false, trains: [] };
  if (!st) return out;
  const all: BoardTrain[] = [];
  const seen = new Set<string>();
  for (const line of st.lines) {
    const lb = lines.get(line);
    if (!lb) continue;
    out.live = true;
    const id = net.lines[line]?.id ?? '';
    for (const p of lb.preds) {
      if (p.station !== station || p.eta < now - PAST_MS) continue;
      // The feed can list one train twice at a platform: keep its first entry.
      if (p.vehicle !== null) {
        const key = `${String(line)}|${p.platform ?? ''}|${p.vehicle}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      const dest = p.dest === null ? null : (net.stations[p.dest]?.name ?? null);
      all.push({ line: id, platform: p.platform, dest, eta: p.eta, at: lb.at });
    }
  }
  all.sort((a, b) => a.eta - b.eta);
  const count = new Map<string, number>();
  for (const t of all) {
    const key = `${t.line}|${t.platform ?? ''}`;
    const n = count.get(key) ?? 0;
    if (n >= PER_PLATFORM) continue;
    count.set(key, n + 1);
    out.trains.push(t);
  }
  return out;
}
