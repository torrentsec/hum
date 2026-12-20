// TfL `/Line/{id}/Arrivals`, one line per request, retried when TfL refuses
// (docs/SPEC.md §4.4, rate limits). The clock, the wait and the fetch are passed
// in, so tests run it without a network. Never logs or returns the URL: with a
// key it carries the key.

/** One line's response, after any retries. */
export interface Fetched {
  ok: boolean;
  status: number;
  /** When the response arrived (epoch ms, our clock). */
  receivedAt: number;
  /** HTTP `Date` (epoch ms), or null. */
  date: number | null;
  body: unknown;
  /** e.g. `HTTP 429`, `Timeout`, `TypeError`. */
  error: string | null;
  /** The cache's `x-cache` (`HIT`, `MISS`), or null. */
  cache: string | null;
  /** Requests made, retries included. */
  tries: number;
  /** Length of the last response body (characters). */
  bytes: number;
  /** For a failure: status, `server`, `x-cache`, `Retry-After` and the start of the body. */
  detail: string | null;
}

export type FetchLine = (id: string) => Promise<Fetched>;
/** One TfL path (`/crowding/…/Live`), one try: what fails is asked again later (§13.2). */
export type FetchPath = (path: string) => Promise<Fetched>;

export interface TflDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Calls `fire` after `ms` unless the returned cancel is called first. */
  timer: (ms: number, fire: () => void) => () => void;
  random: () => number;
}

const TFL = 'https://api.tfl.gov.uk';
/** Per line, retries included. */
export const DEADLINE_MS = 8_000;
export const MAX_TRIES = 3;
/** A longer `Retry-After` means no retry this window. */
export const MAX_WAIT_MS = 1_500;
const JITTER_MIN_MS = 300;
const JITTER_MS = 500;
/** Do not start a try with less time than this left. */
const MIN_TRY_MS = 1_000;

const retryable = (status: number): boolean => status === 429 || status >= 500;

type Try = Fetched & { retry: boolean; wait: number | null };

/** A crowding request's deadline: it waits for nothing, so a slow one is dropped. */
export const PATH_DEADLINE_MS = 4_000;

const keyed = (key: string | undefined) => ({
  query: key ? `?app_key=${encodeURIComponent(key)}` : '',
  hide: (s: string): string => (key ? s.split(key).join('***') : s),
});

export function tflPath(key: string | undefined, deps: TflDeps): FetchPath {
  const { query, hide } = keyed(key);
  return async (path) => {
    const {
      retry: _retry,
      wait: _wait,
      ...out
    } = await once(`${TFL}${path}${query}`, deps, PATH_DEADLINE_MS, 1, hide);
    return out;
  };
}

export function tflLine(key: string | undefined, deps: TflDeps): FetchLine {
  const { query, hide } = keyed(key);
  return async (id) => {
    const url = `${TFL}/Line/${encodeURIComponent(id)}/Arrivals${query}`;
    const end = deps.now() + DEADLINE_MS;
    for (let tries = 1; ; tries++) {
      const r = await once(url, deps, end - deps.now(), tries, hide);
      const { retry, wait, ...out } = r;
      if (out.ok || !retry || tries >= MAX_TRIES) return out;
      const pause = wait ?? JITTER_MIN_MS + Math.round(deps.random() * JITTER_MS);
      if (pause > MAX_WAIT_MS || deps.now() + pause + MIN_TRY_MS > end) return out;
      await deps.sleep(pause);
    }
  };
}

async function once(
  url: string,
  deps: TflDeps,
  timeout: number,
  tries: number,
  hide: (s: string) => string,
): Promise<Try> {
  const ac = new AbortController();
  // A timer cancelled at once, not AbortSignal.timeout: a pending timer keeps the invocation open.
  const cancel = deps.timer(Math.max(1, timeout), () => {
    ac.abort();
  });
  const failed = (error: string, retry: boolean): Try => ({
    ok: false,
    status: 0,
    receivedAt: deps.now(),
    date: null,
    body: null,
    error,
    cache: null,
    tries,
    bytes: 0,
    detail: null,
    retry,
    wait: null,
  });
  let res: Response;
  let text: string;
  try {
    res = await deps.fetch(url, { headers: { accept: 'application/json' }, signal: ac.signal });
    text = await res.text();
  } catch (e) {
    // A timeout uses the deadline up; a dropped connection may work on a second try.
    if (ac.signal.aborted) return failed('Timeout', false);
    return failed(e instanceof Error ? e.name : 'error', true);
  } finally {
    cancel();
  }
  const receivedAt = deps.now();
  const h = res.headers;
  const date = Date.parse(h.get('date') ?? '');
  const cache = h.get('x-cache');
  const base = {
    status: res.status,
    receivedAt,
    date: Number.isFinite(date) ? date : null,
    cache,
    tries,
    bytes: text.length,
  };
  if (!res.ok) {
    const after = h.get('retry-after');
    const seconds = after === null ? NaN : Number(after);
    const detail = [
      String(res.status),
      `server=${h.get('server') ?? '-'}`,
      `x-cache=${cache ?? '-'}`,
      `retry-after=${after ?? '-'}`,
      text.slice(0, 160).replace(/\s+/g, ' '),
    ].join(' ');
    return {
      ...base,
      ok: false,
      body: null,
      error: `HTTP ${String(res.status)}`,
      detail: hide(detail),
      retry: retryable(res.status),
      wait: Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null,
    };
  }
  try {
    return {
      ...base,
      ok: true,
      body: JSON.parse(text),
      error: null,
      detail: null,
      retry: false,
      wait: null,
    };
  } catch {
    return {
      ...base,
      ok: false,
      body: null,
      error: 'SyntaxError',
      detail: null,
      retry: false,
      wait: null,
    };
  }
}
