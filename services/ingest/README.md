# services/ingest

The home-server side of Hum (docs/SPEC.md §3, §4.2, §14). Today it runs only the
**interim logger** (SPEC §14.1, Q8):

- every 30 s, every arrivals prediction for tube, DLR, Overground, Elizabeth line
  and trams;
- every 2 min, line status (logged when it changes).

Files, in UTC:

- `data/obs/tfl/YYYY/MM/DD/HHmm.ndjson.gz` (one per 5 min);
- `data/obs/status/YYYY/MM/DD.ndjson.gz` (one per day).

Disk use is ≈ 180–200 MB/day. Files stay local until the R2 upload arrives in
Phase 2.1.

## Run it on the OptiPlex

Needs Docker with Compose ≥ 2.24.

```sh
git clone https://github.com/torrentsec/hum.git && cd hum   # or: git pull
git checkout claude/bold-thompson-ve5z90                    # main, once PR #1 is merged
cd services/ingest
cp env.example .env       # optional for the logger: add TFL_APP_KEY
mkdir -p data             # must be writable by uid 1000, the container's user
docker compose up -d --build
```

## Check it

- `docker compose ps` shows `healthy` within about 2 minutes.
- `docker compose logs --tail 20` prints `wrote obs/tfl/…` every 5 minutes.
- `ls data/obs/tfl/$(date -u +%Y/%m/%d)/` lists the day's files, and `du -sh data/obs`
  shows the space used.
- If the container keeps restarting with `cannot write to /data`, run
  `sudo chown 1000:1000 data`.

## Update, stop

- Update: `git pull && docker compose up -d --build`. Rows are spooled to disk on
  every tick, so a restart loses nothing.
- Stop: `docker compose down`. The data stays in `data/`.

## Notes

- Keep the clock NTP-synced. Ubuntu does this by default: `timedatectl` should
  show `System clock synchronized: yes`. Log times are this machine's clock.
- The TfL key is read from `.env` and never logged. Without a key, requests are
  anonymous and may be rate-limited.
- Tests: `pnpm --filter @hum/ingest test`.
