#!/usr/bin/env node
// Publishes apps/web to the Cloudflare Pages project `hum`, and nothing else
// (CLAUDE.md "Hard constraints"). Branch `main` is production; any other branch
// is a preview at https://<branch>.hum-673.pages.dev.
//
//   pnpm --filter @hum/web publish:prod        # production (the pinned command)
//   node tools/publish-web.mjs <branch>         # a preview
//
// 1. Builds apps/web with VITE_LIVE_URL set to the matching hum-live Worker
//    (production: hum-live, preview <b>: <b>-hum-live), looking up the account's
//    workers.dev subdomain so that it never lands in this public repo.
// 2. In GitHub Actions (the production deploy on every merge to main,
//    .github/workflows/deploy.yml): uploads dist/ as static files with
//    Wrangler, so Pages serves them itself (with `_headers`) and page requests
//    cost no Worker request.
// 3. Elsewhere (a cloud session): bundles dist/ into one Pages `_worker.js`
//    with every file embedded, and creates the deployment with the Pages
//    direct-upload API. Stopgap: a cloud session's proxy replaces the
//    Authorization header that Pages' asset-upload JWT needs, so Wrangler
//    cannot upload assets from there. The cost: every page request runs a
//    Worker and counts against the account's free 100k requests a day, until
//    the next deploy from GitHub Actions.
//
// Needs CLOUDFLARE_ACCOUNT_ID. Auth: CLOUDFLARE_API_TOKEN, or the session proxy.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

export const PROJECT = 'hum';
export const WORKER = 'hum-live';
export const PRODUCTION_BRANCH = 'main';
/** Workers Free: 3 MB per script after compression. */
const MAX_GZIP_BYTES = 3 * 1024 * 1024;

/** @type {Record<string, string>} */
export const TYPES = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json',
  md: 'text/markdown; charset=utf-8',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  webmanifest: 'application/manifest+json',
  png: 'image/png',
};

/** Extensions read as bytes and embedded as base64 (the app icons). */
export const BINARY = new Set(['png']);

/** Pages' own config files: read by Pages on a static upload, never served. */
export const PAGES_CONFIG = new Set(['/_headers', '/_redirects']);

/** Pages serves the files itself here: GitHub Actions is outside the session proxy. */
const STATIC = process.env['GITHUB_ACTIONS'] === 'true';

/** @param {string} branch */
export function checkBranch(branch) {
  if (!/^[a-z0-9][a-z0-9-]{0,27}$/.test(branch) || branch === 'production') {
    throw new Error(
      `bad branch "${branch}": lowercase letters, digits and dashes (main = production)`,
    );
  }
  return branch;
}

/**
 * The hum-live Worker that a build for this Pages branch talks to.
 * @param {string} branch
 * @param {string} subdomain the account's workers.dev subdomain
 */
export function liveUrl(branch, subdomain) {
  const name = branch === PRODUCTION_BRANCH ? WORKER : `${branch}-${WORKER}`;
  return `https://${name}.${subdomain}.workers.dev`;
}

/**
 * One Pages `_worker.js` that serves the given files. Paths start with `/`.
 * Hashed files under /assets/ are immutable; the rest revalidate after a minute.
 * Binary files (BINARY) are embedded as base64 and decoded once when the Worker starts.
 * @param {Array<[string, string | Uint8Array]>} files [path, text or bytes]
 */
export function bundle(files) {
  const entries = files.map(([path, content]) => {
    const ext = path.split('.').pop() ?? '';
    const type = TYPES[ext];
    if (!type) throw new Error(`no content type for ${path} (add it to TYPES)`);
    const binary = BINARY.has(ext);
    if (binary !== content instanceof Uint8Array) {
      throw new Error(`${path}: ${binary ? 'bytes' : 'text'} expected`);
    }
    const body = content instanceof Uint8Array ? Buffer.from(content).toString('base64') : content;
    return JSON.stringify([path, [body, type, path.startsWith('/assets/'), binary]]);
  });
  return `const FILES = new Map([\n${entries.join(',\n')}\n]);
for (const hit of FILES.values()) {
  if (hit[3]) hit[0] = Uint8Array.from(atob(hit[0]), (c) => c.charCodeAt(0));
}
export default {
  fetch(request) {
    const path = new URL(request.url).pathname;
    const hit = FILES.get(path === '/' ? '/index.html' : path);
    if (!hit || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
    }
    const [body, type, immutable] = hit;
    return new Response(request.method === 'HEAD' ? null : body, {
      headers: {
        'content-type': type,
        'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=60',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'strict-origin-when-cross-origin',
      },
    });
  },
};
`;
}

