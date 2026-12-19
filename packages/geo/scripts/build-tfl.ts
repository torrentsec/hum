// Builds apps/web/public/geo/network.v1.json from the Route/Sequence downloads
// in fixtures/raw/route-sequence/ and the OpenStreetMap track in fixtures/raw/osm/
// (run fetch:tfl and fetch:osm first). Offline and repeatable.
// Run: pnpm --filter @hum/geo build:tfl

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { buildAliases } from '../src/aliases.ts';
import type { NetworkFile } from '../src/network.ts';
import { parseOverpass } from '../src/osm/overpass.ts';
import { lineTrack, TrackGraph, type LineTrack } from '../src/osm/track.ts';
import { buildTflNetwork } from '../src/tfl/build.ts';
import { TFL_LINES } from '../src/tfl/lines.ts';
import { parseRouteSequence } from '../src/tfl/route-sequence.ts';
import { OSM_DIR, OUT_DIR, RAW_DIR } from './paths.ts';

/** SPEC §6.5: TfL + NR together must stay under this, gzipped. */
const BUDGET_GZ = 300 * 1024;

interface Manifest {
  date: string;
  files: Record<string, { sha256: string }>;
}

const manifest = JSON.parse(readFileSync(join(RAW_DIR, 'manifest.json'), 'utf8')) as Manifest;
const inputs = TFL_LINES.map((line) => ({
  line,
  data: parseRouteSequence(JSON.parse(readFileSync(join(RAW_DIR, `${line.id}.json`), 'utf8'))),
}));

const osmManifest = JSON.parse(readFileSync(join(OSM_DIR, 'manifest.json'), 'utf8')) as {
  date: string;
  sha256: string;
};
const rail = parseOverpass(JSON.parse(readFileSync(join(OSM_DIR, 'london-rail.json'), 'utf8')));
const graph = new TrackGraph(rail);
const tracks = new Map<string, LineTrack>(TFL_LINES.map((l) => [l.id, lineTrack(rail, l)]));
const built = buildTflNetwork(inputs, {
  track: (line, a, b) => {
    const track = tracks.get(line.id);
    return track ? graph.route(track, a, b) : null;
  },
});

const ver = createHash('sha256')
  .update(TFL_LINES.map((l) => `${l.id}:${manifest.files[l.id]?.sha256 ?? 'missing'}`).join('\n'))
  .digest('hex')
  .slice(0, 12);

const network: NetworkFile = {
  v: 1,
  hash: '',
  sources: [
    { src: 'tfl-route-sequence', date: manifest.date, ver },
    { src: 'osm', date: osmManifest.date, ver: osmManifest.sha256.slice(0, 12) },
  ],
  lines: built.lines,
  stations: built.stations,
  segments: built.segments,
  geoms: built.geoms,
  patterns: built.patterns,
  aliases: buildAliases(built.lines, built.stations),
};
network.hash = createHash('sha256').update(JSON.stringify(network)).digest('hex').slice(0, 12);

const text = `${JSON.stringify(network)}\n`;
mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(join(OUT_DIR, 'network.v1.json'), text);

const gz = gzipSync(text).length;
const { report } = built;
console.info(
  [
    `network ${network.hash}: ${network.lines.length} lines, ${network.stations.length} stations, ` +
      `${network.segments.length} segments, ${network.geoms.length} geometries, ` +
      `${network.patterns.length} patterns (${network.patterns.filter((p) => p.night).length} night)`,
    `size ${Math.round(text.length / 1024)} KB, ${Math.round(gz / 1024)} KB gzipped ` +
      `(budget ${BUDGET_GZ / 1024} KB for TfL + NR)`,
    `osm track: ${rail.ways.length} ways, ${graph.nodeCount} nodes, ${graph.edgeCount} edges ` +
      `(${rail.skipped} elements skipped); route relations per line: ` +
      TFL_LINES.map((l) => `${l.id} ${tracks.get(l.id)?.routes ?? 0}`).join(', '),
    `pairs on osm track: ${report.osm}, on TfL lineStrings: ${report.osmMissing.length}`,
    ...report.osmMissing.map((s) => `  ${s.line} ${s.from} → ${s.to}`),
    `straight fallbacks: ${report.straight.length}`,
    ...report.straight.map((s) => `  ${s.line} ${s.from} → ${s.to} (${s.m} m)`),
    `long detours: ${report.detours.length}`,
    ...report.detours.map((d) => `  ${d.line} ${d.from} → ${d.to}: ${d.m} m vs ${d.straightM} m`),
    `skipped routes: ${report.skippedRoutes.length}`,
    ...report.skippedRoutes.map((r) => `  ${r.line} "${r.name}": ${r.missing.join(', ')}`),
    `colours not yet checked against TfL's standard: ${report.uncheckedColours.join(', ') || 'none'}`,
  ].join('\n'),
);
if (gz > BUDGET_GZ) {
  console.error('over the size budget: switch geometry to encoded polylines (SPEC §6.5)');
  process.exitCode = 1;
}
