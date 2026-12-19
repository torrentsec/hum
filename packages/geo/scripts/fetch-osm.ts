// Downloads London's rail track from OpenStreetMap (Overpass API, one query) into
// fixtures/raw/osm/ (gitignored): railway=rail|subway|light_rail|tram ways with
// their node ids and geometry, and the route relations that say which line uses
// which ways. Used for the network's track geometry (docs/SPEC.md §6.1, §6.2).
// Data © OpenStreetMap contributors, ODbL (SPEC §9).
// Run: pnpm --filter @hum/geo fetch:osm

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OSM_DIR } from './paths.ts';

/**
 * South, west, north, east. Greater London plus about 2 km (SPEC §6.2), and the two
 * places the TfL network leaves it: the Elizabeth line out to Reading and the
 * Metropolitan line out to Amersham and Chesham.
 */
const BOXES = ['51.26,-0.56,51.72,0.37', '51.43,-1.00,51.55,-0.55', '51.63,-0.66,51.72,-0.55'];

/** The main instance first; the mirrors run the same software on the same data. */
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

const TRACK = '["railway"~"^(rail|subway|light_rail|tram)$"]';
/** Running lines; yards, sidings, spurs and industrial track are left out… */
const WAYS = `way${TRACK}["service"!~"^(yard|siding|spur)$"]["usage"!="industrial"]`;
/** …unless a route relation uses them (the Heathrow Terminal 4 loop, for one). */
const MEMBER_WAYS = `way(r.routes)${TRACK}`;
const RELS = 'rel["type"="route"]["route"~"^(subway|train|light_rail|tram)$"]';
const inBoxes = (filter: string): string => BOXES.map((b) => `${filter}(${b});`).join(' ');

const query = `[out:json][timeout:300];
(${inBoxes(RELS)})->.routes;
(${inBoxes(WAYS)} ${inBoxes(MEMBER_WAYS)})->.tracks;
.tracks out body geom qt;
.routes out body qt;`;

/** Attempts over all endpoints, with a pause between rounds. */
const ROUNDS = 3;
const PAUSE_MS = 30_000;

async function download(): Promise<{ endpoint: string; text: string }> {
  const failures: string[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    if (round > 0) await new Promise((r) => setTimeout(r, PAUSE_MS * round));
    for (const endpoint of ENDPOINTS) {
      const got = await attempt(endpoint, failures);
      if (got !== null) return { endpoint, text: got };
    }
  }
  throw new Error(`overpass failed everywhere:\n${failures.join('\n')}`);
}

async function attempt(endpoint: string, failures: string[]): Promise<string | null> {
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'user-agent': 'hum-geo-build/0.1 (offline map build; one query per run)',
      },
      body: new URLSearchParams({ data: query }),
      signal: AbortSignal.timeout(400_000),
    });
    const text = await res.text();
    // Overpass reports a failed query inside a 200 body: an HTML page, or a JSON
    // remark when it ran out of time or memory.
    const json = text.trimStart().startsWith('{');
    if (res.ok && json && !text.includes('"remark": "runtime error')) return text;
    failures.push(`${endpoint}: HTTP ${String(res.status)} ${text.slice(0, 200)}`);
  } catch (err) {
    failures.push(`${endpoint}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return null;
}

mkdirSync(OSM_DIR, { recursive: true });
const started = Date.now();
const { endpoint, text } = await download();
writeFileSync(join(OSM_DIR, 'london-rail.json'), text);
const fetched = new Date().toISOString();
const sha256 = createHash('sha256').update(text).digest('hex');
writeFileSync(
  join(OSM_DIR, 'manifest.json'),
  `${JSON.stringify({ fetched, date: fetched.slice(0, 10), endpoint, bytes: text.length, sha256, query }, null, 2)}\n`,
);
console.info(
  `saved ${(text.length / 1024 / 1024).toFixed(1)} MB from ${new URL(endpoint).host} in ${Math.round((Date.now() - started) / 1000)} s`,
);
