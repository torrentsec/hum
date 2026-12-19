// Downloads Route/Sequence (Regular + Night) for every TfL line into
// fixtures/raw/route-sequence/ (gitignored), with a manifest of sizes and hashes.
// Run: pnpm --filter @hum/geo fetch:tfl   (anonymous; TFL_APP_KEY used if set)

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TFL_LINES } from '../src/tfl/lines.ts';
import { RAW_DIR } from './paths.ts';

const base = 'https://api.tfl.gov.uk';
const key = process.env['TFL_APP_KEY'] ?? '';

mkdirSync(RAW_DIR, { recursive: true });
const files: Record<string, { bytes: number; sha256: string }> = {};
for (const line of TFL_LINES) {
  const url = new URL(`/Line/${line.id}/Route/Sequence/all`, base);
  url.searchParams.set('serviceTypes', 'Regular,Night');
  url.searchParams.set('excludeCrowding', 'true');
  if (key !== '') url.searchParams.set('app_key', key);
  const started = Date.now();
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`${line.id}: HTTP ${res.status}`);
  const text = await res.text();
  writeFileSync(join(RAW_DIR, `${line.id}.json`), text);
  const sha256 = createHash('sha256').update(text).digest('hex');
  files[line.id] = { bytes: text.length, sha256 };
  console.info(`${line.id}: ${Math.round(text.length / 1024)} KB, ${Date.now() - started} ms`);
}
const fetched = new Date().toISOString();
writeFileSync(
  join(RAW_DIR, 'manifest.json'),
  `${JSON.stringify({ fetched, date: fetched.slice(0, 10), files }, null, 2)}\n`,
);
console.info(`saved ${Object.keys(files).length} lines to ${RAW_DIR}`);
