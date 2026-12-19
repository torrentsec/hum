// services/ingest entry point: the TfL logger (docs/SPEC.md §14.1, Q8) and,
// when configured, the live engine and push to the Worker (§4.2) on the same
// fetches. Configuration comes from the environment (see env.example).

import { accessSync, constants, mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadNetwork } from '@hum/engine';
import type { NetworkFile } from '@hum/geo';
import { LivePipeline } from './live/pipeline.ts';
import { ObsWriter } from './obs/writer.ts';
import { TflLogger } from './logger.ts';
import { redact } from './tfl/client.ts';
import { nextTickAt } from './schedule.ts';

/** /healthz turns unhealthy when nothing was written, or no fetch succeeded, for this long. */
const STALE_MS = 180_000;

/** The network build the web app ships (the Docker image keeps the repo layout). */
const NETWORK_FILE = fileURLToPath(
  new URL('../../../apps/web/public/geo/network.v1.json', import.meta.url),
);

/**
 * The live engine and push (SPEC §4.2), when INGEST_URL and INGEST_TOKEN are
 * set; otherwise ingest only logs.
 */
function startLive(env: NodeJS.ProcessEnv, root: string): LivePipeline | null {
  const url = env['INGEST_URL'] ?? '';
  const token = env['INGEST_TOKEN'] ?? '';
  if (url === '' || token === '' || url.includes('<')) {
    console.info('live push off: INGEST_URL or INGEST_TOKEN not set');
    return null;
  }
  const path = env['NETWORK_FILE'] ?? NETWORK_FILE;
  const net = loadNetwork(JSON.parse(readFileSync(path, 'utf8')) as NetworkFile);
  console.info(`live push on: network ${net.hash}, ${String(net.segments.length)} segments`);
  return new LivePipeline(net, {
    url,
    token,
    statePath: join(root, 'tracker.json'),
    boot: Date.now(),
  });
}

function main(): void {
  const env = process.env;
  const root = env['OBS_DIR'] ?? '/data';
  const key = env['TFL_APP_KEY'] === '' ? undefined : env['TFL_APP_KEY'];
  const port = Number(env['HEALTH_PORT'] ?? 8080);

  // Fail fast (and loudly) if the data folder isn't writable.
  try {
    mkdirSync(join(root, 'spool'), { recursive: true });
    accessSync(join(root, 'spool'), constants.W_OK);
  } catch (error) {
    console.error(
      `cannot write to ${root}: ${error instanceof Error ? error.message : String(error)}. ` +
        'On the host: mkdir -p data && sudo chown 1000:1000 data',
    );
    process.exit(1);
  }

  const writer = new ObsWriter(
    root,
    { tfl: { period: 'five-min' }, status: { period: 'day', publishEachAppend: true } },
    {
      onFile: (file) => {
        if (file.final)
          console.info(`wrote ${file.key} (${String(file.rows)} rows, ${String(file.bytes)} B)`);
      },
      onError: (message) => {
        console.error(message);
      },
    },
  );
  writer.recover(Date.now());
  const live = startLive(env, root);
  const logger: TflLogger = new TflLogger(
    writer,
    { base: 'https://api.tfl.gov.uk', key, timeoutMs: 8_000 },
    console,
    live ? (tickMs, responses) => live.tick(tickMs, responses, logger.health) : null,
  );

  console.info(
    `ingest logger: writing under ${join(root, 'obs')}; TfL key ${key ? 'set' : 'not set (anonymous)'}`,
  );

  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  const schedule = (): void => {
    if (stopping) return;
    timer = setTimeout(
      () => {
        // Whole seconds: the log's `t` is seconds since the bucket start.
        const tickMs = Math.floor(Date.now() / 1000) * 1000;
        logger
          .tick(tickMs)
          .catch((error: unknown) => {
            const text = error instanceof Error ? (error.stack ?? error.message) : String(error);
            console.error(`tick failed: ${redact(text, key)}`);
          })
          .finally(schedule);
      },
      nextTickAt(Date.now()) - Date.now(),
    );
  };
  schedule();

  const server = createServer((req, res) => {
    if (req.url !== '/healthz') {
      res.writeHead(404).end();
      return;
    }
    const now = Date.now();
    const { lastWrite, lastFetchOk } = logger.health;
    const healthy = now - lastWrite < STALE_MS && now - lastFetchOk < STALE_MS;
    res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ healthy, ...logger.health }));
  });
  server.listen(port, '127.0.0.1');

  const stop = (signal: string): void => {
    console.info(`${signal}: stopping (spools are already on disk)`);
    stopping = true;
    clearTimeout(timer);
    server.close();
  };
  process.on('SIGTERM', () => {
    stop('SIGTERM');
  });
  process.on('SIGINT', () => {
    stop('SIGINT');
  });
}

main();
