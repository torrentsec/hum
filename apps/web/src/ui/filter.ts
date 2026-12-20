// The line filter's state and its place in the URL (docs/SPEC.md §11): the shown
// lines are `lines=` in the hash, next to MapLibre's `map=`. Pure.

const KEY = 'lines';

function parts(hash: string): string[] {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  return body === '' ? [] : body.split('&');
}

const keyOf = (part: string): string => part.split('=', 1)[0] ?? '';

/**
 * The shown line ids in a location hash, or null for all. No `lines=` means all,
 * an empty value none; ids the network doesn't know are ignored, and a list with
 * none it knows means all, so an old link never opens on an empty map.
 */
export function readShown(hash: string, ids: readonly string[]): Set<string> | null {
  const part = parts(hash).find((p) => keyOf(p) === KEY);
  if (part === undefined) return null;
  const value = part.slice(KEY.length + 1);
  if (value === '') return new Set();
  const known = new Set(ids);
  const shown = new Set(value.split(',').filter((id) => known.has(id)));
  return shown.size > 0 ? shown : null;
}

/** The hash with `lines=` for these shown ids, in network order; without it when all show. */
export function writeShown(
  hash: string,
  shown: ReadonlySet<string>,
  ids: readonly string[],
): string {
  const rest = parts(hash).filter((p) => keyOf(p) !== KEY);
  if (!ids.every((id) => shown.has(id))) {
    rest.push(`${KEY}=${ids.filter((id) => shown.has(id)).join(',')}`);
  }
  return rest.length > 0 ? `#${rest.join('&')}` : '';
}

/** One byte per line, by network index: 1 shown, 0 hidden. The render loop reads it each frame. */
export function maskOf(
  shown: ReadonlySet<string>,
  ids: readonly string[],
  out?: Uint8Array,
): Uint8Array {
  const mask = out ?? new Uint8Array(ids.length);
  ids.forEach((id, i) => {
    mask[i] = shown.has(id) ? 1 : 0;
  });
  return mask;
}

/** The button's count: nothing when every line shows. */
export function countText(shown: number, total: number): string {
  return shown === total ? '' : `${String(shown)} of ${String(total)}`;
}

/** Consecutive runs of the same mode, in network order: the panel's groups, split by a thin rule. */
export function groupRuns<T extends { mode: string }>(lines: readonly T[]): T[][] {
  const runs: T[][] = [];
  for (const line of lines) {
    const last = runs.at(-1);
    if (last?.[0]?.mode === line.mode) last.push(line);
    else runs.push([line]);
  }
  return runs;
}
