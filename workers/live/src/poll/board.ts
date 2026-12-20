// Next trains at one station (docs/SPEC.md §11, station sheet), from the
// poller's latest predictions per line. Pure: `now` is passed in; never an
// upstream call.

import type { Network, Prediction } from '@hum/engine';
import type { Busy } from './crowd.ts';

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
  /** False when none of the station's lines has recent predictions. */
  live: boolean;
  trains: BoardTrain[];
  /** How busy the station is (§13.2), or null: no data for it, or none recent. */
  busy: Busy | null;
}

/** Trains kept per line and platform. */
export const PER_PLATFORM = 4;
/** A train expected this long ago is still listed (it may be at the platform). */
export const PAST_MS = 30_000;
/**
 * A line's predictions older than this are not shown: its polls have been
 * failing for six windows or more, so its times would count down unchecked.
 */
export const STALE_MS = 3 * 60_000;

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
  const out: Board = { id: st?.id ?? '', now, live: false, trains: [], busy: null };
  if (!st) return out;
  const all: { t: BoardTrain; vehicle: string | null }[] = [];
  for (const line of st.lines) {
    const lb = lines.get(line);
    if (!lb || now - lb.at > STALE_MS) continue;
    out.live = true;
    const id = net.lines[line]?.id ?? '';
    for (const p of lb.preds) {
      if (p.station !== station || p.eta < now - PAST_MS) continue;
      const dest = p.dest === null ? null : (net.stations[p.dest]?.name ?? null);
      all.push({
        t: { line: id, platform: p.platform, dest, eta: p.eta, at: lb.at },
        vehicle: p.vehicle,
      });
    }
  }
  all.sort((a, b) => a.t.eta - b.t.eta);
  // The feed can list one train twice (twice at a platform, or at two): keep its
  // soonest. DLR trains carry no vehicle id, so theirs cannot be matched.
  const seen = new Set<string>();
  const count = new Map<string, number>();
  for (const { t, vehicle } of all) {
    if (vehicle !== null) {
      const v = `${t.line}|${vehicle}`;
      if (seen.has(v)) continue;
      seen.add(v);
    }
    const key = `${t.line}|${t.platform ?? ''}`;
    const n = count.get(key) ?? 0;
    if (n >= PER_PLATFORM) continue;
    count.set(key, n + 1);
    out.trains.push(t);
  }
  return out;
}
