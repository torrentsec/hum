// Durable history-log writer (docs/SPEC.md §14.2).
//
// Each append goes to a plain NDJSON spool file per stream and bucket, so a
// crash or restart loses nothing. When a bucket is over, its spool becomes the
// finished gzipped file (dictionaries, sections), written atomically, and the
// spool is deleted. Leftover spools are finished by `recover()`.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { encodeFile, type Context, type Section, type SpoolRow } from './format.ts';

export type Period = 'five-min' | 'day';

const PERIOD_MS: Readonly<Record<Period, number>> = { 'five-min': 300_000, day: 86_400_000 };

export interface StreamConfig {
  period: Period;
  /** Rewrite the finished file after every append (the daily status file). */
  publishEachAppend?: boolean;
}

export interface WrittenFile {
  key: string;
  bytes: number;
  rows: number;
  final: boolean;
}

export function bucketStart(tMs: number, period: Period): number {
  const p = PERIOD_MS[period];
  return Math.floor(tMs / p) * p;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** `obs/<stream>/YYYY/MM/DD/HHmm.ndjson.gz`, or `obs/<stream>/YYYY/MM/DD.ndjson.gz` for daily streams (UTC). */
export function objectKey(stream: string, start: number, period: Period): string {
  const d = new Date(start);
  const day = `${String(d.getUTCFullYear())}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`;
  if (period === 'day') return `obs/${stream}/${day}.ndjson.gz`;
  return `obs/${stream}/${day}/${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}.ndjson.gz`;
}

/** Parses spool text into sections. Identical consecutive contexts merge; torn lines are skipped. */
export function readSpool(text: string): { sections: Section[]; skipped: number } {
  const sections: Section[] = [];
  let current: Section | null = null;
  let currentJson = '';
  let skipped = 0;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (Array.isArray(value)) {
      if (current) current.rows.push(value as SpoolRow);
      else skipped++;
    } else if (typeof value === 'object' && value !== null && 'c' in value) {
      const ctx = (value as { c: Context }).c;
      const json = JSON.stringify(ctx);
      if (current && json === currentJson) continue;
      current = { ctx, rows: [] };
      currentJson = json;
      sections.push(current);
    } else {
      skipped++;
    }
  }
  return { sections: sections.filter((s) => s.rows.length > 0), skipped };
}

export class ObsWriter {
  private readonly current = new Map<string, { start: number; ctxJson: string | null }>();
  private readonly root: string;
  private readonly streams: Readonly<Record<string, StreamConfig>>;
  private readonly onFile: (file: WrittenFile) => void;

  constructor(
    root: string,
    streams: Readonly<Record<string, StreamConfig>>,
    onFile: (file: WrittenFile) => void = () => undefined,
  ) {
    this.root = root;
    this.streams = streams;
    this.onFile = onFile;
  }

  append(ctx: Context, tMs: number, rows: readonly SpoolRow[]): void {
    const config = this.config(ctx.stream);
    const previous = this.current.get(ctx.stream);
    // A clock step backwards never reopens an earlier bucket.
    const start = Math.max(bucketStart(tMs, config.period), previous?.start ?? -Infinity);
    if (previous && previous.start !== start) this.publish(ctx.stream, previous.start, true);
    const state = previous?.start === start ? previous : { start, ctxJson: null as string | null };
    this.current.set(ctx.stream, state);

    const ctxJson = JSON.stringify(ctx);
    let text = '';
    if (state.ctxJson !== ctxJson) {
      text += `${JSON.stringify({ c: ctx })}\n`;
      state.ctxJson = ctxJson;
    }
    for (const row of rows) text += `${JSON.stringify(row)}\n`;
    const path = this.spoolPath(ctx.stream, start);
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, text);
    if (config.publishEachAppend) this.publish(ctx.stream, start, false);
  }

  /** Finishes every spool whose bucket has ended by `nowMs`. Run at start-up and on each tick. */
  recover(nowMs: number): void {
    const spoolRoot = join(this.root, 'spool');
    if (!existsSync(spoolRoot)) return;
    for (const stream of readdirSync(spoolRoot)) {
      const config = this.streams[stream];
      if (!config) continue;
      for (const name of readdirSync(join(spoolRoot, stream))) {
        const match = /^(\d+)\.ndjson$/.exec(name);
        if (!match) continue;
        const start = Number(match[1]);
        if (start + PERIOD_MS[config.period] > nowMs) continue;
        this.publish(stream, start, true);
        if (this.current.get(stream)?.start === start) this.current.delete(stream);
      }
    }
  }

  private config(stream: string): StreamConfig {
    const config = this.streams[stream];
    if (!config) throw new Error(`unknown stream ${stream}`);
    return config;
  }

  private spoolPath(stream: string, start: number): string {
    return join(this.root, 'spool', stream, `${String(start)}.ndjson`);
  }

  private publish(stream: string, start: number, final: boolean): void {
    const spool = this.spoolPath(stream, start);
    if (!existsSync(spool)) return;
    const { sections } = readSpool(readFileSync(spool, 'utf8'));
    const rows = sections.reduce((n, s) => n + s.rows.length, 0);
    if (rows > 0) {
      const key = objectKey(stream, start, this.config(stream).period);
      const path = join(this.root, key);
      const gz = gzipSync(encodeFile(start, sections));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.tmp`, gz);
      renameSync(`${path}.tmp`, path);
      this.onFile({ key, bytes: gz.length, rows, final });
    }
    if (final) rmSync(spool);
  }
}
