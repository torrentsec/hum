// Builds apps/web/public/geo/diagram.v1.json (docs/SPEC.md §6.6), Hum's own
// schematic, from the current network.v1.json. Offline and repeatable (the search
// is seeded); about a minute. Rebuild after build:tfl.
// Run: pnpm --filter @hum/geo build:diagram [steps] [seed]

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { complexes } from '../../engine/src/complexes.ts';
import { buildDiagram } from '../src/diagram.ts';
import type { NetworkFile } from '../src/network.ts';
import { OUT_DIR } from './paths.ts';

const net = JSON.parse(readFileSync(join(OUT_DIR, 'network.v1.json'), 'utf8')) as NetworkFile;
const steps = Number(process.argv[2] ?? 550_000);
const seed = Number(process.argv[3] ?? 2);
const { file, cost } = buildDiagram(net, complexes(net.stations).home, { steps, seed });
const text = JSON.stringify(file);
writeFileSync(join(OUT_DIR, 'diagram.v1.json'), text);
console.log(
  `diagram.v1.json: ${String(file.geoms.length)} pieces of track, cost ${cost.toFixed(0)}, ` +
    `${String(Math.round(gzipSync(text).length / 1024))} KB gzipped`,
);
