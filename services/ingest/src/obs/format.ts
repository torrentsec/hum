// History log file format (docs/SPEC.md §14.2). Pure: no I/O.
//
// A file is NDJSON. A header line ({"h":1,...}) starts each section and carries
// the section's context and dictionaries; the rows after it use those. Readers
// reset everything at each header, so a file can span a deploy or a timetable
// refresh without mixing versions.

export interface TimetableSource {
  src: string;
  date: string;
  ver: string;
  key?: string;
}

/** What produced a run of rows. A change starts a new section. */
export interface Context {
  stream: string;
  rows: 'all' | 'next3' | 'change';
  engine: string | null;
  net: string | null;
  tt: TimetableSource[];
}

export type Cell = string | number | null;

/** A spool row: kind tag (`p` for the stream's plain rows), absolute time (epoch ms), then the columns. */
export type SpoolRow = [kind: string, tMs: number, ...cells: Cell[]];

export interface Section {
  ctx: Context;
  rows: SpoolRow[];
}

export interface DecodedRow {
  ctx: Context;
  t0: number;
  kind: string;
  tMs: number;
  cells: Cell[];
}

export const SCHEMA = 1;

/**
 * Dictionary per column (columns after `t`, and after the tag for tagged kinds),
 * or null for a plain value. A plain (`p`) layout must start with a dictionary
 * or numeric column, so a string at index 1 always marks a tagged row.
 */
const LAYOUTS: Readonly<Record<string, Readonly<Record<string, readonly (string | null)[]>>>> = {
  // p: [veh, line, dir, nap, eta, dest, plat, loc]
  // q: [mode, offsetMs, age, n, status]   one per arrivals response
  // o: [offsetMs]                          the offset applied to the tick's ETAs
  tfl: {
    p: ['veh', 'line', null, 'nap', null, 'dest', 'plat', 'loc'],
    q: ['mode', null, null, null, null],
    o: [null],
  },
  // p: [line, severity, reason]; severity null = the line left the feed
  status: { p: ['line', null, 'reason'] },
};

function layout(stream: string, kind: string): readonly (string | null)[] {
  return LAYOUTS[stream]?.[kind] ?? [];
}

/** Encodes sections into file text. `t0` is the bucket start; `t` is whole seconds since it. */
export function encodeFile(t0: number, sections: readonly Section[]): string {
  const lines: string[] = [];
  for (const { ctx, rows } of sections) {
    const dicts = new Map<string, Map<string, number>>();
    const encoded = rows.map((row) => encodeRow(ctx.stream, row, t0, dicts));
    const dict: Record<string, string[]> = {};
    for (const [name, values] of dicts) dict[name] = [...values.keys()];
    lines.push(
      JSON.stringify({
        h: 1,
        schema: SCHEMA,
        stream: ctx.stream,
        rows: ctx.rows,
        engine: ctx.engine,
        net: ctx.net,
        tt: ctx.tt,
        t0,
        dict,
      }),
    );
    for (const row of encoded) lines.push(JSON.stringify(row));
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

function encodeRow(
  stream: string,
  [kind, tMs, ...cells]: SpoolRow,
  t0: number,
  dicts: Map<string, Map<string, number>>,
): Cell[] {
  const names = layout(stream, kind);
  const out = cells.map((cell, i) => {
    const name = names[i];
    if (name === undefined || name === null) return cell;
    if (cell === null) return -1;
    let values = dicts.get(name);
    if (!values) {
      values = new Map();
      dicts.set(name, values);
    }
    const value = String(cell);
    let index = values.get(value);
    if (index === undefined) {
      index = values.size;
      values.set(value, index);
    }
    return index;
  });
  const t = Math.round((tMs - t0) / 1000);
  return kind === 'p' ? [t, ...out] : [t, kind, ...out];
}

interface Header {
  h: number;
  schema: number;
  stream: string;
  rows: Context['rows'];
  engine: string | null;
  net: string | null;
  tt: TimetableSource[];
  t0: number;
  dict: Record<string, string[]>;
}

function isHeader(value: unknown): value is Header {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'h' in value;
}

/** Decodes file text back into rows with their dictionaries and context restored. */
export function decodeFile(text: string): DecodedRow[] {
  const out: DecodedRow[] = [];
  let header: Header | null = null;
  let ctx: Context | null = null;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const value: unknown = JSON.parse(line);
    if (isHeader(value)) {
      if (value.schema !== SCHEMA) throw new Error(`unsupported schema ${String(value.schema)}`);
      header = value;
      ctx = {
        stream: value.stream,
        rows: value.rows,
        engine: value.engine,
        net: value.net,
        tt: value.tt,
      };
      continue;
    }
    if (!header || !ctx || !Array.isArray(value)) throw new Error('row before header');
    const row = value as Cell[];
    const kind = typeof row[1] === 'string' ? row[1] : 'p';
    const cells = row.slice(kind === 'p' ? 1 : 2);
    const names = layout(header.stream, kind);
    const dict = header.dict;
    out.push({
      ctx,
      t0: header.t0,
      kind,
      tMs: header.t0 + Number(row[0]) * 1000,
      cells: cells.map((cell, i) => {
        const name = names[i];
        if (name === undefined || name === null) return cell;
        if (cell === -1) return null;
        return dict[name]?.[Number(cell)] ?? null;
      }),
    });
  }
  return out;
}
