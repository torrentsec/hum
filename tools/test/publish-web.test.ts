import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bundle, checkBranch, liveUrl } from '../publish-web.mjs';

type PagesWorker = { default: { fetch(request: Request): Response } };

async function load(source: string): Promise<PagesWorker> {
  const file = join(mkdtempSync(join(tmpdir(), 'pages-')), '_worker.mjs');
  writeFileSync(file, source);
  return (await import(pathToFileURL(file).href)) as PagesWorker;
}

describe('publish-web', () => {
  it('pins production to the hum-live Worker and previews to their own', () => {
    expect(liveUrl('main', 'sub')).toBe('https://hum-live.sub.workers.dev');
    expect(liveUrl('phase-3', 'sub')).toBe('https://phase-3-hum-live.sub.workers.dev');
  });

  it('accepts only plain branch names', () => {
    expect(checkBranch('main')).toBe('main');
    expect(checkBranch('phase-2')).toBe('phase-2');
    for (const bad of ['', 'Main', 'production', 'a/b', '-x', 'x'.repeat(29)]) {
      expect(() => checkBranch(bad), bad).toThrow();
    }
  });

  it('refuses files it has no content type for', () => {
    expect(() => bundle([['/font.woff2', '']])).toThrow(/content type/);
  });

  it('serves the embedded files with cache headers', async () => {
    const worker = await load(
      bundle([
        ['/index.html', '<!doctype html><title>Hum</title>'],
        ['/assets/index-abc.js', 'console.log("hi")'],
        ['/geo/network.v1.json', '{"v":1}'],
      ]),
    );
    const get = (path: string, method = 'GET') =>
      worker.default.fetch(new Request(`https://hum.example${path}`, { method }));

    const home = get('/');
    expect(home.status).toBe(200);
    expect(home.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(home.headers.get('cache-control')).toBe('public, max-age=60');
    expect(await home.text()).toContain('<title>Hum</title>');

    const js = get('/assets/index-abc.js');
    expect(js.headers.get('cache-control')).toContain('immutable');
    expect(await get('/geo/network.v1.json').json()).toEqual({ v: 1 });

    expect(await get('/', 'HEAD').text()).toBe('');
    expect(get('/missing').status).toBe(404);
    expect(get('/', 'POST').status).toBe(404);
  });
});
