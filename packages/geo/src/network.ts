// The committed network file, `apps/web/public/geo/network.v1.json`
// (docs/SPEC.md §5.1, §6.5). Read by the web client and by services/ingest's
// engine. Indexes refer to positions in the arrays of the same file.

import type { Mode } from './tfl/lines.ts';

/** Same shape as a log header's `tt` entry (SPEC §14.2). */
export interface SourceRef {
  src: string;
  date: string;
  ver: string;
}

export interface NetLine {
  id: string;
  mode: Mode;
  name: string;
  colour: string;
}

export interface NetStation {
  /** NaPTAN id, as in the arrivals feed's `naptanId`. */
  id: string;
  name: string;
  lon: number;
  lat: number;
  /** Line indexes serving this stop. */
  lines: number[];
  /** Hub id grouping this stop with others (e.g. `HUBKGX`), when TfL gives one. */
  parent?: string;
}

/** Directed: fraction 0 at `from`, 1 at `to`. Shares `geom` with its reverse. */
export interface NetSegment {
  line: number;
  from: number;
  to: number;
  geom: number;
  /** True when the geometry runs `to → from`. */
  rev: boolean;
  /** Length in metres. */
  m: number;
  /** Scheduled run time in seconds including the dwell at `to` (SPEC §6.4). */
  runS: number;
}

export interface NetPattern {
  line: number;
  dir: 'inbound' | 'outbound' | '';
  name: string;
  night: boolean;
  stations: number[];
  segs: number[];
}

export interface NetworkFile {
  v: 1;
  /** First 12 hex digits of the sha256 of this file with `hash` empty. */
  hash: string;
  sources: SourceRef[];
  /** The file's licence (it holds geometry derived from OpenStreetMap; SPEC §9). */
  licence: 'ODbL-1.0';
  /** Credits that travel with every copy of the file. */
  attribution: string[];
  lines: NetLine[];
  stations: NetStation[];
  segments: NetSegment[];
  /** Flat `[lon, lat, lon, lat, …]`, 5 decimal places. */
  geoms: number[][];
  patterns: NetPattern[];
  /** Per line id: normalised alternative name → station index (`currentLocation` matching, SPEC §5.9). */
  aliases: Record<string, Record<string, number>>;
}
