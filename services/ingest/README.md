# services/ingest

The home-server side of Hum (docs/SPEC.md §3, §4.2, §14). It runs the **logger**
(SPEC §14.1, Q8) and, once `INGEST_URL` and `INGEST_TOKEN` are set in `.env`, the
**live engine** on the same fetches: every 30 s it positions every train and
pushes the snapshot to the live Worker (SPEC §4.2). Without them it only logs.

The logger writes:

- every 30 s, every arrivals prediction for tube, DLR, Overground, Elizabeth line
  and trams;
- every 2 min, line status (logged when it changes).

Files, in UTC:

- `data/obs/tfl/YYYY/MM/DD/HHmm.ndjson.gz` (one per 5 min);
- `data/obs/status/YYYY/MM/DD.ndjson.gz` (one per day).

Disk use is ≈ 180–250 MB/day (63 KB per tick on a Saturday morning; weekday peaks
are busier), so ≈ 6–7.5 GB a month. Files stay local until the R2 upload arrives
in Phase 2.1.

## Run it on the OptiPlex

Needs Docker with Compose ≥ 2.24.

```sh
git clone https://github.com/torrentsec/hum.git && cd hum   # or: git pull
git checkout claude/bold-thompson-ve5z90                    # main, once PR #2 is merged
cd services/ingest
cp env.example .env       # TFL_APP_KEY optional; INGEST_URL + INGEST_TOKEN turn on the push
mkdir -p data             # must be writable by uid 1000, the container's user
docker compose build --pull && docker compose up -d
```

## Check it

- `docker compose ps` shows `healthy` within about 2 minutes.
- `docker compose logs --tail 20` prints `wrote obs/tfl/…` every 5 minutes, and
  `live push on: network …` at start when the push is configured. A push that
  keeps failing logs `push failed …` once, then every 20th time.
- `curl -s https://<worker-host>/health` shows the last push's age and the
  engine's counts (trains per mode, dropped predictions, engine time).
- `ls data/obs/tfl/$(date -u +%Y/%m/%d)/` lists the day's files, and `du -sh data/obs`
  shows the space used.
- If the container keeps restarting with `cannot write to /data`, run
  `sudo chown 1000:1000 data`.
- `unhealthy` means nothing was written, or no arrivals request succeeded, for
  3 minutes. While TfL can't be reached the log also says
  `no usable arrivals response for N min` every 15 minutes.
- Docker only marks the container unhealthy; it doesn't restart it or tell you.
  For an alert, run this from cron every 10 minutes and notify on any output:
  `docker inspect --format '{{.State.Health.Status}}' $(docker compose ps -q ingest) | grep -v '^healthy$'`

## Update, stop

- Update: `git pull && docker compose build --pull && docker compose up -d`. Rows
  are spooled to disk on every tick and finished files are fsynced, so a restart
  loses nothing.
- A `….1.ndjson.gz` next to a `….ndjson.gz` means the clock stepped back across a
  restart: both are kept, nothing is overwritten. A `data/spool/…/*.bad` file is a
  spool that could not be finished after 10 tries; it is kept for inspection.
- Stop: `docker compose down`. The data stays in `data/`.
- `data/tracker.json` holds the engine's train state, so a restart within 5 min
  keeps train ids; an older file (or one from another network build) is ignored.

## Notes

- Keep the clock NTP-synced. Ubuntu does this by default: `timedatectl` should
  show `System clock synchronized: yes`. Log times are this machine's clock.
- The TfL key is read from `.env` and never logged. Without a key, requests are
  anonymous and may be rate-limited.
- Tests: `pnpm --filter @hum/ingest test`.
