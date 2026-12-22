// @hum/engine: pure position logic (no I/O). Design: docs/SPEC.md §5.
// Per poll: normalise → buildTrips → Tracker.update (locate: resolve + place,
// then matching, smoothing and holds across polls; SPEC §5.2) → snapshot and
// DeltaEncoder for the push (§8).
export { loadNetwork, journeyIds, type Network } from './network.ts';
export {
  clockOffset,
  emptyDropped,
  normalise,
  type ArrivalsResponse,
  type Dropped,
  type Prediction,
} from './normalise.ts';
export { buildTrips, type Stop, type Trip } from './trips.ts';
export { prepareTravel } from './travel.ts';
export { locate, type Located, type Locations } from './locate.ts';
export type { ResolveMemory } from './resolve.ts';
export {
  FLAG_DWELL,
  FLAG_STALE,
  FLAG_UNCERTAIN,
  flagsOf,
  Tracker,
  type Arrival,
  type TrackerState,
  type TrackResult,
  type Train,
} from './tracker.ts';
export { parseLocation, type Location } from './location.ts';
export {
  GapHeat,
  heatLevel,
  loadHeadways,
  serviceTime,
  type Headways,
  type LineState,
} from './heat.ts';
export {
  FLAG_SCHEDULED,
  loadTrams,
  londonTime,
  scheduledTrams,
  tramJourney,
  tramsAt,
  type LondonTime,
  type TramCall,
  type TramJourney,
  type TramTimetable,
} from './trams.ts';
export { complexes, complexOf, REACHES, type Complex, type Complexes } from './complexes.ts';
export {
  DeltaEncoder,
  project,
  snapshot,
  type Delta,
  type Snapshot,
  type TrainTuple,
} from './wire.ts';
