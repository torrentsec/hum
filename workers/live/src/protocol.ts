// Pure helpers for the live Durable Object (docs/SPEC.md §4.2): the push
// envelope, the token check, origin rules and the WebSocket frames. No Workers
// runtime APIs here, so the tests run in plain Node.

/** Largest push accepted, in bytes (SPEC §4.1). */
export const MAX_PUSH_BYTES = 256 * 1024;

/** What ingest POSTs to /ingest every tick. `snap` and `delta` are JSON texts, forwarded as they are. */
export interface Envelope {
  v: 1;
  seq: number;
  /** Ingest's send time, epoch ms. */
  sent: number;
  /** Network build hash. */
  net: string;
  /** When this ingest process started (epoch ms). A new value means its delta encoder started over. */
  boot: number;
  snap: string;
  delta: string;
  overlays: unknown;
  health: unknown;
}

/** The stored head: what the last accepted push was. */
export interface Head {
  seq: number;
  ts: number;
  net: string;
  boot: number;
  snap: string;
}

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);

/** A JSON object text, checked cheaply (it was built by ingest, and is parsed by clients). */
const isObjectText = (x: unknown): x is string =>
  typeof x === 'string' && x.length >= 2 && x.startsWith('{') && x.endsWith('}');

/** The envelope, or a reason it was refused. */
export function parseEnvelope(text: string): Envelope | string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 'not JSON';
  }
  if (typeof body !== 'object' || body === null) return 'not an object';
  const e = body as Record<string, unknown>;
  if (e['v'] !== 1) return 'unsupported version';
  if (!isInt(e['seq']) || e['seq'] < 0) return 'bad seq';
  if (!isInt(e['sent']) || !isInt(e['boot'])) return 'bad sent or boot';
  if (typeof e['net'] !== 'string' || !/^[0-9a-f]{6,64}$/.test(e['net'])) return 'bad net';
  if (!isObjectText(e['snap']) || !isObjectText(e['delta'])) return 'bad snap or delta';
  return {
    v: 1,
    seq: e['seq'],
    sent: e['sent'],
    net: e['net'],
    boot: e['boot'],
    snap: e['snap'],
    delta: e['delta'],
    overlays: e['overlays'] ?? null,
    health: e['health'] ?? null,
  };
}

/**
 * What a push does to connected clients: `stale` (a repeat or an older push:
 * refused), `delta` (forward the delta), or `full` (send everyone a fresh hello,
 * because the network or ingest's delta encoder changed, or nothing was stored).
 */
export function decide(head: Head | null, e: Envelope): 'stale' | 'delta' | 'full' {
  if (head === null) return 'full';
  if (e.boot === head.boot && e.net === head.net) return e.seq > head.seq ? 'delta' : 'stale';
  // A push from an older ingest process (one still running after a restart) loses.
  if (e.boot < head.boot) return 'stale';
  return 'full';
}

/** `{"type":"hello",…}` built by concatenation, so the stored snapshot is never re-parsed. */
export function helloFrame(head: Head, sent: number): string {
  return `{"type":"hello","v":1,"sent":${String(sent)},"net":${JSON.stringify(head.net)},"snap":${head.snap}}`;
}

/** `{"type":"delta","sent":…,"v":1,"seq":…}`: the delta's own fields after `type` and `sent`. */
export function deltaFrame(delta: string, sent: number): string {
  return `{"type":"delta","sent":${String(sent)},${delta.slice(1)}`;
}

/** The token from `Authorization: Bearer <token>`, or null. */
export function bearer(header: string | null): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  return match?.[1] ?? null;
}

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
}

/**
 * Constant-time token check: both sides are hashed first, so the comparison
 * always runs over 32 bytes whatever the lengths. An unset or short expected
 * token never matches.
 */
export async function tokenMatches(
  given: string | null,
  expected: string | undefined,
): Promise<boolean> {
  if (given === null || expected === undefined || expected.length < 32) return false;
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

/**
 * Allowed browser origins from a comma-separated list. An entry is an exact
 * origin (`https://hum.example`) or a wildcard for one leading label
 * (`https://*.hum.pages.dev`). `*` allows any origin.
 */
export function parseOrigins(list: string | undefined): string[] {
  return (list ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => s !== '');
}

export function originAllowed(origin: string | null, allowed: readonly string[]): boolean {
  // Non-browser clients (ingest, curl) send no Origin.
  if (origin === null) return true;
  for (const rule of allowed) {
    if (rule === '*' || rule === origin) return true;
    const star = rule.indexOf('://*.');
    if (star === -1) continue;
    const scheme = rule.slice(0, star + 3);
    const suffix = rule.slice(star + 4); // ".hum.pages.dev"
    if (!origin.startsWith(scheme) || !origin.endsWith(suffix)) continue;
    const label = origin.slice(scheme.length, origin.length - suffix.length);
    if (/^[a-z0-9-]+$/i.test(label)) return true;
  }
  return false;
}

/** CORS headers for a read-only GET from an allowed origin. */
export function corsHeaders(
  origin: string | null,
  allowed: readonly string[],
): Record<string, string> {
  if (origin === null || !originAllowed(origin, allowed)) return {};
  return { 'access-control-allow-origin': origin, vary: 'Origin' };
}

/**
 * The station id in `GET /station/:naptan` (§11, station sheet), or null when
 * the path is not one: the Worker answers 404 without waking the object.
 */
export function stationPath(pathname: string): string | null {
  return /^\/station\/([0-9A-Za-z]{4,20})$/.exec(pathname)?.[1] ?? null;
}

/** The train id in `GET /train/:id` (§11, train card), or null when the path is not one. */
export function trainPath(pathname: string): number | null {
  const id = /^\/train\/([0-9]{1,12})$/.exec(pathname)?.[1];
  return id === undefined ? null : Number(id);
}

/** A socket message, parsed: `resync`, a station's board or a train's card by id; else null. */
export function readClientMessage(
  message: string,
): { type: 'resync' } | { type: 'station'; id: string } | { type: 'train'; id: number } | null {
  if (message.length > 256) return null;
  let msg: unknown;
  try {
    msg = JSON.parse(message);
  } catch {
    return null;
  }
  if (typeof msg !== 'object' || msg === null) return null;
  const { type, id } = msg as { type?: unknown; id?: unknown };
  if (type === 'resync') return { type };
  if (type === 'station' && typeof id === 'string' && /^[0-9A-Za-z]{4,20}$/.test(id))
    return { type, id };
  if (type === 'train' && typeof id === 'number' && Number.isSafeInteger(id) && id >= 0)
    return { type, id };
  return null;
}

/** A train's card for one socket (§11): the object's answer to `{"type":"train","id":…}`. */
export function trainFrame(card: object): string {
  return JSON.stringify({ type: 'train', ...card });
}

/** A station's board for one socket (§11): the object's answer to `{"type":"station","id":…}`. */
export function stationFrame(board: object): string {
  return JSON.stringify({ type: 'station', ...board });
}
