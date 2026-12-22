// Taps and clicks on the map (docs/SPEC.md §11): the nearest train or station
// dot opens its card or sheet, one at a time.

import type { Map as MapLibreMap } from 'maplibre-gl';
import type { LiveHandle } from '../live/live-layer.ts';
import type { StationSheet } from './station.ts';
import type { TrainCard } from './train.ts';

/** A tap this close to a train's dot (px) picks it. */
const HIT_PX = 14;
/** A train standing at a station is on its dot: the train wins unless the station is this much nearer. */
const PREFER_PX = 4;

export function startPicking(
  map: MapLibreMap,
  o: { live: () => LiveHandle | null; sheet: StationSheet; card: TrainCard },
): void {
  map.on('click', (e) => {
    const train = o.live()?.pick(e.lngLat, HIT_PX) ?? null;
    const station = o.sheet.at(e.point);
    if (train && (!station || train.distance <= station.distance + PREFER_PX)) {
      o.sheet.close();
      o.card.open(train.ref);
    } else if (station) {
      o.card.close();
      o.sheet.open(station.station);
    }
  });

  let overStation = false;
  map.on('mouseenter', 'station', () => {
    overStation = true;
  });
  map.on('mouseleave', 'station', () => {
    overStation = false;
  });
  map.on('mousemove', (e) => {
    const over = overStation || o.live()?.pick(e.lngLat, HIT_PX);
    map.getCanvas().style.cursor = over ? 'pointer' : '';
  });
}
