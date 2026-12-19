// services/ingest entry point. For now it runs only the interim TfL logger
// (docs/SPEC.md §14.1, Q8); the engines and the push to the Worker come in
// Phase 2. Configuration comes from the environment (see env.example).

import { accessSync, constants, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { ObsWriter } from './obs/writer.ts';
import { TflLogger } from './logger.ts';
import { redact } from './tfl/client.ts';
import { nextTickAt } from './schedule.ts';

/** /healthz turns unhealthy when nothing was written, or no fetch succeeded, for this long. */
const STALE_MS = 180_000;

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
  const logger = new TflLogger(writer, {
    base: 'https://api.tfl.gov.uk',
    key,
    timeoutMs: 8_000,
  });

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