/** @param {string} dir */
function walk(dir) {
  /** @type {string[]} */
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {import('node:child_process').SpawnSyncOptions} [opts]
 */
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    shell: process.platform === 'win32',
    ...opts,
  });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${String(res.status)})`);
  return typeof res.stdout === 'string' ? res.stdout.trim() : '';
}

/**
 * @param {string} account
 * @param {string} path
 * @param {RequestInit} [init]
 * @returns {Promise<any>}
 */
async function api(account, path, init = {}) {
  const token = process.env['CLOUDFLARE_API_TOKEN'];
  const headers = new Headers(init.headers);
  if (token) headers.set('authorization', `Bearer ${token}`);
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}${path}`, {
    ...init,
    headers,
  });
  /** @type {any} */
  const body = await res.json();
  if (!res.ok || !body.success) {
    throw new Error(`${path}: HTTP ${res.status} ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.result;
}

/** @param {string} branch */
async function publish(branch) {
  const account = process.env['CLOUDFLARE_ACCOUNT_ID'];
  if (!account) throw new Error('set CLOUDFLARE_ACCOUNT_ID');
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const web = join(repo, 'apps', 'web');

  const dirty = run('git', ['status', '--porcelain'], { cwd: repo }) !== '';
  if (branch === PRODUCTION_BRANCH && dirty) {
    throw new Error('the working tree has changes: commit them before a production publish');
  }
  const commit = run('git', ['rev-parse', 'HEAD'], { cwd: repo });

  /** @type {{ subdomain: string }} */
  const { subdomain } = await api(account, '/workers/subdomain');
  const live = liveUrl(branch, subdomain);
  console.info(`building apps/web for ${live}`);
  run('pnpm', ['--filter', '@hum/web', 'build'], {
    cwd: repo,
    stdio: 'inherit',
    env: { ...process.env, VITE_LIVE_URL: live },
  });

  const dist = join(web, 'dist');
  if (STATIC) {
    // Project and branch are pinned as above; Wrangler comes from workers/live.
    const args = ['pages', 'deploy', dist, '--project-name', PROJECT, '--branch', branch];
    args.push('--commit-hash', commit, `--commit-dirty=${String(dirty)}`);
    run('pnpm', ['--filter', '@hum/live', 'exec', 'wrangler', ...args], {
      cwd: repo,
      stdio: 'inherit',
    });
    return;
  }
  /** @type {Array<[string, string | Uint8Array]>} */
  const files = walk(dist)
    .map((p) => '/' + relative(dist, p).split(sep).join('/'))
    .filter((path) => !PAGES_CONFIG.has(path))
    .map((path) => [
      path,
      BINARY.has(path.split('.').pop() ?? '')
        ? new Uint8Array(readFileSync(join(dist, path)))
        : readFileSync(join(dist, path), 'utf8'),
    ]);
  const source = bundle(files);
  const gz = gzipSync(source).length;
  if (gz > MAX_GZIP_BYTES)
    throw new Error(`_worker.js is ${gz} bytes gzipped, over the 3 MB limit`);
  console.info(`${files.length} files, _worker.js ${(gz / 1024).toFixed(0)} KiB gzipped`);

  const form = new FormData();
  form.set('manifest', '{}');
  form.set('branch', branch);
  form.set('commit_hash', commit);
  form.set('commit_dirty', String(dirty));
  form.set(
    '_worker.js',
    new Blob([source], { type: 'application/javascript+module' }),
    '_worker.js',
  );
  /** @type {{ id: string, url: string, environment: string, latest_stage: { name: string, status: string } }} */
  let dep = await api(account, `/pages/projects/${PROJECT}/deployments`, {
    method: 'POST',
    body: form,
  });
  for (let i = 0; i < 30 && dep.latest_stage.status !== 'success'; i++) {
    if (dep.latest_stage.status === 'failure') break;
    await new Promise((r) => setTimeout(r, 2000));
    dep = await api(account, `/pages/projects/${PROJECT}/deployments/${dep.id}`);
  }
  console.info(
    `${dep.environment} deployment ${dep.id}: ${dep.latest_stage.name} ${dep.latest_stage.status}`,
  );
  console.info(dep.url);
  if (dep.latest_stage.status !== 'success') process.exitCode = 1;
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const proxied = process.env['HTTPS_PROXY'] ?? process.env['https_proxy'];
  if (proxied && !process.env['NODE_USE_ENV_PROXY']) {
    // Node's fetch ignores HTTPS_PROXY unless this is set at startup.
    const res = spawnSync(process.execPath, process.argv.slice(1), {
      stdio: 'inherit',
      env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
    });
    process.exit(res.status ?? 1);
  }
  const branch = process.argv[2];
  if (!branch) {
    console.error('usage: node tools/publish-web.mjs <branch>   (main = production)');
    process.exit(2);
  }
  publish(checkBranch(branch)).catch((/** @type {unknown} */ err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
