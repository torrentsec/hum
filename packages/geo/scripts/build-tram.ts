// Builds apps/web/public/geo/trams.v1.json (docs/SPEC.md §5.6) from the tram
// timetables in fixtures/raw/tram-timetable/ (run fetch:tram first) and the
// current network.v1.json. Offline and repeatable; rebuild after build:tfl.
// Run: pnpm --filter @hum/geo build:tram

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { NetworkFile } from '../src/network.ts';
import { buildTrams, type TramFile } from '../src/tfl/tram.ts';
import { OUT_DIR, TRAM_DIR } from './paths.ts';

const net = JSON.parse(readFileSync(join(OUT_DIR, 'network.v1.json'), 'utf8')) as NetworkFile;
const tram = net.lines.findIndex((l) => l.id === 'tram');
if (tram < 0) throw new Error('network.v1.json has no tram line');
const stops = new Map<string, number>();
net.stations.forEach((s, i) => {
  if (s.lines.includes(tram)) stops.set(s.id, i);
});
const pairs = new Set(
  net.segments.filter((s) => s.line === tram).map((s) => `${String(s.from)}>${String(s.to)}`),
);

const manifest = JSON.parse(readFileSync(join(TRAM_DIR, 'manifest.json'), 'utf8')) as {
  date: string;
  files: Record<string, { sha256: string }>;
};
const names = Object.keys(manifest.files).sort();
const texts = names.map((n) => readFileSync(join(TRAM_DIR, n), 'utf8'));
const ver = createHash('sha256')
  .update(
    texts
      .map((t, i) => `${names[i] ?? ''}:${createHash('sha256').update(t).digest('hex')}`)
      .join('\n'),
  )
  .digest('hex')
  .slice(0, 12);

const { routes, days, report } = buildTrams({
  answers: texts.map((t) => JSON.parse(t) as unknown),
  stops,
  segment: (a, b) => pairs.has(`${String(a)}>${String(b)}`),
});
const file: TramFile = { v: 1, net: net.hash, date: manifest.date, ver, routes, days };
const text = `${JSON.stringify(file)}\n`;
writeFileSync(join(OUT_DIR, 'trams.v1.json'), text);

/** Trams on the move (or at their last stop) at local minute `m` of a day type. */
const running = (list: number[], m: number): number => {
  let n = 0;
  for (let i = 0; i + 1 < list.length; i += 2) {
    const r = routes[list[i + 1] ?? -1];
    const end = (list[i] ?? 0) + (r?.mins[r.mins.length - 1] ?? 0);
    if ((list[i] ?? 0) <= m && m <= end) n++;
  }
  return n;
};
console.info(
  [
    `trams ${ver} for network ${net.hash}: ${String(routes.length)} routes, departures ` +
      `weekday ${String(days.weekday.length / 2)}, Saturday ${String(days.saturday.length / 2)}, ` +
      `Sunday ${String(days.sunday.length / 2)}`,
    `dropped as trams passing another start: weekday ${String(report.dropped.weekday)} of ` +
      `${String(report.listed.weekday)}, Saturday ${String(report.dropped.saturday)} of ` +
      `${String(report.listed.saturday)}, Sunday ${String(report.dropped.sunday)} of ${String(report.listed.sunday)}`,
    `running: weekday 08:00 ${String(running(days.weekday, 480))}, 12:00 ${String(running(days.weekday, 720))}, ` +
      `Saturday 14:00 ${String(running(days.saturday, 840))}, Sunday 10:00 ${String(running(days.sunday, 600))}`,
    report.unknownDays.length > 0 ? `ignored day types: ${report.unknownDays.join(', ')}` : '',
    `size ${String(Math.round(text.length / 1024))} KB, ${String(Math.round(gzipSync(text).length / 1024))} KB gzipped`,
  ]
    .filter((l) => l !== '')
    .join('\n'),
);
