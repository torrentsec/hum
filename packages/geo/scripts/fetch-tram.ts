// Downloads the tram timetable (docs/SPEC.md §5.6) from each stop where a tram
// pattern starts, both directions, into fixtures/raw/tram-timetable/ (gitignored),
// with a manifest. Needs network.v1.json (build:tfl) for the stops.
// Run: pnpm --filter @hum/geo fetch:tram   (anonymous; TFL_APP_KEY used if set)

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NetworkFile } from '../src/network.ts';
import { OUT_DIR, TRAM_DIR } from './paths.ts';

const base = 'https://api.tfl.gov.uk';
const key = process.env['TFL_APP_KEY'] ?? '';

const net = JSON.parse(readFileSync(join(OUT_DIR, 'network.v1.json'), 'utf8')) as NetworkFile;
const tram = net.lines.findIndex((l) => l.id === 'tram');
if (tram < 0) throw new Error('network.v1.json has no tram line');
const starts = [
  ...new Set(net.patterns.filter((p) => p.line === tram).map((p) => p.stations[0] ?? -1)),
]
  .map((i) => net.stations[i]?.id ?? '')
  .filter((id) => id !== '')
  .sort();

mkdirSync(TRAM_DIR, { recursive: true });
const files: Record<string, { bytes: number; sha256: string }> = {};
for (const stop of starts) {
  for (const direction of ['inbound', 'outbound']) {
    const url = new URL(`/Line/tram/Timetable/${stop}`, base);
    url.searchParams.set('direction', direction);
    if (key !== '') url.searchParams.set('app_key', key);
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    // A terminus has no departures in the direction that ends there: 404.
    if (res.status === 404) {
      console.info(`${stop} ${direction}: none`);
      continue;
    }
    if (!res.ok) throw new Error(`${stop} ${direction}: HTTP ${String(res.status)}`);
    const text = await res.text();
    const name = `${stop}-${direction}.json`;
    writeFileSync(join(TRAM_DIR, name), text);
    files[name] = { bytes: text.length, sha256: createHash('sha256').update(text).digest('hex') };
    console.info(`${name}: ${String(Math.round(text.length / 1024))} KB`);
  }
}
const fetched = new Date().toISOString();
writeFileSync(
  join(TRAM_DIR, 'manifest.json'),
  `${JSON.stringify({ fetched, date: fetched.slice(0, 10), files }, null, 2)}\n`,
);
console.info(`saved ${String(Object.keys(files).length)} timetables to ${TRAM_DIR}`);
