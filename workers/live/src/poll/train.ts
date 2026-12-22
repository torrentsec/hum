// One train's journey (docs/SPEC.md §11, train card), from the poller's latest
// predictions for its line: where it is going, its next stops, and how close
// the trains in front and behind are. Pure: `now` is passed in; never an
// upstream call.

import { buildTrips, type Network, type Prediction, type Stop, type Train } from '@hum/engine';
import { STALE_MS, type LineBoard } from './board.ts';

export interface CardStop {
  /** NaPTAN id. */
  id: string;
  platform: string | null;
  /** Expected arrival, epoch ms on our clock. */
  eta: number;
}

export interface TrainCard {
  id: number;
  now: number;
  /** False when the train is not running or its line has no recent predictions. */
  live: boolean;
  /** Line id, so a client never shows another train's journey after ids start over. */
  line: string | null;
  /** When the predictions were received, epoch ms. */
  at: number | null;
  /** Destination's NaPTAN id. */
  dest: string | null;
  /** Its branch, when the feed names one: "Bank". */
  via: string | null;
  stops: CardStop[];
  /** Seconds behind the train in front, and until the one behind, at one platform. */
  ahead: number | null;
  behind: number | null;
}

/** Listings this close at one platform are the same train (as in the engine's trips). */
const SAME_TRAIN_MS = 20_000;

export function noCard(id: number, now: number): TrainCard {
  return {
    id,
    now,
    live: false,
    line: null,
    at: null,
    dest: null,
    via: null,
    stops: [],
    ahead: null,
    behind: null,
  };
}

export function trainCard(
  net: Network,
  train: Readonly<Train>,
  lb: LineBoard | undefined,
  now: number,
): TrainCard {
  const out = noCard(train.id, now);
  const naptan = (st: number | null | undefined): string | null =>
    st == null ? null : (net.stations[st]?.id ?? null);
  out.line = net.lines[train.line]?.id ?? null;
  out.dest = naptan(train.dest);
  if (!lb || now - lb.at > STALE_MS) return out;
  out.live = true;
  out.at = lb.at;

  // Only this train's own listings (or, without a vehicle id, those for its
  // destination) are chained again: the same groups the tracker's trips came
  // from, so the keys are the same.
  const own = lb.preds.filter(
    (p) => p.vehicle === train.vehicle && (p.vehicle !== null || p.dest === train.dest),
  );
  const calls = (stops: readonly Stop[]): boolean =>
    stops.some((s) => s.stations.includes(train.n));
  const trips = buildTrips(own, net).filter((t) => calls(t.stops));
  const trip = trips.find((t) => t.key === train.key) ?? (train.vehicle ? trips[0] : undefined);
  if (!trip) return out;
  out.dest = naptan(trip.dest) ?? out.dest;
  out.via = own.find((p) => p.via !== undefined && p.dest === trip.dest)?.via ?? null;

  const platformOf = (s: Stop): string | null => {
    const at = own.filter((p) => s.stations.includes(p.station) && p.platform !== null);
    return (at.find((p) => p.eta === s.eta) ?? at[0])?.platform ?? null;
  };
  const stops = trip.stops.map((s) => ({ s, platform: platformOf(s) }));
  // The feed's times can be out of order by seconds along a trip (§5.2): never show one going back.
  let eta = 0;
  for (const { s, platform } of stops) {
    eta = Math.max(eta, s.eta);
    const id = naptan(s.stations[0]);
    if (id !== null) out.stops.push({ id, platform, eta });
  }

  // Neighbours on the same track: other trains at the same platform. The one
  // behind shows at the next stop; the one in front has left it, so it is found
  // at the first stop ahead that still lists it.
  const others = (s: Stop, platform: string | null): Prediction[] =>
    platform === null
      ? []
      : lb.preds.filter(
          (p) =>
            p.platform === platform &&
            s.stations.includes(p.station) &&
            (p.vehicle === null || p.vehicle !== train.vehicle),
        );
  for (const [i, { s, platform }] of stops.entries()) {
    const gaps = others(s, platform).map((p) => p.eta - s.eta);
    const after = gaps.filter((g) => g > SAME_TRAIN_MS);
    if (i === 0 && after.length > 0) out.behind = Math.round(Math.min(...after) / 1000);
    const before = gaps.filter((g) => g < -SAME_TRAIN_MS);
    if (before.length > 0) {
      out.ahead = Math.round(-Math.max(...before) / 1000);
      break;
    }
  }
  return out;
}
