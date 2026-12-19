// Station names: plain display names (no mode or brand suffixes, docs/SPEC.md §2)
// and the normalised form used to match `currentLocation` text (SPEC §5.9). Pure.

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  apos: "'",
  quot: '"',
  harr: '↔',
  rarr: '→',
  larr: '←',
  nbsp: ' ',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code: string) => {
    if (code.startsWith('#x') || code.startsWith('#X')) {
      return String.fromCodePoint(parseInt(code.slice(2), 16));
    }
    if (code.startsWith('#')) return String.fromCodePoint(parseInt(code.slice(1), 10));
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

/** Mode suffixes TfL appends to stop names. Only one is removed, so "Battersea Power Station" survives. */
const SUFFIXES = [
  / Underground Station$/,
  /-Underground$/,
  / DLR Station$/,
  / Rail Station$/,
  / Tram Stop$/,
];

/** Names where "Station" is part of the place name, not a suffix. */
const STATION_IN_NAME = new Set(['Battersea Power Station']);

/** The name shown in the UI: entities decoded, whitespace collapsed, one mode suffix and "(London)" removed. */
export function cleanName(raw: string): string {
  let name = decodeEntities(raw).replace(/\s+/g, ' ').trim();
  let stripped = false;
  for (const suffix of SUFFIXES) {
    if (suffix.test(name)) {
      name = name.replace(suffix, '');
      stripped = true;
      break;
    }
  }
  if (!stripped && name.endsWith(' Station') && !STATION_IN_NAME.has(name)) {
    name = name.slice(0, -' Station'.length);
  }
  return name.replace(/ \(London\)/g, '').trim();
}

/**
 * The matching form: lower case, `&` as "and", no dots, apostrophes or
 * parenthetical suffixes, hyphens as spaces, whitespace collapsed.
 */
export function normaliseName(text: string): string {
  return decodeEntities(text)
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[.'’]/g, '')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
