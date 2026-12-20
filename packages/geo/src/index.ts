// @hum/geo: build-time scripts that produce the network file (docs/SPEC.md §6),
// and the file's types for its readers (apps/web, services/ingest).
export type {
  NetLine,
  NetPattern,
  NetSegment,
  NetStation,
  NetworkFile,
  SourceRef,
} from './network.ts';
export type { Mode } from './tfl/lines.ts';
export type { DayType, TramFile } from './tfl/tram.ts';
// The normalisation behind the file's `aliases` keys: readers must use the same one.
export { normaliseName } from './names.ts';
