// Trams from the timetable (docs/SPEC.md §5.6): the live feed has none, so the
// client places them itself from trams.v1.json every few seconds. No server,
// no request beyond the static file.

import { loadTrams, scheduledTrams, type TramTimetable } from '@hum/engine';
import type { NetworkFile, TramFile } from '@hum/geo';
import type { TrainStore } from './trains.ts';

/** How often the scheduled trams are placed again (the dots glide in between). */
export const TRAM_REFRESH_MS = 10_000;

/** The tram timetable for this network build, or null (missing, or built for another network). */
export async function fetchTrams(url: string, net: NetworkFile): Promise<TramTimetable | null> {
  const res = await fetch(url);
  if (!res.ok) return null;
  return loadTrams((await res.json()) as TramFile, net);
}

/** Places the scheduled trams at `now` (client clock) in their own store. */
export function placeTrams(store: TrainStore, tt: TramTimetable, now: number): void {
  store.replace(scheduledTrams(tt, now), now, now);
}
