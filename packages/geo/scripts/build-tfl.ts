// Builds apps/web/public/geo/network.v1.json from the Route/Sequence downloads
// in fixtures/raw/route-sequence/ and the OpenStreetMap track in fixtures/raw/osm/
// (run fetch:tfl and fetch:osm first). Offline and repeatable.
// Run: pnpm --filter @hum/geo build:tfl

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { buildAliases } from '../src/aliases.ts';
import { normaliseName } from '../src/names.ts';
import type { NetworkFile } from '../src/network.ts';
import { parseOverpass } from '../src/osm/overpass.ts';
import { lineTrack, TrackGraph, type LineTrack } from '../src/osm/track.ts';
import { buildTflNetwork } from '../src/tfl/build.ts';
import { TFL_LINES } from '../src/tfl/lines.ts';
import { parseRouteSequence } from '../src/tfl/route-sequence.ts';
import { OSM_DIR, OUT_DIR, RAW_DIR } from './paths.ts';

/** SPEC §6.5: TfL + NR together must stay under this, gzipped. */
const BUDGET_GZ = 300 * 1024;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

// Provenance hashes are taken from the files as read, not from the manifests, so a
// fetch that failed part-way can't leave the wrong version recorded.
const { date: tflDate } = JSON.parse(readFileSync(join(RAW_DIR, 'manifest.json'), 'utf8')) as {
  date: string;
};
const tflFiles = TFL_LINES.map((line) => {
  const text = readFileSync(join(RAW_DIR, `${line.id}.json`), 'utf8');
  return { line, text, sha: sha256(text) };
});
const inputs = tflFiles.map(({ line, text }) => ({
  line,
  data: parseRouteSequence(JSON.parse(text)),
}));

const { date: osmDate } = JSON.parse(readFileSync(join(OSM_DIR, 'manifest.json'), 'utf8')) as {
  date: string;
};
const osmText = readFileSync(join(OSM_DIR, 'london-rail.json'), 'utf8');
const rail = parseOverpass(JSON.parse(osmText));
const graph = new TrackGraph(rail);
const tracks = new Map<string, LineTrack>(TFL_LINES.map((l) => [l.id, lineTrack(rail, l)]));
// A line with no matching route relation would drift onto any parallel track.
const unmatched = TFL_LINES.filter((l) => (tracks.get(l.id)?.routes ?? 0) === 0);
if (unmatched.length > 0) {
  throw new Error(
    `no OSM route relation matches ${unmatched.map((l) => l.id).join(', ')}: check isLineRoute`,
  );
}
const built = buildTflNetwork(inputs, {
  track: (line, a, b) => {
    const track = tracks.get(line.id);
    return track ? graph.route(track, a, b) : null;
  },
});

const ver = sha256(tflFiles.map((f) => `${f.line.id}:${f.sha}`).join('\n')).slice(0, 12);

const network: NetworkFile = {
  v: 1,
  hash: '',
  sources: [
    { src: 'tfl-route-sequence', date: tflDate, ver },
    { src: 'osm', date: osmDate, ver: sha256(osmText).slice(0, 12) },
  ],
  licence: 'ODbL-1.0',
  attribution: ['Powered by TfL Open Data', '© OpenStreetMap contributors'],
  lines: built.lines,
  stations: built.stations,
  segments: built.segments,
  geoms: built.geoms,
  patterns: built.patterns,
  aliases: buildAliases(built.lines, built.stations),
};
network.hash = sha256(JSON.stringify(network)).slice(0, 12);

// Every segment must start and end exactly on its stations' points (SPEC §5.1).
const endsOff = network.segments.filter((seg) => {
  const g = network.geoms[seg.geom] ?? [];
  const n = g.length;
  const [x0, y0, x1, y1] = seg.rev
    ? [g[n - 2], g[n - 1], g[0], g[1]]
    : [g[0], g[1], g[n - 2], g[n - 1]];
  const from = network.stations[seg.from];
  const to = network.stations[seg.to];
  return x0 !== from?.lon || y0 !== from?.lat || x1 !== to?.lon || y1 !== to?.lat;
});

// Station names that normalise alike on one line: `currentLocation` can't tell them apart.
const collisions: string[] = [];
network.lines.forEach((line, li) => {
  const byName = new Map<string, string[]>();
  for (const st of network.stations) {
    if (!st.lines.includes(li)) continue;
    const key = normaliseName(st.name);
    byName.set(key, [...(byName.get(key) ?? []), st.name]);
  }
  for (const [key, names] of byName) {
    if (names.length > 1) collisions.push(`  ${line.id} "${key}": ${names.join(' | ')}`);
  }
});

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
    `segments not ending on their stations: ${endsOff.length}`,
    `geometries with no length: ${report.zeroLength.length}`,
    ...report.zeroLength.map((z) => `  ${z.line} ${z.from} → ${z.to}`),
    `station names that normalise alike on one line: ${collisions.length}`,
    ...collisions,
    `straight fallbacks: ${report.straight.length}`,
    ...report.straight.map((s) => `  ${s.line} ${s.from} → ${s.to} (${s.m} m)`),
    `long detours: ${report.detours.length}`,
    ...report.detours.map((d) => `  ${d.line} ${d.from} → ${d.to}: ${d.m} m vs ${d.straightM} m`),
    `skipped routes: ${report.skippedRoutes.length}`,
    ...report.skippedRoutes.map((r) => `  ${r.line} "${r.name}": ${r.missing.join(', ')}`),
    `colours not yet checked against TfL's standard: ${report.uncheckedColours.join(', ') || 'none'}`,
  ].join('\n'),
);
if (endsOff.length > 0) {
  console.error('segments must end on their station points (SPEC §5.1)');
  process.exitCode = 1;
}
if (report.zeroLength.length > 0) {
  console.error('geometries with no length would give NaN positions: fix the stations');
  process.exitCode = 1;
}
if (gz > BUDGET_GZ) {
  console.error('over the size budget: switch geometry to encoded polylines (SPEC §6.5)');
  process.exitCode = 1;
}
