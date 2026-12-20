// Warm-up at module load (docs/SPEC.md §4.4): build the travel-time index and
// run the engine over made-up predictions, so that V8 has compiled it before
// the first real poll. A fresh isolate's first poll of the Northern line took
// 21 ms; after this, ≤ 7 ms (2026-12-20). Module load has its own CPU limit
// (1 s), separate from the 10 ms per invocation.

import {
  buildTrips,
  DeltaEncoder,
  emptyDropped,
  normalise,
  prepareTravel,
  project,
  snapshot,
  Tracker,
  type Network,
} from '@hum/engine';

/** A fixed time: at module load a Worker's clock reads 0. */
const BASE = Date.parse('2026-12-19T15:43:00Z');
/** Lines of each kind: tube with vehicle ids, DLR without, an Overground line's journeys. */
const WARM_LINES = ['victoria', 'dlr', 'mildmay'];

/** The `currentLocation` forms the feed uses (§5.9), so the parser's every branch is compiled. */
function where(i: number, here: string, before: string): string {
  switch (i % 8) {
    case 0:
      return `Between ${before} and ${here}`;
    case 1:
      return `At ${here} Platform 2`;
    case 2:
      return 'At Platform';
    case 3:
      return `Approaching ${here}`;
    case 4:
      return `Left ${before}`;
    case 5:
      return `North of ${here}`;
    case 6:
      return `Reversing Between ${before} and ${here}`;
    default:
      return '';
  }
}

/**
 * TfL-shaped arrivals for one line at `now`: a train every 3 stations of each
 * pattern, each listing its next 6 stations at scheduled times from `BASE`,
 * with some noise, a second listing on another platform and blank fields, as
 * the feed has.
 */
export function synthetic(net: Network, lineId: string, now: number): unknown[] {
  const line = net.lineIdx.get(lineId);
  if (line === undefined) return [];
  const out: unknown[] = [];
  const stamp = new Date(now).toISOString();
  for (const pi of (net.linePatterns[line] ?? []).slice(0, 4)) {
    const p = net.patterns[pi];
    if (!p) continue;
    const cum = [0];
    for (const seg of p.segs) cum.push((cum.at(-1) ?? 0) + (net.segments[seg]?.runS ?? 0));
    const dest = net.stations[p.stations.at(-1) ?? -1]?.id ?? '';
    for (let k = 0; k + 1 < p.stations.length; k += 3) {
      const vehicle = lineId === 'dlr' ? '' : `9${String(pi)}${String(k)}`;
      const before = net.stations[p.stations[k] ?? -1]?.name ?? '';
      for (let j = k + 1; j < Math.min(p.stations.length, k + 7); j++) {
        const st = net.stations[p.stations[j] ?? -1];
        if (!st) continue;
        const noise = (((j * 7919 + k * 104_729) % 61) - 30) * 1000;
        const eta = BASE + ((cum[j] ?? 0) - (cum[k] ?? 0) + 60) * 1000 + noise;
        const row = {
          lineId,
          naptanId: st.id,
          expectedArrival: new Date(eta).toISOString(),
          timestamp: stamp,
          vehicleId: vehicle,
          direction: j % 5 === 0 ? '' : p.dir,
          destinationNaptanId: k % 9 === 6 ? '' : dest,
          platformName: `Platform ${String(1 + (j % 2))}`,
          currentLocation: j === k + 1 ? where(k / 3 + pi, st.name, before) : '',
        };
        out.push(row);
        if (j === k + 2)
          out.push({
            ...row,
            platformName: 'Platform 3',
            expectedArrival: new Date(eta + 9_000).toISOString(),
          });
      }
    }
  }
  return out;
}

/** Runs the engine path a slice and a merge take, a few times over. Returns the predictions run. */
export function warmUp(net: Network, rounds = 3): number {
  prepareTravel(net);
  let n = 0;
  for (let r = 0; r < rounds; r++) {
    const tracker = new Tracker(net);
    const encoder = new DeltaEncoder();
    for (let k = 0; k < 2; k++) {
      const now = BASE + k * 30_000;
      for (const id of WARM_LINES) {
        const line = net.lineIdx.get(id);
        if (line === undefined) continue;
        const body = JSON.parse(JSON.stringify(synthetic(net, id, now))) as unknown[];
        const preds = normalise(body, 0, now, net, emptyDropped());
        const res = tracker.update(buildTrips(preds, net), now, new Set([line]));
        n += preds.length;
        const trains = project(res.trains, (l) => tracker.lineTime(l), now + 5_000);
        const at = { seq: k, ts: now + 5_000 };
        JSON.stringify(snapshot(trains, { ...at, net: net.hash }));
        JSON.stringify(encoder.encode(trains, res.gone, at));
      }
    }
    JSON.stringify(tracker.save());
  }
  return n;
}
