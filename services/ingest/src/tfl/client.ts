// Minimal JSON GET for the arrivals and status feeds. Never throws, and the API
// key never appears in a returned error (it rides in the query string).

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface Fetched {
  ok: boolean;
  status: number;
  body: unknown;
  /** Local time when the response headers arrived (epoch ms). */
  receivedAt: number;
  /** HTTP `Date` (epoch ms), or null when absent or unparsable. */
  date: number | null;
  /** HTTP `Age` in seconds (0 when absent). */
  age: number;
  error: string | null;
}

export interface ClientOptions {
  base: string;
  key: string | undefined;
  timeoutMs: number;
  fetchFn?: FetchFn;
  now?: () => number;
}

export function redact(text: string, key: string | undefined): string {
  return key ? text.split(key).join('***') : text;
}

export async function getJson(path: string, options: ClientOptions): Promise<Fetched> {
  const { base, key, timeoutMs, fetchFn = fetch, now = Date.now } = options;
  const url = new URL(path, base);
  if (key) url.searchParams.set('app_key', key);
  let receivedAt = now();
  try {
    const res = await fetchFn(url.toString(), {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
    receivedAt = now();
    const dateHeader = res.headers.get('date');
    const date = dateHeader === null ? NaN : Date.parse(dateHeader);
    const age = Number(res.headers.get('age') ?? 0);
    const body: unknown = res.ok ? await res.json() : null;
    return {
      ok: res.ok,
      status: res.status,
      body,
      receivedAt,
      date: Number.isFinite(date) ? date : null,
      age: Number.isFinite(age) && age >= 0 ? age : 0,
      error: res.ok ? null : `HTTP ${String(res.status)}`,
    };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
    return {
      ok: false,
      status: 0,
      body: null,
      receivedAt,
      date: null,
      age: 0,
      error: redact(message, key),
    };
  }
}
