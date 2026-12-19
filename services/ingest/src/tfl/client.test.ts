import { describe, expect, it } from 'vitest';
import { getJson, redact, type FetchFn } from './client.ts';

const KEY = 'k3y-for-tests';
const base = 'https://api.example.test';

describe('getJson', () => {
  it('adds the key as app_key and reads Date and Age', async () => {
    let seen = '';
    const fetchFn: FetchFn = (url) => {
      seen = url;
      return Promise.resolve(
        new Response('[1,2]', {
          headers: { date: 'Mon, 21 Dec 2026 08:00:00 GMT', age: '37' },
        }),
      );
    };
    const r = await getJson('/Mode/tube/Arrivals?count=-1', {
      base,
      key: KEY,
      timeoutMs: 1000,
      fetchFn,
      now: () => 5,
    });
    expect(new URL(seen).searchParams.get('app_key')).toBe(KEY);
    expect(new URL(seen).searchParams.get('count')).toBe('-1');
    expect(r).toMatchObject({
      ok: true,
      status: 200,
      body: [1, 2],
      age: 37,
      receivedAt: 5,
      error: null,
    });
    expect(r.date).toBe(Date.UTC(2026, 11, 21, 8, 0, 0));
  });

  it('works without a key', async () => {
    let seen = '';
    const fetchFn: FetchFn = (url) => {
      seen = url;
      return Promise.resolve(new Response('[]'));
    };
    await getJson('/x', { base, key: undefined, timeoutMs: 1000, fetchFn });
    expect(seen).toBe(`${base}/x`);
  });

  it('reports HTTP errors without a body', async () => {
    const fetchFn: FetchFn = () => Promise.resolve(new Response('busy', { status: 503 }));
    const r = await getJson('/x', { base, key: KEY, timeoutMs: 1000, fetchFn });
    expect(r).toMatchObject({
      ok: false,
      status: 503,
      body: null,
      error: 'HTTP 503',
      date: null,
      age: 0,
    });
  });

  it('never throws, and never leaks the key in an error', async () => {
    const fetchFn: FetchFn = (url) => Promise.reject(new TypeError(`fetch failed for ${url}`));
    const r = await getJson('/x', { base, key: KEY, timeoutMs: 1000, fetchFn });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('TypeError: fetch failed');
    expect(r.error).not.toContain(KEY);
  });

  it('times out', async () => {
    const fetchFn: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
      });
    const r = await getJson('/x', { base, key: KEY, timeoutMs: 20, fetchFn });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/TimeoutError/);
  });
});

describe('redact', () => {
  it('replaces every occurrence of the key', () => {
    expect(redact(`a ${KEY} b ${KEY}`, KEY)).toBe('a *** b ***');
    expect(redact('a b', undefined)).toBe('a b');
  });
});
