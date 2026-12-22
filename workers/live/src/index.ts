// The live Worker (docs/SPEC.md §4.1): every route goes to the one Durable
// Object, "london". The web app is served by Cloudflare Pages (SPEC §15 C2,
// changed 2026-12-19), so this Worker serves no static assets.

import type { LiveEnv } from './live-map.ts';
import { stationPath, trainPath } from './protocol.ts';

export { LiveMap } from './live-map.ts';

const ROUTES = new Set(['/ws', '/snapshot', '/ingest', '/health']);

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    if (!ROUTES.has(pathname) && stationPath(pathname) === null && trainPath(pathname) === null) {
      return new Response('Not found', { status: 404 });
    }
    if (request.method === 'OPTIONS') {
      // Only simple GETs are made cross-origin; nothing needs a preflight.
      return new Response(null, { status: 204 });
    }
    return env.LIVE.getByName('london').fetch(request);
  },
} satisfies ExportedHandler<LiveEnv>;
