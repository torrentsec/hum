// @hum/engine: pure position logic (no I/O). Design: docs/SPEC.md §5.
// One poll: normalise → buildTrips → locate (resolve + place). The tracker
// across polls comes next (SPEC §5.2 step 5).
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
export { locate, type Located, type Locations } from './locate.ts';
export type { ResolveMemory } from './resolve.ts';
