import { describe, expect, it } from 'vitest';
import {
  DEADLINE_MS,
  MAX_TRIES,
  PATH_DEADLINE_MS,
  tflLine,
  tflPath,
  type TflDeps,
} from '../src/poll/tfl.ts';

type Reply = { status: number; headers?: Record<string, string>; body?: string } | 'drop' | 'hang';

/** A fake clock and TfL: each request takes 100 ms and gets the next reply. */
function fake(replies: Reply[], random = 0.5) {
  let t = 1_000_000;
  const urls: string[] = [];
  const waits: number[] = [];
  let timer: { at: number; fire: () => void } | null = null;
  const deps: TflDeps = {
    fetch: (url, init) => {
      urls.push(url);
      const r = replies.shift() ?? { status: 200, body: '[]' };
      if (r === 'drop') return Promise.reject(new TypeError('connection reset'));
      if (r === 'hang')
        return new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
          // Nothing comes back: the deadline's timer fires.
          const due = timer;
          if (due) {
            t = due.at;
            due.fire();
          }
        });
      t += 100;
      return Promise.resolve(
        new Response(r.body ?? '[]', {
          status: r.status,
          headers: { date: new Date(t).toUTCString(), ...r.headers },
        }),
      );
    },
    now: () => t,
    sleep: (ms) => {
      waits.push(ms);
      t += ms;
      return Promise.resolve();
    },
    timer: (ms, fire) => {
      const mine = { at: t + ms, fire };
      timer = mine;
      return () => {
        if (timer === mine) timer = null;
      };
    },
    random: () => random,
  };
  return { deps, urls, waits, at: () => t };
}

const limited = (after?: string): Reply => ({
  status: 429,
  headers: { server: 'cloudflare', 'x-cache': 'MISS', ...(after ? { 'retry-after': after } : {}) },
  body: '{ "statusCode": 429, "message": "Rate limit is exceeded." }',
});

describe('tflLine (one line per request, retried; SPEC §4.4 rate limits)', () => {
  it('asks for one line at its plain URL and reads the cache header', async () => {
    const f = fake([
      { status: 200, headers: { 'x-cache': 'HIT' }, body: '[{"lineId":"victoria"}]' },
    ]);
    const r = await tflLine(undefined, f.deps)('victoria');
    expect(f.urls).toEqual(['https://api.tfl.gov.uk/Line/victoria/Arrivals']);
    expect(r).toMatchObject({
      ok: true,
      status: 200,
      cache: 'HIT',
      tries: 1,
      bytes: 23,
      error: null,
    });
    expect(r.body).toEqual([{ lineId: 'victoria' }]);
    expect(r.date).toBe(Math.floor(f.at() / 1000) * 1000);
  });

  it('retries a 429 after a short jittered wait, and succeeds', async () => {
    const f = fake([limited(), limited(), { status: 200 }]);
    const r = await tflLine(undefined, f.deps)('central');
    expect(r).toMatchObject({ ok: true, tries: 3 });
    expect(f.waits).toEqual([550, 550]);
  });

  it('waits for a short Retry-After, and does not retry on a long one', async () => {
    const short = fake([limited('1'), { status: 200 }]);
    expect(await tflLine(undefined, short.deps)('central')).toMatchObject({ ok: true, tries: 2 });
    expect(short.waits).toEqual([1_000]);
    const long = fake([limited('30'), { status: 200 }]);
    const r = await tflLine(undefined, long.deps)('central');
    expect(r).toMatchObject({ ok: false, tries: 1, error: 'HTTP 429' });
    expect(long.waits).toEqual([]);
  });

  it(`gives up after ${String(MAX_TRIES)} tries and says why, with the headers that tell who refused`, async () => {
    const f = fake([limited(), limited(), limited(), { status: 200 }]);
    const r = await tflLine(undefined, f.deps)('central');
    expect(r).toMatchObject({ ok: false, status: 429, tries: MAX_TRIES, error: 'HTTP 429' });
    expect(r.detail).toBe(
      '429 server=cloudflare x-cache=MISS retry-after=- { "statusCode": 429, "message": "Rate limit is exceeded." }',
    );
  });

  it('retries a 5xx and a dropped connection, but not a 404 or a timeout', async () => {
    expect(
      await tflLine(undefined, fake([{ status: 503 }, { status: 200 }]).deps)('dlr'),
    ).toMatchObject({
      ok: true,
      tries: 2,
    });
    expect(await tflLine(undefined, fake(['drop', { status: 200 }]).deps)('dlr')).toMatchObject({
      ok: true,
      tries: 2,
    });
    expect(await tflLine(undefined, fake([{ status: 404 }]).deps)('dlr')).toMatchObject({
      ok: false,
      tries: 1,
      error: 'HTTP 404',
    });
  });

  it('stops at its deadline: a request that hangs is a timeout, not retried', async () => {
    const f = fake(['hang', { status: 200 }]);
    const r = await tflLine(undefined, f.deps)('dlr');
    expect(r).toMatchObject({ ok: false, error: 'Timeout', tries: 1 });
    expect(f.urls).toHaveLength(1);
    expect(f.at()).toBe(1_000_000 + DEADLINE_MS);
  });

  it('sends the key as app_key and never returns it', async () => {
    const key = 'k3y-0123456789abcdef';
    const f = fake([{ status: 403, body: `bad app_key=${key}` }]);
    const r = await tflLine(key, f.deps)('northern');
    expect(f.urls[0]).toBe(`https://api.tfl.gov.uk/Line/northern/Arrivals?app_key=${key}`);
    expect(JSON.stringify(r)).not.toContain(key);
    expect(r.detail).toContain('app_key=***');
  });

  it('reports a body that is not JSON as a failure without retrying', async () => {
    const f = fake([{ status: 200, body: '<html>' }, { status: 200 }]);
    expect(await tflLine(undefined, f.deps)('dlr')).toMatchObject({
      ok: false,
      error: 'SyntaxError',
      tries: 1,
    });
  });
});

describe('tflPath (crowding, §13.2)', () => {
  it('asks once, with the key, and returns the body', async () => {
    const key = 'k3y-0123456789abcdef';
    const f = fake([{ status: 200, body: '{"dataAvailable":true,"percentageOfBaseline":0.3}' }]);
    const r = await tflPath(key, f.deps)('/crowding/940GZZLUKSX/Live');
    expect(f.urls).toEqual([`https://api.tfl.gov.uk/crowding/940GZZLUKSX/Live?app_key=${key}`]);
    expect(r).toMatchObject({ ok: true, tries: 1, body: { percentageOfBaseline: 0.3 } });
    expect(JSON.stringify(r)).not.toContain(key);
  });

  it('does not retry a refusal, and hides the key in its detail', async () => {
    const key = 'k3y-0123456789abcdef';
    const f = fake([{ status: 429, body: `slow down app_key=${key}` }, { status: 200 }]);
    const r = await tflPath(key, f.deps)('/crowding/940GZZLUKSX/Live');
    expect(r).toMatchObject({ ok: false, error: 'HTTP 429', tries: 1 });
    expect(f.urls).toHaveLength(1);
    expect(f.waits).toEqual([]);
    expect(r.detail).toContain('app_key=***');
    expect(JSON.stringify(r)).not.toContain(key);
  });

  it('gives up at its own, shorter deadline', async () => {
    const f = fake(['hang']);
    const r = await tflPath(undefined, f.deps)('/crowding/940GZZLUKSX/Live');
    expect(r).toMatchObject({ ok: false, error: 'Timeout', tries: 1 });
    expect(f.at()).toBe(1_000_000 + PATH_DEADLINE_MS);
  });
});
