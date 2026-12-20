// Downloads /Line/{id}/Timetable/{stop}?direction= for every pattern start of
// every line except trams (they have their own file, §5.6), for the gap-heat
// headways (docs/SPEC.md §5.8). Raw answers go to fixtures/raw/line-timetable/
// (gitignored) with a manifest; build:headways reads them offline.
// Run: pnpm --filter @hum/geo fetch:headways   (anonymous; TFL_APP_KEY used if set)

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { NetworkFile } from '../src/network.ts';
import { LINE_TT_DIR, OUT_DIR } from './paths.ts';

const base = 'https://api.tfl.gov.uk';
const key = process.env['TFL_APP_KEY'] ?? '';
/** Anonymous callers get about 50 requests a minute. */
const PAUSE_MS = key === '' ? 1300 : 150;

const net = JSON.parse(readFileSync(join(OUT_DIR, 'network.v1.json'), 'utf8')) as NetworkFile;
const starts = new Map<string, { line: string; stop: string; dir: string }>();
for (const p of net.patterns) {
  const line = net.lines[p.line];
  const stop = net.stations[p.stations[0] ?? -1]?.id;
  // A pattern without a direction can't be asked for (HTTP 400).
  if (!line || line.mode === 'tram' || stop === undefined || p.dir === '') continue;
  starts.set(`${line.id}|${stop}|${p.dir}`, { line: line.id, stop, dir: p.dir });
}

mkdirSync(LINE_TT_DIR, { recursive: true });
const files: Record<string, { bytes: number; sha256: string }> = {};
const missing: string[] = [];
for (const { line, stop, dir } of [...starts.values()].sort((a, b) =>
  `${a.line}${a.stop}${a.dir}`.localeCompare(`${b.line}${b.stop}${b.dir}`),
)) {
  const url = new URL(`/Line/${line}/Timetable/${stop}`, base);
  url.searchParams.set('direction', dir);
  if (key !== '') url.searchParams.set('app_key', key);
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  await new Promise((r) => setTimeout(r, PAUSE_MS));
  const name = `${line}-${stop}-${dir}.json`;
  // ✅ 2026-12-20: the Elizabeth line and the six Overground lines answer 404 (no TfL timetable).
  if (res.status === 404) {
    missing.push(name);
    console.info(`${name}: none`);
    continue;
  }
  if (!res.ok) throw new Error(`${name}: HTTP ${String(res.status)}`);
  const text = await res.text();
  writeFileSync(join(LINE_TT_DIR, name), text);
  files[name] = { bytes: text.length, sha256: createHash('sha256').update(text).digest('hex') };
  console.info(`${name}: ${String(Math.round(text.length / 1024))} KB`);
}
const fetched = new Date().toISOString();
writeFileSync(
  join(LINE_TT_DIR, 'manifest.json'),
  `${JSON.stringify({ fetched, date: fetched.slice(0, 10), files, missing }, null, 2)}\n`,
);
console.info(
  `saved ${String(Object.keys(files).length)} timetables (${String(missing.length)} none) to ${LINE_TT_DIR}`,
);
