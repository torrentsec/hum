// Durable history-log writer (docs/SPEC.md §14.2).
//
// Each append goes to a plain NDJSON spool file per stream and bucket, so a
// crash or restart loses nothing. When a bucket is over, its spool becomes the
// finished gzipped file (dictionaries, sections), written durably (fsync +
// rename, never over an existing file), and the spool is deleted. Leftover
// spools are finished by `recover()`; one that keeps failing is set aside as
// `.bad` so it can never block the others. A daily file (rewritten after every
// append) that is reopened, after a restart and a clock step back, is first
// read back into its new spool, so the rewrite loses nothing.

import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { decodeFile, encodeFile, type Context, type Section, type SpoolRow } from './format.ts';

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

/** Failed attempts to finish one spool before it is set aside as `.bad`. */
const MAX_ATTEMPTS = 10;

export interface WriterEvents {
  onFile?: (file: WrittenFile) => void;
  onError?: (message: string) => void;
}

/** Writes, fsyncs and renames into place, then fsyncs the directory. */
function writeDurably(path: string, data: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, 'w');
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  const dir = openSync(dirname(path), 'r');
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export class ObsWriter {
  private readonly current = new Map<string, { start: number; ctxJson: string | null }>();
  private readonly attempts = new Map<string, number>();
  private readonly root: string;
  private readonly streams: Readonly<Record<string, StreamConfig>>;
  private readonly onFile: (file: WrittenFile) => void;
  private readonly onError: (message: string) => void;

  constructor(
    root: string,
    streams: Readonly<Record<string, StreamConfig>>,
    events: WriterEvents = {},
  ) {
    this.root = root;
    this.streams = streams;
    this.onFile = events.onFile ?? (() => undefined);
    this.onError = events.onError ?? (() => undefined);
  }

  /**
   * Appends rows to the bucket's spool. The rows reach disk before anything
   * else is attempted; finishing the previous bucket happens afterwards and a
   * failure there only leaves its spool for `recover()` to retry. Throws only if
   * the append itself fails.
   */
  append(ctx: Context, tMs: number, rows: readonly SpoolRow[]): void {
    const config = this.config(ctx.stream);
    const previous = this.current.get(ctx.stream);
    let start = bucketStart(tMs, config.period);
    // A small step back stays in the open bucket; a large one starts afresh (and
    // never overwrites a finished file, see publish).
    if (previous && start < previous.start && previous.start - start <= PERIOD_MS[config.period]) {
      start = previous.start;
    }
    const state = previous?.start === start ? previous : { start, ctxJson: null as string | null };
    this.current.set(ctx.stream, state);

    // The leading newline closes a line torn by a crash; empty lines are skipped.
    let text = '\n';
    const ctxJson = JSON.stringify(ctx);
    if (state.ctxJson !== ctxJson) text += `${JSON.stringify({ c: ctx })}\n`;
    for (const row of rows) text += `${JSON.stringify(row)}\n`;
    const path = this.spoolPath(ctx.stream, start);
    mkdirSync(dirname(path), { recursive: true });
    if (config.publishEachAppend && !existsSync(path)) this.reopen(ctx.stream, start, path);
    appendFileSync(path, text);
    // Only once written: after a failed append the context line is written again.
    state.ctxJson = ctxJson;

    if (previous && previous.start !== start) this.tryFinish(ctx.stream, previous.start);
    if (config.publishEachAppend) {
      try {
        this.publish(ctx.stream, start, false);
      } catch (error) {
        this.onError(`publish ${ctx.stream}/${String(start)}: ${message(error)}`);
      }
    }
  }

  /** Finishes every spool whose bucket has ended by `nowMs`. Never throws. */
  recover(nowMs: number): void {
    const spoolRoot = join(this.root, 'spool');
    let streams: string[];
    try {
      streams = existsSync(spoolRoot) ? readdirSync(spoolRoot) : [];
    } catch (error) {
      this.onError(`recover: ${message(error)}`);
      return;
    }
    for (const stream of streams) {
      const config = this.streams[stream];
      if (!config) continue;
      let names: string[];
      try {
        names = readdirSync(join(spoolRoot, stream));
      } catch (error) {
        this.onError(`recover ${stream}: ${message(error)}`);
        continue;
      }
      for (const name of names) {
        const match = /^(\d+)\.ndjson$/.exec(name);
        if (!match) continue;
        const start = Number(match[1]);
        if (start + PERIOD_MS[config.period] > nowMs) continue;
        this.tryFinish(stream, start);
        if (this.current.get(stream)?.start === start) this.current.delete(stream);
      }
    }
  }

  private config(stream: string): StreamConfig {
    const config = this.streams[stream];
    if (!config) throw new Error(`unknown stream ${stream}`);
    return config;
  }

  /** Seeds a new daily spool with the rows of the bucket's finished file, if there is one. */
  private reopen(stream: string, start: number, spool: string): void {
    const file = join(this.root, objectKey(stream, start, this.config(stream).period));
    if (!existsSync(file)) return;
    let text = '';
    let last = '';
    for (const row of decodeFile(gunzipSync(readFileSync(file)).toString('utf8'))) {
      const ctxJson = JSON.stringify(row.ctx);
      if (ctxJson !== last) text += `${JSON.stringify({ c: row.ctx })}\n`;
      last = ctxJson;
      text += `${JSON.stringify([row.kind, row.tMs, ...row.cells])}\n`;
    }
    writeFileSync(spool, text);
  }

  private spoolPath(stream: string, start: number): string {
    return join(this.root, 'spool', stream, `${String(start)}.ndjson`);
  }

  /** Finishes one spool; on failure counts the attempt and, after MAX_ATTEMPTS, sets it aside. */
  private tryFinish(stream: string, start: number): void {
    const spool = this.spoolPath(stream, start);
    try {
      this.publish(stream, start, true);
      this.attempts.delete(spool);
    } catch (error) {
      const n = (this.attempts.get(spool) ?? 0) + 1;
      this.attempts.set(spool, n);
      this.onError(
        `finish ${stream}/${String(start)} failed (attempt ${String(n)}): ${message(error)}`,
      );
      if (n < MAX_ATTEMPTS) return;
      this.attempts.delete(spool);
      try {
        renameSync(spool, `${spool}.bad`);
        this.onError(`gave up on ${spool}; kept as ${spool}.bad`);
      } catch (renameError) {
        this.onError(`could not set aside ${spool}: ${message(renameError)}`);
      }
    }
  }

  /**
   * The key to write a finished file under: the bucket's key, else `….1.ndjson.gz`,
   * `….2…`: the first that is free, so a finished file is never overwritten (a
   * clock step back can reopen a bucket). Null when an identical file exists.
   */
  private freeKey(key: string, gz: Buffer): string | null {
    for (let n = 0; ; n++) {
      const candidate = n === 0 ? key : key.replace(/\.ndjson\.gz$/, `.${String(n)}.ndjson.gz`);
      const path = join(this.root, candidate);
      if (!existsSync(path)) return candidate;
      if (readFileSync(path).equals(gz)) return null;
    }
  }

  private publish(stream: string, start: number, final: boolean): void {
    const spool = this.spoolPath(stream, start);
    if (!existsSync(spool)) return;
    const config = this.config(stream);
    const { sections } = readSpool(readFileSync(spool, 'utf8'));
    const rows = sections.reduce((n, s) => n + s.rows.length, 0);
    if (rows > 0) {
      const gz = gzipSync(encodeFile(start, sections));
      const bucketKey = objectKey(stream, start, config.period);
      // Daily files are rewritten on purpose (publishEachAppend); others never.
      const key = config.publishEachAppend ? bucketKey : this.freeKey(bucketKey, gz);
      if (key !== null) {
        writeDurably(join(this.root, key), gz);
        this.onFile({ key, bytes: gz.length, rows, final });
      }
    }
    if (final) rmSync(spool);
  }
}
