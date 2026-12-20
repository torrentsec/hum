// Builds apps/web/public/geo/headways.v1.json (docs/SPEC.md §5.8) from the line
// timetables in fixtures/raw/line-timetable/ (run fetch:headways first) and the
// current network.v1.json. Offline and repeatable; rebuild after build:tfl.
// Run: pnpm --filter @hum/geo build:headways

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { NetworkFile } from '../src/network.ts';
import { buildHeadways, HEADWAY_DAYS, type HeadwayFile } from '../src/tfl/headways.ts';
import { LINE_TT_DIR, OUT_DIR } from './paths.ts';

const net = JSON.parse(readFileSync(join(OUT_DIR, 'network.v1.json'), 'utf8')) as NetworkFile;
const manifest = JSON.parse(readFileSync(join(LINE_TT_DIR, 'manifest.json'), 'utf8')) as {
  date: string;
  files: Record<string, { sha256: string }>;
};
const names = Object.keys(manifest.files).sort();
const texts = names.map((n) => readFileSync(join(LINE_TT_DIR, n), 'utf8'));
const ver = createHash('sha256')
  .update(
    texts
      .map((t, i) => `${names[i] ?? ''}:${createHash('sha256').update(t).digest('hex')}`)
      .join('\n'),
  )
  .digest('hex')
  .slice(0, 12);

const { days, report } = buildHeadways(
  texts.map((t) => JSON.parse(t) as unknown),
  {
    lines: new Map(net.lines.map((l, i) => [l.id, i])),
    stations: new Map(net.stations.map((s, i) => [s.id, i])),
    segments: net.segments,
  },
);
if (report.unknownStops.length > 0)
  throw new Error(`stops the network does not have: ${report.unknownStops.join(', ')}`);
const file: HeadwayFile = { v: 1, net: net.hash, date: manifest.date, ver, days };
const text = `${JSON.stringify(file)}\n`;
writeFileSync(join(OUT_DIR, 'headways.v1.json'), text);

const segName = (s: number): string => {
  const seg = net.segments[s];
  if (!seg) return String(s);
  return `${net.lines[seg.line]?.id ?? '?'} ${net.stations[seg.from]?.name ?? '?'} → ${net.stations[seg.to]?.name ?? '?'}`;
};
const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
/** A few segments' trains per hour at 08:00 and 13:00 on Mon–Thu, as a sanity check. */
const sample = ['victoria', 'northern', 'district', 'dlr', 'waterloo-city']
  .map((id) => {
    const line = net.lines.findIndex((l) => l.id === id);
    const tph = bytes(days.monThu.tph);
    let best = -1;
    let most = 0;
    net.segments.forEach((s, i) => {
      const v = tph[i * 24 + 4] ?? 0;
      if (s.line === line && v > most) {
        most = v;
        best = i;
      }
    });
    return best < 0
      ? `${id}: none`
      : `${segName(best)}: 08:00 ${String(most)}/h, 13:00 ${String(tph[best * 24 + 9] ?? 0)}/h`;
  })
  .join('\n  ');
const covered = new Set<number>();
for (const day of HEADWAY_DAYS)
  for (let i = 0; i < days[day].span.length; i += 3) covered.add(days[day].span[i] ?? -1);
const byMode = new Map<string, [number, number]>();
net.segments.forEach((s, i) => {
  const mode = net.lines[s.line]?.mode ?? '?';
  const [have, all] = byMode.get(mode) ?? [0, 0];
  byMode.set(mode, [have + (covered.has(i) ? 1 : 0), all + 1]);
});
console.info(
  [
    `headways ${ver} for network ${net.hash}, timetables of ${manifest.date}`,
    `segments with trains: ${[...byMode].map(([m, [h, a]]) => `${m} ${String(h)}/${String(a)}`).join(', ')}`,
    `journeys (dropped as through trains): ${HEADWAY_DAYS.map((d) => `${d} ${String(report.listed[d])} (${String(report.dropped[d])})`).join(', ')}`,
    `busiest segment per line, Mon–Thu:\n  ${sample}`,
    report.unknownDays.length > 0 ? `ignored day types: ${report.unknownDays.join(', ')}` : '',
    report.noPath.length > 0
      ? `no path between consecutive stops: ${report.noPath
          .map((k) => {
            const [line, pair] = k.split(':');
            const [a, b] = (pair ?? '').split('>').map(Number);
            return `${net.lines[Number(line)]?.id ?? '?'} ${net.stations[a ?? -1]?.name ?? '?'} → ${net.stations[b ?? -1]?.name ?? '?'}`;
          })
          .join('; ')}`
      : '',
    `size ${String(Math.round(text.length / 1024))} KB, ${String(Math.round(gzipSync(text).length / 1024))} KB gzipped`,
  ]
    .filter((l) => l !== '')
    .join('\n'),
);
