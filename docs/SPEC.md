# Hum: specification

Status: **approved by Daniel at the Phase 0 checkpoint (2026-12-19)**, with the
decisions in §15 applied. Items marked _(proposed)_ were approved as proposed
unless §15 says otherwise. Items marked ❓ are unverified API facts to confirm
with `api-scout`.

---

## 1. Product

Hum is a live map of every train moving across Greater London: Tube, DLR, the six
London Overground lines, the Elizabeth line, trams, and National Rail out to the
Greater London boundary (≈ zone 6), on one geographic map, in near real time.

Why it exists: other live maps cover only the Tube (traintimes.org.uk,
londonunderground.live) or only central London (ZONE ONE). Hum's edge:

1. **Full coverage**: every rail mode, all of Greater London, one map.
2. **Delay / gap heatmap**: segments glow warmer where National Rail trains run
   late, or where the gap between TfL trains is well above normal.
3. **Station busyness**: live crowding when you tap a station.

Look and feel: dark, calm, almost ambient (the "hum" of the city). Trains are small
glowing dots that glide; nothing jumps or teleports. Mobile first.

**Performance target**: 60 fps with ≈ 600 trains on a mid-range phone (Moto G
class, 4× CPU throttle in DevTools as the proxy). Lighthouse mobile ≥ 90 (Phase 5).

**Non-goals for v1**: journey planning (a rail-only planner is Phase 6, after v1:
§16, docs/ROUTING.md), accounts, buses, push notifications.

Success criteria for v1: every running train is visible within ≈ 45 s of reality;
no visible backward moves or jumps; delay/gap heat visibly matches disruption
reported elsewhere; **$0/month** running cost (Cloudflare free tier + the home
server, Q1).

## 2. Hard constraints

- **Branding.** No TfL, Underground or National Rail names, roundels or logos in UI,
  metadata or assets. Never imply the app is official. Line and station names are
  used as plain descriptive text (Q2), and lines are drawn in their **official
  line colours** (Daniel's decision, Q3); the "independent project" notice (§9)
  stays on the About panel.
- **Attributions** shown in the About panel and the map footer (§9).
- **Secrets**: `TFL_APP_KEY`, the NROD and Rail Data Marketplace credentials and
  the R2 token live only in `services/ingest/.env` on the home server.
  `INGEST_TOKEN` lives there and in `.dev.vars` (local Worker) and Wrangler
  secrets (deployed Worker and Previews). The Worker itself never calls an
  upstream API. They are gitignored, denied to Claude's
  Read/Edit tools and blocked in Bash by `.claude/hooks/guard-bash.mjs`. Daniel sets
  them; Claude asks.
- **Git.** Commits authored as torrentsec; no AI attribution anywhere; small
  conventional commits; one branch per phase; a PR at the end of each phase; Daniel
  merges.
- **Cost.** Cloudflare **free tier only**, plus the home server (Dell OptiPlex):
  Daniel's decision (Q1). No paid resource, ever, without his explicit OK.
  Upstream calls per interval are constant, independent of user count. Clients
  never call TfL or Network Rail.

## 3. Architecture

Everything that calls an upstream API or runs an engine lives on the home server.
Cloudflare, on the **free tier** (Q1), only stores the latest snapshot and fans it
out.

```
   TfL Unified API                      Network Rail open data (TRUST, SCHEDULE)
   (arrivals, status, crowding, lifts)  Rail Data Marketplace (Darwin Push Port)
          ▲ 5 GETs / 30 s + overlays            │ push (STOMP, Kafka)
          │                                     ▼
┌─────────┴─────────────────────────────────────────────────────┐
│ services/ingest (Docker on the OptiPlex, always on)            │
│  TfL poll → TfL engine ─────────┐                              │
│  TRUST + Darwin → NR engine ────┴→ snapshot + delta (§8)       │
│  history log → local disk → R2 `hum-obs` (§14)                 │
└─────────┬─────────────────────────────────────────────────────┘
          │ POST /ingest every 30 s (bearer INGEST_TOKEN)
          ▼
┌────────────────────────────────────┐
│ workers/live (Cloudflare, free)    │
│  Worker: live routes only          │
│  DO "london": store + fan-out only │
└─────────┬──────────────────────────┘
          │ WebSocket (deltas) / GET /snapshot (fallback)
          ▼
  apps/web on Cloudflare Pages (MapLibre + deck.gl): loads
  /geo/network.v1.json once, dead-reckons between snapshots
```

| Package                         | Runtime                      | Role                                                                                                         |
| ------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `packages/engine`               | pure TS, no I/O              | positions, tracking, heat, wire format. Used by ingest; small helpers shared with the client                 |
| `packages/geo`                  | Node, build time only        | produces `apps/web/public/geo/*` from TfL, NaPTAN, CORPUS, BPLAN, OSM                                        |
| `services/ingest`               | Node 22 in Docker (OptiPlex) | TfL polling, NR feeds (TRUST + Darwin, §7.5), both engines, overlay polling, history log, push to the Worker |
| `workers/live`                  | Workers + one DO (free tier) | snapshot store, WebSocket fan-out, crowding cache (the web app is on Pages, §15 C2)                          |
| `apps/web`                      | browser                      | rendering, smoothing, UI                                                                                     |
| `services/analytics` (Phase 2b) | Node in Docker (OptiPlex)    | nightly jobs: learned run times, roll-ups, deletions; the Phase 6 timetable build                            |

Decided stack: pnpm monorepo, TypeScript strict (TS 6.0; see PROGRESS.md),
Node 22, Vite, MapLibre GL, deck.gl, Wrangler, Vitest 4, ESLint 10 + Prettier.

Trade-off accepted with Q1: the home server is a single point of failure for every
live train (§4.3). The interim logger (Q8) is the first piece of `services/ingest`.

## 4. Live pipeline: services/ingest → workers/live

### 4.1 Routes (Worker)

| Route                  | Handler | Notes                                                                                                                        |
| ---------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `GET /ws`              | DO      | WebSocket upgrade; hibernatable                                                                                              |
| `GET /snapshot`        | DO      | latest full snapshot JSON; `ETag: <seq>`; edge-cached 5 s                                                                    |
| `POST /ingest`         | DO      | services/ingest only: `Authorization: Bearer <INGEST_TOKEN>`, constant-time compare, ≤ 256 KB; envelope below                |
| `GET /station/:naptan` | DO      | next trains at one station from the DO's latest predictions (§11, station sheet; also on the socket); never an upstream call |
| `GET /train/:id`       | DO      | one train's journey by its map id, from the same predictions (§11, train card; also on the socket); never an upstream call   |
| `GET /health`          | DO      | last push and its age, train counts per mode, sockets, upstream and `obs` health as reported by ingest (§14)                 |
| everything else        | Worker  | 404. The web app is on Cloudflare Pages (§15 C2) and names this Worker in `VITE_LIVE_URL` at build time                      |

Browser origins are limited by the `ORIGINS` var (exact origins or `https://*.<host>`
for one leading label): the WebSocket upgrade from any other origin gets 403, and
`/snapshot` and `/health` send CORS headers only to allowed origins. Requests with no
`Origin` (ingest, curl) are not browser requests and pass.

### 4.2 The ingest loop and the Durable Object

**Ingest loop (services/ingest, every 30 s, aligned to :00 / :30 + 2 s).**

1. Fetch arrivals for `tube`, `dlr`, `overground` and `elizabeth-line` in parallel
   (`/Mode/{mode}/Arrivals?count=-1`; ✅ one mode per call, a comma list returns 404).
   Measured 2026-12-19 06:15 (Sat, off-peak): 1.75 + 0.15 + 1.54 + 0.85 MB raw
   ≈ 4.3 MB (≈ 310 KB gzipped), 0.3–0.65 s each. `/Line/{all ids}/Arrivals` also
   works as a single call (6.3 MB, 4.7 s): the fallback. Each fetch has an 8 s
   timeout. Responses are CDN-cached (`max-age=30, s-maxage=60`; prediction
   `timestamp`s were 38–58 s old), so poll on a 30 s cadence and treat every
   prediction as an absolute ETA. Record the HTTP `Date` and `Age` headers and the
   receive time. ✅ The per-mode responses omit `timeToStation` on every record
   (0 of 7,223) and leave `direction` blank on 6–23 %; the all-lines call has both.
   The engine needs neither: it uses `expectedArrival`, and direction comes from the
   resolved pattern. Trams: §5.6.
2. Run the TfL engine (§5) with `now`, the previous tracker state and the network.
3. Advance the NR engine's trains to `now` (§7).
4. Compute heat (§5.8), build the snapshot and the delta (§8), and POST the
   envelope to `/ingest` (8 s timeout, one retry). A failed push is never queued:
   the next tick sends a fresh one.
5. After the push, append this tick's rows to the history log (§14). Its own
   try/catch: logging never delays or breaks serving.
6. Overlay polls due this tick (§12): line status every 2 min, lifts every 3 min,
   1/10 of the live-crowding stations (each station every 5 min), typical crowding
   curves weekly. Each has its own cache and failure counter; results ride the
   next push.
7. Always schedule the next tick in `finally`.

A failed mode keeps its trains for up to 2 ticks (marked stale), then drops them.

**No idle slow-down.** The history log (§14) needs every tick, so ingest polls
every 30 s whether or not anyone is watching. Upstream calls stay constant per
interval whatever the audience.

**Ingest's local state** (SQLite file on the OptiPlex volume, survives restarts):

```sql
tracker(key TEXT PRIMARY KEY, net TEXT, value TEXT)  -- engine state, JSON
headway(seg TEXT, band INTEGER, ewma_s REAL, n INTEGER, PRIMARY KEY (seg, band))
```

`band` = hour-of-week bucket (Europe/London), 168 values. Tracker rows hold array
indices into one network build, so they carry its `net` hash and are discarded on
restore when the hash differs (after a geo rebuild). `headway.seg` is the stable
key `lineId:fromNaptan>toNaptan`, so learned headways survive rebuilds.

**Push envelope** (JSON, ≈ 30–60 KB raw):
`{"v":1,"seq":n,"sent":<ms>,"net":"<hash>","boot":<ms>,"snap":"<Snapshot JSON text>","delta":"<Delta JSON text>","overlays":{…}|null,"health":{…}}`.
`snap` and `delta` travel as pre-serialised strings, so the DO forwards them
without re-encoding. `seq` is the tick's slot number (`floor(tick / 30 s)`), so a
skipped tick leaves a gap that clients see and resync on. `boot` is when the ingest
process started: its delta encoder starts empty, so a new `boot` makes the DO send
every socket a fresh hello instead of that first delta.

**The Durable Object** (one instance, `getByName('london')`, SQLite-backed,
WebSocket Hibernation API). It has no alarm, makes no upstream calls and runs no
engine. On each push it:

1. checks the token (both sides SHA-256 hashed, then compared in constant time; an
   unset or short secret never matches), the size, `net`, `boot` and `seq`. Same
   `boot` and `net`: `seq` must grow, else 409. An older `boot` (a process still
   running after a restart) gets 409. A new `boot` or `net`: accepted as a fresh start;
2. stores `snap`, `seq`, `boot`, overlays and health in SQLite (two row writes per push);
3. sends the delta text to every socket (`ctx.getWebSockets()`), or a fresh hello
   on a fresh start.

The handler must stay well inside the free plan's 10 ms CPU per invocation (§10).
A Worker's clock does not advance while it computes, so the handler cannot time
itself: read CPU time from the dashboard's Workers metrics. `/health` reports the
last push and its age, `seq`, `net`, the socket count and ingest's own health
(trains per mode, dropped predictions, engine time).

```sql
snapshot(id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER, ts INTEGER, net TEXT, boot INTEGER, body TEXT)
crowding(station TEXT PRIMARY KEY, live TEXT, typical TEXT, updated INTEGER)  -- push mode only (§13.2); not built
meta(key TEXT PRIMARY KEY, value TEXT)  -- last push, ingest health
```

**WebSocket protocol.** Server → client JSON text frames:

- `{"type":"hello","v":1,"sent":<ms>,"net":"<network hash>","snap":<Snapshot>}` on
  connect, built by string concatenation from the stored snapshot.
- `{"type":"delta","v":1,"sent":<ms>,"seq":n,"ts":…,"t":[…],"gone":[…],"heat":[…]}` per push.
- `sent` is the DO's send time (epoch ms); clients sync their clock on it, never
  on `ts` (which can be older).
- Client → server: `{"type":"resync"}` (on a `seq` gap, at most every 5 s per
  socket) and `{"type":"station","id":"<NaPTAN>"}` (the station sheet, §11, at
  most once a second per socket), answered on that socket only with
  `{"type":"station", …board}`. Anything else is ignored. Pings use
  `setWebSocketAutoResponse` so they never wake the DO.

If `net` differs from the client's cached network, the client refetches
`/geo/network.v1.json`.

### 4.3 Failure modes

| Failure                                           | Behaviour                                                                                                                                                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TfL 5xx / timeout                                 | ingest keeps last positions, extrapolates ≤ 2 ticks, flags stale, then drops; banner after 90 s                                                                                |
| NR feeds stop (> 120 s)                           | NR trains fade out; About panel shows "rail feed paused"                                                                                                                       |
| **Home server or ingest down** (no push for 90 s) | clients see no delta for 90 s → "Live feed paused" banner; trains stop at their last ETA and dim; `/snapshot` serves the last snapshot with its age. The accepted Q1 trade-off |
| Push fails (network)                              | not queued; the next tick pushes fresh state                                                                                                                                   |
| DO evicted / redeployed                           | last snapshot restored from SQLite; the next push brings it current                                                                                                            |
| Ingest restarts                                   | tracker restored from its local SQLite if `net` matches; log spool recovered (§14.2)                                                                                           |
| Client WS fails                                   | backoff 1 s → 30 s with jitter; meanwhile poll `/snapshot` every 30 s                                                                                                          |

### 4.4 Polling inside the Durable Object (Cloudflare only)

Daniel, 2026-12-20: "try the cloudflare only version and maybe use advanced
algorithms to compensate the limitations". The DO polls TfL and runs the TfL
engine itself, so the live map needs no home server. Off unless the var
`POLL` is `"on"`; tried on a Worker Preview first, **on in production since
2026-12-20** (Daniel: "always push to production instead of this dev link"),
and then off in Previews: one poll loop per account. The home-server path (§4.2)
stays as it is: `/ingest` answers 409 while `POLL` is on.

**Why it can fit in 10 ms per invocation** (measured 2026-12-20 on a Saturday
15:43 recording, this container's CPU; Cloudflare's differ):

- The whole network in one go cannot: 5.3 MB, parse 10.7 + engine 5.0 ms warm.
  One line at a time can: the largest, the Elizabeth line (1 MB), costs 3.4 ms
  warm; most lines ≤ 1 ms.
- A line's first poll cost 11 ms (the travel-time memo filling up, §5.2); the
  station-pair index (`prepareTravel`, built once) brings it to ≈ 2 ms.
- A fresh isolate compiles the engine on its first runs: the Northern line's
  first poll took 21 ms. A warm-up at module load (`prepareTravel` plus the
  engine over synthetic predictions built from the network, ≈ 60–100 ms) brings
  every line's first poll to ≤ 7 ms. Module load has its own limit (1 s startup
  CPU), separate from the 10 ms.

**The loop.** One alarm chain on the DO `london`. Each 30 s window W (aligned to
:00 and :30, so `seq = floor(ts / 30 s)` and clients are unchanged):

1. **Slices** at W + 2 s + i·Δ (Δ = 24 s / k for k slices). A slice fetches
   `/Line/{id}/Arrivals` for each of its lines, in parallel (one request per
   line, retried as below, 8 s deadline per line, `app_key` from the optional
   secret `TFL_APP_KEY`), then parses, normalises (clock offset from each
   response), builds trips and calls `tracker.update(trips, receivedAt, lines)`
   for the lines that answered: the tracker updates only those lines (§5.2
   step 5, scoped update). A heavy line does this in parts over two or three
   alarms (below). Lines that did not answer: see "Rate limits" below.
2. **Merge** at W + 28 s: every train projected to the merge time with the
   clients' own linear extrapolation (wire.ts), then snapshot and delta, stored
   and sent through the same path as a push (§4.2 steps 2–3). Its `boot` is when
   the poller's tracker was created or restored.
3. **Checkpoint** at the merge: the tracker state in one SQLite row, restored
   after the DO is reset or hibernates when `net` matches and it is < 5 min old.
   The poller's state lives at module level, so an isolate that survives
   hibernation keeps it without a restore.

Any request starts the chain when `POLL` is on and no alarm is set.

**Self-tuning, so the 10 ms holds without the Worker timing itself** (a
Worker's clock does not move while it computes):

1. **Packing.** Each line weighs its estimated CPU: its prediction count at its
   last poll (prior: the Saturday 15:43 counts) × its cost per prediction on
   Cloudflare, + 0.3 ms; a slice adds 0.2 ms. ✅ Costs are a least-squares fit
   of 742 slices' `cpuTimeMs` (Workers observability) against their lines'
   predictions (Preview `cf-poll`, 2026-12-20, every line answering): tube
   8.6 µs, DLR 14.5 µs (no vehicle ids, so larger groups to chain), Overground
   4.0 µs, Elizabeth line 4.5 µs, 0.26 ms a line, 0.16 ms a slice; about 1.4×
   this container's. Lines are packed into slices first-fit decreasing under
   a budget B (µs per invocation); a line heavier than B is a slice of its own.
   The window's plan is made at its first slice. Each alarm logs its step
   (lines, estimates, predictions, body sizes), so the fit can be redone.
2. **Heavy lines run in parts.** A line whose estimate (+ the slice's 0.2 ms)
   exceeds the ceiling below is split over consecutive alarms instead of
   running in one: **two parts** (fetch, parse and normalise | trips and
   tracker update) up to twice the ceiling, **three** (fetch, parse and
   normalise | trips | tracker update) above. Its parts run back to back in the
   window, before the light slices; between them the line's predictions or
   trips wait in memory. If the isolate is reset in between, they are lost and
   the line is polled again from the new plan. ✅ Why (Preview `cf-poll`,
   Sunday 09:03–09:22, 574 alarms, ceiling 4 ms): 12 alarms over 10 ms, 11 of
   them one line on its own (Northern 734–779 predictions 11–14 ms, Elizabeth
   line 1,038–1,151 at 12–21 ms, DLR 11–16 ms), none killed; a weekday peak
   has more. Offline, a Northern poll's CPU is parse 22 %, normalise 11 %,
   trips 39 %, update 33 %. The log names each part, so its share on
   Cloudflare can be measured and the split point moved. ✅ Measured after
   (Sunday 09:31–09:41, 429 alarms, 6–7 lines in parts, ≈ 21 alarms a window):
   CPU p50 3 ms, p90 5 ms, p99 7 ms (was 13–15), 2 over 10 ms (0.5 %, was
   2 %), none killed. Mean CPU of part 1 | part 2: Northern 3.1 | 4.0 ms
   (800 predictions), DLR 1.4 | 3.5, Central 1.9 | 3.1, Elizabeth line
   4.8 | 1.9 (1,256 predictions: its 1.2 MB parse dominates, max 15 ms).
3. **Budget: slow start + AIMD**, as TCP does with a congestion window. B starts
   at its floor (1 ms: about one line per slice) after a boot, doubles each
   clean window up to `ssthresh` (3 ms), then grows by 0.5 ms per clean window
   up to a ceiling of 4 ms: slices took their estimate plus up to 3 ms for
   95 % and 6 ms for 99 % of them (garbage collection), so ≈ 99 % stay under
   10 ms; the rest use the platform's leeway for "infrequent overruns". A
   failure halves `ssthresh` and returns B to its floor. Failure: the alarm
   arrives with `retryCount > 0` (the platform retries an alarm whose handler
   threw or was killed for CPU). The retried slice is replanned under the new
   budget, its lines split. A step that ran out of CPU with one line in it (a
   slice of one line, or one part of a heavy line) cannot be split further, so
   that line sits out the window (its trains coast): retried as it was, it
   would fail again until the platform gave up on the alarm, ending the loop.
   If the poller was just restored (isolate reset), what ran is unknown, so
   every line whose estimate exceeds the ceiling sits out instead. ✅ Measured
   with costs fitted on Cloudflare (335 alarms, 7,000 predictions a window):
   CPU p50 3 ms, p90 6 ms, p99 15 ms; 6 over 10 ms (the Northern line alone,
   10–11 ms, and garbage-collection spikes up to 22 ms), none killed.
4. **Warm-up at module load** (above), only when `POLL` is on.
5. **Empty lines back off.** A line whose poll returned nothing and that has no
   trains is polled every 2, 4, 8 then 16 windows (8 min); one prediction resets
   it. At night this saves calls and alarms.
6. **Even spacing.** Slices are spread over the window, so no invocation waits
   on another and the DO stays awake (no gap ≥ 10 s) while lines are running.

`/health` gains `poll`: on, budget, ssthresh, slices and lines last window,
lines run in parts, predictions, failed lines, failures, boots, backed-off
lines; and per window
the TfL requests, cache hits, retries, failure reasons, the slowest response
and one failure's detail (status, `server`, `x-cache`, `Retry-After`, the
start of the body; never the URL or the key).

**Rate limits** (✅ 2026-12-20, Preview `cf-poll`, no key): TfL answered
**HTTP 429** to 5–13 of 8–14 requests a window. Calls from Cloudflare come from
addresses shared with every other Worker, so the anonymous limit is spent before
we call. The API sits behind a cache (`via: varnish`, `x-cache`,
`s-maxage=60`): single-line URLs that other apps call too were cache hits
(`age` 48–53 s), comma lists always misses. So:

1. **One request per line, at its plain URL** (`/Line/{id}/Arrivals`, no query
   without a key): a hit is served by the cache, which can answer when the
   rate-limited origin would not. A hit is up to 60 s old; the engine already
   works from each prediction's `timestamp` and the response's `Date` (§5.2).
2. **Retry inside the invocation**: a 429, a 5xx or a network error is retried
   up to twice, after `Retry-After` when it is ≤ 1.5 s (longer: no retry), else
   after 0.3–0.8 s with jitter, within the line's 8 s deadline. Waiting costs
   wall time, not CPU. At most 12 lines a slice, so ≤ 36 subrequests (limit 50).
3. **A failed fetch is not a vanished train.** A line that answered in the
   previous window and fails in this one is left alone: its trains keep their
   last predictions and the merge projects them on (they still move). Only from
   its second failed window in a row is it updated with no trips, so its trains
   go stale and age out as in §4.2 (gone after 3 such windows: 2 minutes in all).
4. With `TFL_APP_KEY` (registered: 500 calls a minute) the URLs carry `app_key`
   and may miss the shared cache; the limit is then ours alone.

**Quotas for one poll loop** (free plan, §10):

| Limit                         | Use                                                                                                                                                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DO duration 13,000 GB-s/day   | awake all day: 86,400 s × 0.125 GB = 10,800 GB-s                                                                                                                                                                                                                         |
| DO requests 100k/day          | slices + extra parts + merge per window: 21 on a Sunday morning, 25 on a Sunday afternoon, + ≤ 1 for crowding (§13.2: one slice of their own at most): ≤ 75k/day at a Sunday peak all day, less at night (a weekday peak still to measure); sockets' messages count 1/20 |
| SQLite rows written 100k/day  | head, meta and checkpoint per window: ≈ 5 × 2,880 ≈ 14k/day                                                                                                                                                                                                              |
| Subrequests 50 per invocation | 1 per line in the slice, ≤ 3 with retries; ≤ 12 lines: ≤ 36; crowding fills to ≤ 48 (§13.2)                                                                                                                                                                              |
| TfL                           | ≤ 40 line calls a minute + retries, + ≈ 52 crowding calls (§13.2), constant whatever the audience (§2)                                                                                                                                                                   |

**Only one poll loop per account, ever**: two would need 21,600 GB-s a day and
every Durable Object on the account would stop for the rest of the UTC day. So a
Preview polls only while production does not, and production is switched on only
after the Preview is switched off or deleted.

**What it does not cover.** The history log (§14: no logger without the home
server; an R2 writer is not built) and National Rail (§7, Phase 3: long-lived
feed connections). Both still need an always-on computer or another design.

## 5. Position engine (TfL modes)

TfL arrivals are predictions (next stop + seconds away), not coordinates. The
engine turns them into `(segment, fraction, eta)` per train. All functions are
pure; time is always passed in as `now` (epoch ms).

### 5.1 Static network (from packages/geo)

```ts
interface Network {
  hash: string;
  lines: Line[]; // idx → { id: 'northern', mode: 'tube', name, colour }
  stations: Station[]; // idx → { id: NaPTAN, name, lon, lat, lines: lineIdx[] }
  segments: Segment[]; // directed: { line, from, to, geom, rev, m, runS }
  geoms: Float32Array[]; // shared polylines [lon,lat,…] + cumulative metres
  patterns: RoutePattern[]; // { line, dir, stations: number[], segs: number[], night }
}
```

Field names as in `network.v1.json` (`packages/geo/src/network.ts`). Segments are
**directed** (`from → to`, fraction 0 at `from`, 1 at `to`), sharing geometry with
their reverse (`rev`: walk the geometry backwards). ✅ Every geometry starts and
ends exactly on its stations' points (as stored, after rounding), so a train at
fraction 0 or 1 sits on the station dot, and `m` is the stored polyline's length. ≈ 1,400 TfL segments; `segIdx` fits in uint16.
`runS` = scheduled run time including dwell at `to` (§6.4).

### 5.2 Per poll: normalise → group → resolve → track

**1. Normalise** each prediction:
`etaAbs = Date.parse(expectedArrival) + offset`, where `offset` converts TfL's
clock to ours: `offset = receivedAt − Date`, clamped to ±120 s and taken as the
median over the tick's responses (normally within ±1 s, the resolution of
`Date`). ✅ 2026-12-19 07:02 UTC: on a CDN hit, `Date` is the CDN's serve time,
not the origin's (`receivedAt − Date` ≈ 0.1 s on all five feeds while `Age` was
0–42 s), so the earlier `Date + Age` formula would have shifted every ETA by the
median `Age` (≈ 22 s on that tick). `Age` is logged per response as data
freshness (§14.1), never used for the offset. Do **not** derive skew from `timestamp`: it measures prediction age (✅ 38–58
s at fetch), not clock error. Drop predictions whose `timestamp` is > 120 s old,
with `etaAbs − now > 30 min` or `< −120 s` (✅ the Overground and Elizabeth line keep
listing stations a train has left, down to −8 min), an unknown `lineId`, or a
`naptanId` not on that line.

✅ ETAs are noisy: between two consecutive refreshes of the same (train, stop),
`expectedArrival` moved by p10 −25 s, median 0 s, p90 +37 s (2,447 pairs,
2026-12-19). Step 4 smooths it; the Kalman filter (§14.4) is the upgrade.

**2. Group, then split into trips.** Group by `lineId + ':' + vehicleId` (missing or
`000` vehicle ids: §5.5). ✅ A group can hold more than one physical train: 167
duplicate `(lineId, vehicleId, naptanId)` groups in one tube response (shared set
numbers, or one train listed on two platforms). ✅ On the Overground and Elizabeth
line the "vehicle id" names a **journey**, not a train (`journeyIds()`). So, within a
group:

1. **Stop slots.** Listings of the same or a sibling station (same parent hub: ✅ the
   Elizabeth line lists one train at Liverpool Street as both 910GLIVST and
   910GLIVSTLL) with the same destination are one stop when their ETAs are within
   20 s, or within 5 min when either is a _loose_ listing (no direction, at the
   destination or at a line end: ✅ termini listed a second time minutes off, e.g.
   Hammersmith on the H&C, Clapham Junction on the Mildmay). Keep the directional
   ETA, else the later one.
2. **Chain slots into trips** as a minimum-cost path cover. Slot a → b may link when
   a pattern runs from a's station to b's within 4 hops (towards the destination,
   when known); cost = `misfit(gap, t) + 1.01 · (hops − 1)`, where t is the
   scheduled time (Σ `runS`) and `misfit` is asymmetric: ≤ 1 inside
   `0.2·t − 60 ≤ gap ≤ 2·t + 120` (✅ gap − t on one-train groups: p5 −73 s, median
   +18 s, p95 +103 s; far-ahead predictions are coarse, a flat 60 s per stop).
   Extra slack: 30 min out of a pattern's first station (layover), 5 min into the
   destination. Links are taken cheapest first without cycles; an isolated slot is
   then inserted between two linked ones where it fits, and the pieces of one
   vehicle are joined tail → head with unlimited slack (the same train, later). A
   repeated station starts a new trip unless a pattern revisits it (loops). ✅ A
   stop may be listed up to 30 s earlier than the stop before it (TfL's ETAs are
   sometimes out of order: Northern 030, East Finchley +165 s, Highgate +154 s).
   ✅ A destination that no pattern reaches from a station is ignored there
   (Northern line trains reversing at Battersea Power Station already show Mill
   Hill East).
3. A trip without a vehicle id whose next stop is a stop of a trip with one (same
   station, within 20 s) is the same train listed twice and is dropped (✅
   Piccadilly 167 at Rayners Lane).
4. Each trip is keyed `lineId:vehicleId:destination` (`#2`, `#3` for repeats) within
   the poll; the tracker matches trips across polls by that key first, then by
   nearest forward position on the same line (destinations can change mid-trip).

In each trip, the soonest stop is the **next station N** and the ordered rest are
the trip's **future stops**.

**3. Resolve the segment** (previous station P, so `seg = P → N`):

1. Candidate patterns on the line whose station list contains N followed, in order,
   by as many of the future stops as possible, preferring patterns that end at
   `destinationNaptanId`. Score = matched future stops; ties → more frequent pattern.
2. If all top candidates agree on the station before N → P found.
3. If they disagree (N is just after a junction, e.g. Camden Town southbound, Earl's
   Court, Turnham Green, Leytonstone, Harrow-on-the-Hill), disambiguate in order:
   a) **tracker memory**: last poll's N was one of the candidate P's;
   b) **timing**: drop the branches where a train running P → N contradicts the
   ETAs (`fits`). Before N is due, N may be at most `2·runS + 120 s` off. Once N is
   due, a tube or DLR train is at N's platform; a journey (Overground, Elizabeth
   line) is at N or has left it, so its next stop must be at most `2·t + 120 s`
   off unless N is its destination. If no through branch fits and a pattern
   starts at N, the train starts at N (✅ Elizabeth line journeys from Paddington
   and Overground ones from Stratford, listed at their origin ≈ 50 s in the past
   with the next stop 20 min off);
   c) **`currentLocation`** parsed by `parseLocation()` (§5.9) and matched against
   candidate station names;
   d) **`platformName`** / `direction`;
   e) otherwise choose the most frequent pattern and set flag `uncertain` (the
   client draws it slightly dimmer). Memory fixes it on the next poll.
4. Loops and repeated stations (Circle via Edgware Road twice, Heathrow T4 loop,
   Kennington loop, Hainault loop): match on the **occurrence** of N consistent with
   the future stops and memory, never the first occurrence by default.

**4. Position** (`locate`, `place`). With `remaining = arrive − now` (s), where
`arrive` is when the train reaches the segment's end (N's ETA when approaching N,
smoothed across polls in step 5), and `runS` of the segment:

```
fraction = clamp(1 − remaining / runS, 0, 1)
eta      = remaining > runS ? -1 : max(remaining, 0)   // -1 = holding at P
```

`remaining > runS` → fraction 0 and `eta = -1`: the train is still at P (dwelling or
held), so the client must not start moving it. `remaining ≤ 0` ("due") → fraction
1 and `eta = 0`: at the platform of N; the client treats `eta ≤ 0` as a hold.
If `parseLocation()` says "At X" / "At Platform" for N, hold at fraction 1 (§5.9).

That formula is for a train **approaching N** on P → N. The other cases (`locate`):

- **At N or leaving it** (N due, or N starts the pattern): the train is placed on
  N → next, timed by its departure `dep = eta(second stop) − t(N → second stop)`,
  i.e. the formula above with `remaining = dep + runS(N → next) − now`: held at N
  until `dep`, then moving. N's own ETA can't time it: ✅ journeys list their origin
  at a placeholder ≈ −50 s however far off they leave, and keep listing stations
  they have left.
- **Only N listed and due**: a through train has arrived (fraction 1 of P → N); at a
  pattern's first station a tube or DLR train waits at the platform (fraction 0 of
  N → next, `eta = -1`) and a journey is pending.
- **Pending** (listed, not drawn this poll): a departure from a first station more
  than 90 s off, unless a tube or DLR train is already at the platform; and a trip
  that fails the timing in step 3b. ✅ On the 15:42 whole-London tick that is 1 tube
  trip in 10: a vehicle's later trips, trains waiting at an origin the tube feed
  doesn't list (Aldgate, Upminster) and copies of Metropolitan trains listed under
  the H&C. Placed: 400 tube, 35 DLR, 63 Overground, 44 Elizabeth line; 6 %
  uncertain, none unresolved.

**5. Track** (`Tracker`, state across polls):

- **Matching.** Each placement continues at most one train of the last poll,
  cheapest first. Candidates share the line and vehicle id; a placement without
  one may continue any id-less train of the line (+1.5 if its destination
  changed: ✅ DLR destinations change on the Woolwich and Beckton branches). Cost
  by where the new segment lies from the train's: same 0, another branch into the
  same station 0.5 (a corrected guess), k segments ahead k (k ≤ 3), behind 5,
  reversed 10, else no match. Id-less trains are followed forward only (behind
  one is the next train), except one segment back from where one was held at P:
  a train held at P may really have been short of P. Ties go to the same trip
  key. Resolve memory (step 3a) is passed by trip key, for trains with a vehicle
  id only (`#n` keys of id-less trips shift as trains come and go), and gives the
  last segment only when it was not a guess.
- **Smoothing** on the same segment: `arrive`, when the train reaches the
  segment's end (from `locate`), moves halfway to the new value
  (`arrive += 0.5 · (new − arrive)`); the position is recomputed from it.
- **Never backwards.** On the same segment the fraction never decreases; a
  placement behind the train's segment keeps the old position with `eta = -1`
  (the train waits instead of reversing).
- **Same trip, new pattern.** A destination update, a re-resolved `uncertain`
  branch or a short-turn keeps the id. A **reversal** (the same vehicle on the
  reverse segment, e.g. at a terminus) starts a new id and ends the old one in the
  same poll, so the client cross-fades.
- **Skipped stations.** Every station passed between polls gets an arrival: the
  first at the time it was due, the last when the train left it for the new
  segment, the ones between by `runS` share. Gap heat (§5.8) and the history log
  use them.
- **Vanishing.** Not placed this poll → kept, advanced towards N by its last
  `arrive` (never back), flag `stale`; gone on the 3rd poll in a row. A train
  whose vehicle is still listed, on a trip `locate` left pending, waits instead
  (`eta = -1`, not stale).
- **Scoped update** (§4.4). `update(trips, now, lines)` updates only the trains of
  `lines` (matching, vanishing and dwell above), from trips of those lines only;
  other lines' trains are left as they were. Every line keeps its own last poll
  time, the `since` of skipped-station arrivals. Updating lines in disjoint
  groups at one `now` gives the same trains as one full update, apart from their
  ids. Without `lines`, every line is updated (§4.2).
- **Terminus dwell.** A train whose listings stop at a terminus (a pattern's end
  or its destination) when it is there or due within 90 s is held **at the
  platform** (fraction 1, `eta = -1`, flag `dwell`) for up to 20 min, and its
  arrival is recorded. Release, in order: (a) its vehicle id reappears, matched
  like any placement (normally reversed: new id, old one gone); (b) otherwise a
  new trip that **starts** at that station (`atStart`) ends the train held there
  longest (FIFO), through trains never. Covers multi-platform termini and the
  Overground and Elizabeth line, whose journey ids change at every terminus.
- **Re-keying** _(planned, not built: no case in the fixtures yet)_. If a vehicle
  id changes but a new key appears within 1 station of a vanished one on the same
  pattern, treat it as the same train (no fade).

✅ On the 8 recorded polls (tube + DLR, 15:43–15:47, ≈ 240 trains): no train moves
backwards, at most 2.5 % of trains per poll get a new id and 2.1 % end (trains
entering service, terminus turns), and ≈ 300 arrivals are recorded.

### 5.3 Bearing

Not computed by the engine. The client derives it from the polyline tangent at the
fraction; it is exact and costs no bytes _(proposed: dropped from the wire, §8)_.

### 5.4 Clock skew

Absolute ETAs (`expectedArrival`) make the engine independent of response age, and
`offset` (5.2.1) of TfL's clock. Ingest's clock (NTP-synced) is the reference. The client
corrects its own clock from each message's `sent` (server send time, ms) vs its
receive time (median of the last 5 messages), never from `ts`, and animates in
server time.

### 5.5 Missing vehicle ids

✅ Needed: **every DLR prediction has a blank `vehicleId`** (275/275), and 22 of
2,785 tube predictions do (2026-12-19 probe). Fallback: group predictions by
`(lineId, destinationNaptanId)` and chain them into trips by ETA consistency, as for
a vehicle (5.2 step 2, without the tail → head join), keyed `lineId::dest` with
`#2`, `#3`… in ETA order. Tracker memory then matches trips across polls by nearest
predicted position on the same pattern. ✅ The DLR also lists future departures from
its origin termini (Tower Gateway, Stratford, Woolwich Arsenal).

### 5.6 Trams (Q6: timetable dots)

✅ On 2026-12-19 at 06:15 (Saturday) the API returned **zero** tram predictions from
`/Mode/tram/Arrivals`, `/Line/tram/Arrivals` and `/StopPoint/{tram stop}/Arrivals`,
while trams are in service. Recheck during the day before concluding. **Decision
(Q6): if it holds, draw trams from the timetable** as "scheduled" dots (flag 16,
dimmer, labelled "scheduled" in the station sheet). Timetable source:
`/Line/tram/Timetable/{stop}` ❓ (§6.4), probed in Phase 2; its version goes in the
log header (`tfl-timetable`, §14.2). If daytime predictions turn up, trams are
live like the other modes.

✅ Rechecked Sunday 2026-12-20 09:32: still zero predictions, so trams come from
the timetable (Phase 2, 2026-12-20):

- **Source** ✅: `/Line/tram/Timetable/{stop}?direction=inbound|outbound` from each
  stop where a tram pattern starts (Beckenham Junction, Church Street, Elmers
  End, New Addington, Wimbledon). Each answer has, per interval set, the
  cumulative minutes from the stop to each later stop, and per day type
  (`Monday to Friday`, `Saturday`, `Sunday`) the departures as local hour and
  minute (hour 24 and over: after midnight) with their interval set. A stop's
  timetable also lists trams that only pass it (Church Street: trams from
  Wimbledon to Elmers End), so a journey whose stops and times lie within
  another journey's (±1 min) is dropped. Every consecutive stop pair is a
  network segment (checked at build).
- **Build**: `pnpm --filter @hum/geo fetch:tram` (raw answers, gitignored), then
  `build:tram` → `apps/web/public/geo/trams.v1.json`: routes (station indexes
  and cumulative minutes), departures per day type, the network hash and the
  fetch date. Refetched with the network.
- **Where**: in the client, not the DO: no CPU, no requests, and trams show
  whatever the live feed does. `scheduledTrams(timetable, net, now)` (engine,
  pure) gives `TrainTuple`s with flag 16: London local time from `now`
  (`Europe/London`); a departure counts on its own service day (after midnight,
  the day before's); between two stops linearly by the timetable's minutes, `eta`
  to the segment's end; a tram holds at its last stop for 1 minute, then goes.
  None on 25 December (no service). The client recomputes them every 10 s into
  a store of their own (the live snapshot never removes them) and draws them
  dimmer (alpha 0.55).
- **Limits**: a timetable, not live: holiday timetables and disruption are not
  reflected; the station sheet (Phase 4) labels them "scheduled".

### 5.7 Required tests (recorded fixtures; see the record-fixture skill)

| Case                                                                | Expectation                                                                                        |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Plain segment                                                       | fraction = 1 − remaining/runS; clamped 0..1                                                        |
| Branch junction (Northern at Camden Town, District at Earl's Court) | correct P via future stops / memory / currentLocation; `uncertain` only when nothing disambiguates |
| Loop (Circle, Heathrow T4)                                          | correct occurrence of a repeated station                                                           |
| Terminus dwell                                                      | held at platform with `dwell`, cross-fade to the new trip                                          |
| Terminus release                                                    | same vehicle id first, else FIFO among trips starting there; through trains never release          |
| Duplicate vehicle (✅ 167 groups in one response)                   | split into trips; two physical trains stay two; one train on two platforms stays one               |
| Train vanishing                                                     | stale for ≤ 2 polls, then gone                                                                     |
| Never backwards                                                     | a later poll with an earlier position does not move the train back                                 |
| Same trip, new pattern                                              | destination change / branch re-resolve keeps the id; only a reversal starts a new trip             |
| Skipped stations                                                    | a 2-segment jump records an interpolated arrival at the skipped station                            |
| Network rebuild                                                     | stored tracker/snapshot with another `net` hash is discarded, not misapplied                       |
| `currentLocation` patterns (§5.9)                                   | one fixture per class; unknown strings → `null`, never a throw                                     |
| Clock skew (±90 s)                                                  | shift `expectedArrival`, `timestamp` and `Date` together: same positions as with zero skew         |
| Empty feed at night                                                 | zero trains, no errors, `quiet` snapshot, baselines untouched                                      |
| Upstream partial failure                                            | other modes unaffected; failed mode stale then dropped                                             |
| Size budget                                                         | whole-London frame encodes to < 40 KB gzipped                                                      |
| Garbage input                                                       | NaN / null / unknown ids are dropped, never thrown                                                 |

Coverage target for `packages/engine`: ≥ 90 % lines.

### 5.8 Heat (gap and delay)

Per directed segment, a heat level 0–3, broadcast only when non-zero.

**TfL gap.** An arrival event at station N is recorded when a train's next station
changes from N to the one after (time = its last `etaAbs` for N). For each segment
ending at N keep the last arrival time. `gap = now − lastArrival`.
`expected` = headway for the current band: prior from the TfL timetable
(`frequency` per period, §6.4) blended with a learned EWMA of observed gaps
(`headway` table; α = 0.1, prior weight fades after 50 observations).
`ratio = gap / expected` → level 1 at ≥ 1.5, 2 at ≥ 2, 3 at ≥ 3. Suppressed when the
line has no service in that band (night) or < 3 trains are on the line.

**As built in the Durable Object (2026-12-20, Cloudflare-only, §4.4).** First cut,
the timetable prior alone; the learned EWMA waits for Phase 2b (it needs the
`headway` table, and the free plan's 100k row writes a day mean batching it):

- Each `Arrival` carries `seg`, the segment the train just completed (the
  segment ending at the station). The DO keeps `last[seg]` in memory. A segment
  with no arrival since the object started counts from the first window its line
  answered in, so a restart never shows a fake gap.
- **Expected headway**: `headways.v1.json` (built like the trams, §5.6): from
  `/Line/{id}/Timetable/{start}` for every pattern start and its direction, each
  known journey is run along its `stationIntervals`; trains passing each directed
  segment are counted per day type (Mon–Thu, Fri, Sat, Sun) and London hour
  (04:00–03:59). Journeys another start's timetable already lists (through
  trains, ±1 min at the shared stop) are dropped, as for trams. `expected =
3600 / trains per hour`; no trains that hour (or a segment the timetables
  never pass) means no heat. Bundled with the Worker (≈ 1,200 segments × 4 day
  types × 24 hours, one byte each).
- **Level** needs both the ratio and an absolute excess, so a 3-minute gap on a
  2-minute line stays calm: level 1 at ratio ≥ 1.5 and `gap − expected` ≥ 2 min,
  2 at ≥ 2 and ≥ 4 min, 3 at ≥ 3 and ≥ 8 min.
- **Line calibration** (2026-12-20): the timetable knows nothing of engineering
  work, and the tracker can miss arrivals (a train that leaves the feed). On the
  Preview one Sunday, most lines' recorded arrivals were 80–113 % of the
  timetable's, the Circle line's 53 %: it glowed end to end. So each line's
  **coverage** `c` = arrivals recorded / arrivals planned (Σ segments in their span
  of trains per hour, while the line is fresh), over the last 60 min in 5-min
  buckets, counted from its first answer. With ≥ 10 planned arrivals, `expected`
  is divided by `min(1, c)`: a line running (or seen) at half strength glows only
  where a gap is long by its own present standard; never stricter than the
  timetable. Below `c` = 0.4 the line shows no heat: too little is seen to tell a
  gap in the service from a gap in the data. `/health` `poll.arrivals.cover`
  gives `c` per line. The cost: a disruption across a whole line lowers `c` and
  with it the glow; heat shows local gaps, the line's dots (and Phase 4 line
  status) the rest.
- **Segment guard** (2026-12-20): the feed has blind spots. ✅ TfL lists a train
  leaving a terminus only once it is a station or two out (Piccadilly at
  Cockfosters: no westbound prediction at Oakwood at all), so the tracker never
  sees a train complete the first segments out, and they glowed all day. Each
  segment counts its own arrivals seen and planned (planned only while its line
  is fresh), both decaying with a 3-hour time constant; it glows only once it
  has ≥ 4 planned and has seen ≥ 40 % of them. A blind spot sits near 0 %. A
  real stop on a well-seen segment drops it below 40 % only after about 2¾ hours
  on a line watched all day (e^(−t/3 h) < 0.4; about 1¾ hours when only two
  hours were watched), by when the line status says more. The cost: after a
  restart, no heat on a segment until 4 of its trains were planned and seen (8
  min at 30 an hour, 40 min at 6), and none on segments under 1⅓ an hour.
  `/health poll.blind` lists the segments held back.
- **Suppressed** for a line with < 3 trains on it, and for a line whose data is
  not fresh this window (TfL failed or it coasted): no new arrivals would read as
  a gap. Trams (timetable only, §5.6) never get gap heat.
- Computed at each window's merge. The snapshot and every delta carry the whole
  current list `[[seg, level], …]` (a few hundred pairs at most); a client
  replaces its list with each message's.
- **Client**: a warm glow under the line core on heated segments (amber, orange,
  red by level), following the line filter; a "Long gaps glow warm" checkbox in
  the Lines panel, on by default. About explains it: "the gap since the last
  train is well above what the timetable plans".
  - As built: one feature per line and track geometry at the higher level of its
    two directions (one glow drawn twice would look hotter); pairs that name no
    segment or a level outside 1–3 are dropped. A paused or mismatched feed shows
    no heat: an old gap is not news. The checkbox is a preference kept on the
    device (`localStorage`), not part of a shared link.

**NR delay.** Segment heat from the max `delaySec` of trains on or recently past the
segment (10 min decay): level 1 at ≥ 3 min, 2 at ≥ 8 min, 3 at ≥ 15 min.

### 5.9 `currentLocation` parser (Phase 2, scope addition A2)

✅ Only Tube predictions carry text; Overground, Elizabeth line and DLR send `""`
on every record (2026-12-19). Tube: 2,785 strings, every one in one of these
classes (X, Y = station names, N = platform):

| Class                                                                | Count | Parsed as                                  |
| -------------------------------------------------------------------- | ----- | ------------------------------------------ |
| `Between X and Y`                                                    | 963   | on segment X → Y                           |
| `Reversing Between X and Y`                                          | 10    | on X → Y, flag reversing (no fwd progress) |
| `At X Platform N` / `At X`                                           | 1,101 | at X (hold)                                |
| `At Platform`                                                        | 121   | at the predicted N (hold)                  |
| `Approaching X [Platform N]`                                         | 244   | on segment → X, fraction ≥ 0.8             |
| `Left X` / `Leaving X` / `Departing X` / `Departed X [Platform N]`   | 275   | on segment X →, fraction ≤ 0.2             |
| `Near X`                                                             | 1     | near X (weak hint)                         |
| bare place (`Barking Sidings`, `Woodford Junction`, `Uxbridge Area`) | 35    | off-route: no override                     |
| `""`                                                                 | 35    | `null`                                     |

`parseLocation(text, lineIdx, network) → Location | null` lives in `packages/engine`,
pure, total (never throws). Names are normalised before matching: collapse
whitespace (✅ `"Northwick Park and  Preston Road"`), `&` ≡ `and`, drop `St.`
dots and apostrophes (✅ `King's Cross` / `Kings Cross St. Pancras`), strip
parenthetical suffixes (✅ `Hammersmith (Dist&Picc Line)`), and accept a unique
prefix for truncated strings (✅ `"…and Kings Cross St. P"`). Match per line
against station names and a small alias table in `packages/geo`.

✅ Checked live with `pnpm --filter @hum/geo check:locations` (2026-12-19, 3,654
named tube locations): 96 % match a station on the train's own line, with one
alias (Piccadilly "Heathrow Terminal 2,3"). The rest are stations a line runs
through without stopping (Piccadilly past Ravenscourt Park, Stamford Brook and
Chiswick Park; Metropolitan past Neasden), junctions ("North Acton Junction",
"Woodford Junction"), an ambiguous "Dagenham", a typo ("Plaform 1"), and a few
names off the train's line. For those the parser tries station names on any line
and uses the place only if it lies on one of the train's own segments; otherwise
it gives no override. Accept `Pla?t?f?orm` when stripping platforms.

Use in the engine: **branch choice only** (§5.2 step 3c), never an override of the
ETA-based position. ✅ The text is as old as the prediction (`timestamp` 30–60 s),
while positions are projected to `now` from absolute ETAs. On the 15:42 whole-London
tick the parsed place agreed with the placed tube train for 180 trains and
disagreed for 34, mostly one segment behind (the train has moved on since). "At
Platform" was on 166 trains: 67 held at that station, while for 99 the next stop's
ETA already had the train under way. Overriding would make trains lag. The raw string
is kept for the tooltip (wire: §8 `loc`). Debug metric on `/health` _(proposed)_:
share of trains whose parsed segment disagrees with the placed one, per line, over
the last hour.

✅ Classes beyond the table above, in the same capture: `In between X and Y`
(between), `Around X` and `North of X` (near), and a bare `X Platform N` (at X).

✅ Names that normalise alike on one line (reported by `build:tfl`): Circle
"Paddington" and "Paddington (H&C Line)" (two stations), and Mildmay's two
"Clapham Junction" stop points. The parser treats such a name as ambiguous and
keeps the train on its own segments. Readers import `normaliseName` from
`@hum/geo`, so alias keys always match.

## 6. packages/geo (build time)

Scripts run manually (`pnpm --filter @hum/geo build:<step>`), never at runtime.
Output is committed under `apps/web/public/geo/` and imported by the Worker at
bundle time. Network calls use `api-scout`-verified endpoints.

### 6.1 TfL lines (Phase 1)

For each line id: `GET /Line/{id}/Route/Sequence/all?serviceTypes=Regular,Night`.
`stopPointSequences` give stations with lat/lon and the branch graph;
`orderedLineRoutes` give the patterns. ✅ `lineStrings` turned out to hold only the
station points, so they draw every line as straight station-to-station chords
(checked 2026-12-19); they are the fallback, not the geometry.

Geometry follows OpenStreetMap track (`fetch:osm`, the one Overpass query of §6.2,
which also takes the tube, DLR and tram track and the route relations, plus any
way a route relation uses whatever its `service` tag). For each station pair
(`src/osm/track.ts`):

- The ways form an undirected graph joined at shared node ids.
- Each station snaps to the nearest edge of every way within 250 m (one per way;
  every snap on the line's own ways is kept, the others are capped at the 32
  nearest, so a big station's platform and main-line tracks can't crowd the line's
  own out). With none of the line's own track that close, it may reach 600 m for
  its own (Heathrow Terminal 5's point is 230 m from any track).
- A multi-source Dijkstra runs between the two stations' snap points. Ways in
  the line's own route relations (matched on `ref` or "<name> line", `DLR:` and
  `London Trams:` names) cost their length; other ways of a kind the mode runs on
  (tube: subway, rail; DLR: light_rail; Overground and Elizabeth: rail; tram:
  tram, light_rail) cost 2×; the snap distance costs 3×.
- A path longer than 2 × the straight distance + 500 m is refused.
- Without a path, the pair is cut from the TfL lineStrings between the projected
  station points (within 150 m); without that, it is a straight segment. The
  build lists every fallback.

A path that ends more than 20 m from its station's point runs on to the point, so
a train's path ends at the station dot. Simplify (Douglas-Peucker, 3 m), round to
5 dp (≈ 1 m). ✅ First build (2026-12-19): 620 of 621 station pairs on OSM
track; only the Piccadilly line's Heathrow Terminal 4 loop fell back (its loop ways are
probably tagged `service=spur`, which the relation-member part of the query fixes on
the next fetch). The build fails if a line matches no route relation, if a geometry
has no length, or if a segment doesn't end on its stations' points. Network file:
280 KB, 65 KB gzipped.

### 6.2 National Rail track (Phase 3)

The Overpass query of §6.1 (`fetch:osm`), run once per build: `railway=rail|subway|
light_rail|tram` ways in the Greater London bbox `[-0.51, 51.28, 0.34, 51.70]` +
2 km buffer, plus boxes along the Elizabeth line to Reading and the Metropolitan
line to Chesham, excluding `service=yard|siding|spur` and `usage=industrial`
unless a route relation uses the way. The raw file stays in `fixtures/raw/osm/`
(gitignored); the network file records its date and hash under `sources`. Phase 3
routes between NR timing points (6.3) on the same graph (`TrackGraph`), without
the line preference. Output is ODbL (§9).

### 6.3 Stations and timing points

- TfL stations: from Route/Sequence (already NaPTAN ids + coordinates).
- NR stations: NaPTAN `RailReferences` (TIPLOC, CRS, lat/lon).
- Non-station timing points (junctions): BPLAN `LOC` easting/northing (OSGB36 →
  WGS84).
- CORPUS: STANOX ↔ TIPLOC. Result: `stanox-london.json` for ingest's NR filter
  (Greater London polygon + 2 km buffer).

### 6.4 Segment run times and headways

- TfL: `GET /Line/{id}/Timetable/{fromStopPointId}` ❓ `stationIntervals` give
  cumulative minutes along each route → per-segment `runS`; `periods[].frequency`
  gives headway priors per time band.
- NR: `next_report_run_time` arrives live (§7), so no table is needed.
- Fallback: distance ÷ typical speed including dwell (tube 33 km/h, DLR 30,
  Overground 40, Elizabeth 50, tram 20, NR 60). Logged.

### 6.5 Outputs

`apps/web/public/geo/network.v1.json`: lines, stations, segments, patterns and
geometry (polylines as flat `[lon,lat,…]` arrays). Budget: ≤ 300 KB gzipped for
TfL + NR together. If exceeded, switch geometry to an encoded-polyline string.
The client builds MapLibre GeoJSON from it at runtime (no second copy).

### 6.6 The diagram

`build:diagram` → `diagram.v1.json`: a schematic computed from `network.v1.json`
only (`src/schematic.ts`, `src/diagram.ts`; seeded, so repeatable; about a minute).
Stops of one complex are one point. Junctions (where tracks meet, end or change lines)
sit on a grid, starting from their real places with distances from the centre squeezed
logarithmically; the stations between two junctions are spaced evenly along one line with at most one
45° bend. Simulated annealing over junction moves, bend choices and row/column slides
minimises bends, lines turning at junctions, crossings and overlaps, uneven spacing,
and drift from the real compass direction. Lines on the same track are drawn side by
side, keeping sides from one chain to the next. The file has the network's indexes: a
`[lon, lat]` per station, and a geometry per line and station pair. Rebuild it after `build:tfl`; a test
fails when its network hash is old.

## 7. National Rail (Phase 3)

### 7.1 The NR side of services/ingest

- Node 22, Docker Compose, `restart: unless-stopped`, on Daniel's OptiPlex: the
  same container as the TfL loop (§4.2).
- **NROD** (Q4: both sources): STOMP durable subscription to `TRAIN_MVT_ALL_TOC`
  (TD in Phase 5), heart-beats 15 s, reconnect with backoff 1 s → 60 s + jitter;
  60 s silence = reconnect. Daily SCHEDULE extract for the schedule join.
- **Rail Data Marketplace** (Q4): Darwin Push Port consumer (Kafka), the same
  reconnect rules; Darwin reference data daily.
- Filter: keep a train while its `loc_stanox` or `next_report_stanox` is in
  `stanox-london.json`, or while Darwin has it calling at a London TIPLOC. Drop the
  operators the TfL feed already covers (London Overground, Elizabeth line) so no
  train is drawn twice (§15 C6).
- Each 30 s tick the combined NR engine (§7.5) advances its trains to `now`; they
  join the TfL trains in the same snapshot and push (§4.2).
- Health: `/healthz` on localhost for Docker's healthcheck; logs to stdout.

### 7.2 Positions from TRUST

A 0003 movement gives `loc_stanox`, `event_type`, `actual_timestamp`,
`next_report_stanox` and `next_report_run_time` (minutes). Between reports:

```
segment  = nrSegment(loc_stanox → next_report_stanox)
fraction = clamp((now − departedAt) / (next_report_run_time · 60 s), 0, 0.97)
```

held at 0.97 until the next report (never overshoot). `ARRIVAL` at a station →
fraction 0 on the outgoing segment with flag `dwell` until `DEPARTURE`.
`delaySec = timetable_variation · 60` (negative when `EARLY`). `train_terminated`
→ gone after 2 min. Cancellations (0002) → gone. Change of identity (0007) → re-key.

### 7.3 NR segments

TRUST reports only at some timing points, so segments are pairs of _reporting_
points. Plan: Daniel records 2–3 weekdays of London TRUST on the home server
before Phase 3 (`ingest record`); `packages/geo` routes every observed
`(loc_stanox, next_report_stanox)` pair over the OSM graph and appends those
segments to the network. Pairs not in the table at runtime: the train is shown at
its last reported point (no interpolation) and the pair is logged for the next
geo build.

### 7.5 Combining TRUST and Darwin (Q4)

Daniel's decision: use both NROD and the Rail Data Marketplace and fuse them in one
NR engine (`@hum/engine/nr`, pure and test-first like §5). This is the design
outline; the detail is written here at the start of Phase 3, before code.

- **Join**: a TRUST activation (0001) carries `train_uid` + schedule start date; a
  Darwin schedule carries `uid` + `ssd` (and its own `rid`). The same pair is the
  same train. A train seen in only one feed is still drawn from that feed.
- **What each feed is best at**:
  - TRUST: actual times at timing points including junctions, and
    `next_report_run_time` for interpolation (§7.2). Fast but sparse between
    reporting points.
  - Darwin: forecasts for every calling point ahead, actual times at stations,
    platforms, cancellations with reasons, and `formationLoading` (§13.4).
- **Evidence order** for a train's position: TD berth step (Phase 5) > TRUST actual
  > Darwin actual > Darwin forecast > schedule. The newest evidence wins; when two
  > events are within 30 s, the higher class wins.
- **Between reports**: move towards the next point at Darwin's forecast time there
  when that forecast is newer than the last TRUST report, otherwise use TRUST's
  `next_report_run_time` (§7.2). The 0.97 cap and the never-backwards rule still
  hold.
- **Delay**: the newest actual's variation. When no actual is newer than 5 min,
  use Darwin's forecast delay at the next station.
- **Cancellations**: either feed cancelling the train, or its remaining calls,
  removes it. Darwin's partial cancellations cut the pattern short.
- **Logs**: `nr` rows record which feed each event came from (§14.1), so replay can
  score each feed alone and fused.
- **Tests** use recorded fixtures of both streams for the same trains:
  - join rate;
  - evidence order;
  - conflicts (the feeds disagree by > 2 min);
  - one feed silent (the other carries on).

### 7.4 TD (Phase 5)

Berth steps (`CA`) via SMART for berth-level precision in busy London areas,
overriding TRUST interpolation where a berth maps to a known segment fraction.

## 8. Wire format

All positions are projected to the snapshot time `ts`, so time is not repeated
per train _(proposed; the brief had per-train `modeIdx`, `bearing` and `ts`)_.

```ts
type TrainTuple = [
  id: number, // compact id assigned by ingest, stable for the train's life
  lineIdx: number, // network.lines index (mode derives from the line)
  segIdx: number, // network.segments index (directed)
  f: number, // fraction × 1000, integer 0..1000
  eta: number, // seconds until f reaches 1000; -1 = holding (dwell, held at P, NR at cap)
  delay: number, // seconds, signed; 0 for TfL modes
  flags: number, // 1 dwell · 2 uncertain · 4 stale · 8 national rail · 16 scheduled
  loc: number, // index into the message's `locs` (raw currentLocation), -1 = none
];
interface Snapshot {
  v: 1;
  seq: number;
  ts: number /* epoch ms */;
  net: string;
  t: TrainTuple[];
  locs: string[]; // distinct currentLocation strings referenced by `t`
  heat: [segIdx: number, level: 1 | 2 | 3][];
  busy?: [stationIdx: number, pctOfBaseline: number][]; // §13.2, when enabled
  quiet?: true;
}
interface Delta {
  v: 1;
  seq: number;
  ts: number /* epoch ms */;
  t: TrainTuple[];
  locs: string[];
  gone: number[];
  heat: [number, number][];
  busy?: [number, number][];
  quiet?: true;
}
```

A delta carries only trains whose trajectory changed (segment changed, flags
changed, location text changed, or the client's extrapolation would be off by more
than 2 % of the segment or more than 5 s of eta), plus `gone` ids. Heat is sent in
full (it is tiny). `locs` adds ≈ 600 short strings to a hello (≈ 4 KB gzipped,
estimate); deltas carry only the changed ones.

Budget arithmetic: 600 trains × ≈ 28 bytes of JSON ≈ 17 KB raw, ≈ 6 KB gzipped,
comfortably under 40 KB. ✅ Measured (`packages/engine/src/wire.ts`): the 15:42
whole-London snapshot, 540 trains, is 21 KB raw and 6.8 KB gzipped. Deltas on the
8-poll sequence (≈ 240 trains) carried 108–200 trains each, 1.7–3.2 KB gzipped: ETA
revisions move most trains by more than 2 % or 5 s every poll. A client extrapolates
linearly to f = 1000 over `eta` seconds and holds when `eta ≤ 0`; the encoder decides
"changed" against that same extrapolation. A binary encoding (Int32/Uint16 arrays) is a Phase 5
option if profiling shows decode cost.

## 9. Licences and attributions

| Source                                       | Licence                                     | Attribution text (About panel; map footer where noted)                                                                                                                            |
| -------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TfL Unified API                              | TfL Transport Data Service (OGL 2.0 based)  | **"Powered by TfL Open Data"** (footer). The brief's "Data provided by Transport for London" appears on some TfL pages, but the licence text asks for "Powered by TfL Open Data". |
| TfL data containing OS data                  | same                                        | "Contains OS data © Crown copyright and database rights [year]" (❓ only if line geometry includes OS data; check the licence page)                                               |
| Network Rail open data                       | Network Rail data feeds licence (OGL based) | ❓ "Contains Network Rail Infrastructure Ltd data" per the brief; verify the exact wording on the licence page before Phase 3 (unreachable from the build sandbox)                |
| NaPTAN                                       | OGL v3                                      | "Contains public sector information licensed under the Open Government Licence v3.0."                                                                                             |
| OpenStreetMap (track geometry, basemap data) | ODbL 1.0                                    | "© OpenStreetMap contributors" linked to the copyright page (footer). `network.v1.json` holds geometry derived from OSM track (§6.1, §6.2) and is published under ODbL 1.0.       |
| OpenFreeMap tiles                            | free, no limits, attribution required       | "OpenFreeMap © OpenMapTiles Data from OpenStreetMap" (footer, MapLibre attribution control)                                                                                       |

Darwin (B4) and the Network Rail station-lift API (B3) get a **text-only**
attribution on the About panel, naming the source as their licences require,
with no logo (Daniel, Q9). If a licence turns out to make a logo mandatory, that
source is dropped.

The app says plainly: "Hum is an independent project, not affiliated with or
endorsed by any transport operator."

## 10. Cost model: free tier only (Q1)

Daniel's decision: **$0**, Cloudflare's free plan plus the home server.

Why the TfL poll and the engines run on the home server: ✅ the free plan allows
10 ms CPU per invocation, Durable Objects included, and the arrivals feeds are
≈ 4.3 MB of JSON per tick off-peak, 5.3 MB at a Saturday peak (§4.2). Measured
2026-12-20, the whole network in one invocation takes ≈ 16 ms warm (not "tens of
milliseconds" as first thought: that figure came from a cold process), and one
line at a time ≤ 3.4 ms. §4.4 is the experiment that polls one slice of lines
per invocation inside the DO.

| Free-plan limit (verified 2026-12-19)              | Hum's use                                                                       | Headroom / plan if exceeded                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Worker requests: 100k/day                          | pushes 2,880/day + WS connects + `/snapshot` fallback polls + `/crowding` taps  | ≈ 30k visits/day. The web app is on Pages: its static requests are free and unlimited                                             |
| DO requests: 100k/day                              | pushes 2,880/day + WS connects + incoming WS messages (billed 20:1)             | same order as above                                                                                                               |
| DO duration: 13,000 GB-s/day                       | hibernated between pushes: ≈ 2,880 × ≤ 50 ms × 0.125 GB ≈ 18 GB-s/day           | ample                                                                                                                             |
| CPU: 10 ms per invocation                          | push handler: parse a ≈ 50 KB envelope, one SQLite write, one `send` per socket | the per-socket send is the risk; measured in Phase 2. Above ≈ 6 ms, shard sockets across `london-0…n` DOs, each fed by the Worker |
| DO SQLite storage: 5 GB                            | snapshot + crowding cache, < 10 MB                                              | ample                                                                                                                             |
| R2: 10 GB-month, 1M Class A, 10M Class B per month | history log ≈ 2.5 GB/month, ≈ 7.7 GB at 90 days (§14.3); ≈ 25k uploads/month    | inside the free allowance (Q7)                                                                                                    |

Outgoing WebSocket messages are not billed. Upstream calls are constant per
interval (§12) and come from the home server. Its electricity is the only running
cost. If the audience ever outgrows the free caps, the fallbacks above come first;
any paid plan needs Daniel's explicit OK. SignalR push (A1), if adopted, runs on
the OptiPlex, never in the DO: an outbound WebSocket cannot hibernate.

## 11. Client (apps/web)

- **Map**: MapLibre GL with a dark, label-light style derived from an OpenFreeMap
  style (self-hosted style JSON, OpenFreeMap tiles). Lines drawn from the network
  as MapLibre line layers with a soft glow (wide, blurred, low-opacity underlay).
- **Trains**: one deck.gl `ScatterplotLayer` (core) + one additive halo layer, fed
  binary `Float32Array` attributes rewritten each frame. No per-frame allocation.
- **Motion model** per train: displayed progress chases the server trajectory
  `f(t) = f0 + (1 − f0) · min(1, (t − ts) / 1000 / eta)`, frozen when `eta ≤ 0`
  (including `-1`): the same extrapolation the delta encoder checks against (§8),
  so a train is resent exactly when this would draw it wrongly. The chase is a
  first-order lag (τ = 1.2 s) in path-distance space, which never overshoots
  (the spring was dropped: an overshoot would read as moving backwards). After a
  frame gap over 2 s (a hidden tab) dots snap to their targets. NR trains also stop at the server's cap (0.97). Never decreases: if the
  target is behind the displayed point, the dot waits. Across segments it glides
  through every intermediate segment of the pattern in order; it cross-fades only
  when the new segment is not reachable going forward.
- **Lifecycle**: fade in 1 s; `stale` dims; `gone` (or unseen for 3 snapshots)
  fades out over 2 s.
- **Data**: WebSocket first; on failure poll `GET /snapshot` every 30 s with ETag.
  `requestAnimationFrame` pauses when the tab is hidden; on return, snap to the
  extrapolated target (no long catch-up animation).
- **UI (Phase 4)**: heat layer toggle, overlay layers (§13), station tap sheet (crowding + next trains),
  line filter, About with attributions, PWA manifest, share URLs
  (`#map=z/lat/lon&lines=…`: MapLibre's `hash: 'map'` keeps the view in the `map`
  parameter and leaves the others alone; the view part is live since Phase 1).
  - **Line filter** (Phase 4, first): a "Lines" button (top left, clear of the
    credits, which can span the whole bottom edge; where the screen is too
    narrow for both, the status line moves down below the buttons) opens a
    non-modal panel (`<dialog popover>`, light dismiss, a visible Close) with a
    checkbox per line: its colour and its name as plain text, in the network's
    order, a thin rule between modes and no mode names (§2), plus "Show all" and
    "Hide all". A hidden line's track fades to 12 % and its trains are not
    drawn; stations stay. The button says how many lines show ("Lines · 3 of
    20"). `lines=` in the URL hash lists the shown line ids, so a shared link
    opens on the same lines: absent means all, an empty value none; ids the
    network doesn't know are ignored, and a list with none it knows means all
    (an old link never opens on an empty map). The Popover polyfill loads only
    where the browser lacks popovers (Safari iOS before 18.3).
  - **About** (Phase 4): an "About" button next to it opens a modal `<dialog>`
    (Esc, a tap outside where `closedby` or its fallback works, and a Close
    button): what the dots are (live predictions placed by estimate; trams from
    the timetable), the independent-project notice and the §9 attributions. It
    opens with an invoker command (`command="show-modal"`); the Invoker Commands
    polyfill loads only where the browser lacks them.
  - **Install** (Phase 4): `manifest.webmanifest` (name Hum, standalone, the map's
    dark colour) and an original icon (two curving lines and a glowing dot; no
    ring, no bar), drawn once in `tools/render-icons.mjs`: `icon.svg` (favicon),
    192 and 512 PNGs, a maskable 512 and the 180 px Apple touch icon. No service
    worker: a live map has nothing useful to show offline, and the browser's
    "Add to Home Screen" works without one. The Pages bundle embeds PNGs as
    base64.
  - **Station sheet** (Phase 4, 2026-12-20): tapping or clicking a station dot
    (they show from zoom 11; the nearest within 12 px wins) opens a non-modal
    `<dialog>` (a sheet along the bottom on narrow screens, just above the
    credits, which stay in view, and the map slides the station above it; a
    panel on the right on wide ones; Esc and a Close button; the map stays
    usable): the station's
    name, its lines (colour and plain name) and **next trains** per line and
    platform, the next 3 each with destination and minutes ("due" under 1 min),
    then "as of" the data's time. Platform names are TfL's plain text
    ("Westbound - Platform 1"); a destination the network doesn't know reads
    "Check front of train". Tram stops list the next **scheduled** trams from
    `trams.v1.json`, labelled "Scheduled" (§5.6), with no request. How busy the
    station is (B2, §13.2) shows under its lines. The open station is not in the
    share link.
    - **Station complexes** (Daniel, 2026-12-20): the network lists a stop per
      mode, so Liverpool Street is three dots (the Tube, the Elizabeth line's
      platforms, the main line station). Stops that share TfL's hub id
      (`parent`, from `StopPoint`) are one complex (`complexes()` in
      `packages/engine/src/complexes.ts`, used by the web app and the DO): one
      label, on its **primary** (the stop with the most lines, then a Tube stop,
      then the first), named without what only tells the stops apart ("London
      Liverpool Street" and "Paddington (H&C Line)" read "Liverpool Street",
      "Paddington"); every dot stays on its lines, joined by a soft link (the
      shortest tree over the hub's stops, from zoom 12). Two Elizabeth line
      stations are long enough to **reach** a second one, so riders board there
      too: Farringdon's platforms run to Barbican, Liverpool Street's to
      Moorgate (`REACHES`). That stop also belongs to the station it reaches
      (Barbican's sheet lists the Elizabeth line), drawn as a dashed link. Any
      dot opens its own complex's sheet: the complex's name and every line at
      its stops; the board is asked for by the primary's id and covers all the
      stops, a line's trains grouped by platform name across them (the feed
      lists Liverpool Street's Elizabeth line platforms A and B under two of
      its stops; ✅ Moorgate's and Barbican's reached stops list both A and
      B). Busyness is the complex's own (§13.2). Destinations read by complex
      name, and a train ending at the open station reads "Terminates here"
      (`ends` from the DO; names alone would not do: two stations are called
      Bethnal Green).
    - **Data**: the DO's board for the station, asked for on the live socket
      (`{"type":"station","id"}`, §4.1), or with `GET /station/:naptan` when
      the socket is down or has not answered in 5 s. On the socket an open
      sheet costs no Worker request, and incoming messages count 1/20 of a DO
      request, so a sheet open for an hour costs ≈ 6 of the free plan's
      100 k a day instead of 120. In poll mode (§4.4) the poller
      keeps each line's latest normalised predictions (replaced at each answer,
      kept through a failure; ≈ 10 k objects in all), so the board is a filter
      over the complex's stops and lines: `{ id, now, live, trains: [{ line,
platform, dest, ends, eta, at }], busy }`, `id` the stop asked about (an older
      client asking by another of the complex's stops still knows its answer),
      `ends` true when the destination is in the complex, `eta` and
      `at` (the data's receive time) in epoch ms, sorted by `eta`, one entry
      per train (its soonest, matched by vehicle id; DLR trains carry none), at
      most 4 per line and platform, nothing
      more than 30 s past. A line whose predictions are over 3 min old (six
      failed windows) is left out. `live: false` when no line has recent
      predictions (push mode, just started, or failing). No upstream call, so
      the request count to TfL stays constant; the client asks again every
      30 s while the sheet is open and the tab visible. CORS as `/snapshot`.
      A path that is not `/station/` and 4–20 letters or digits: 404 from the
      Worker; an id not on the network: 404 from the DO.
  - **Train card** (Phase 4, Daniel, 2026-12-22): tapping or clicking a train's dot
    opens a sheet like the station's, one open at a time, with the dot ringed. The
    nearest dot within 14 px wins; against a station dot the train wins unless the
    station is more than 4 px nearer (a train standing at a station covers it).
    - It shows: "To Morden via Bank", the line, where it is, **every stop it is
      predicted at** with platform and minutes (each a button to that station's
      sheet), the gaps to the trains in front and behind, and the data's time. A
      place that is a guess says so (flags stale, uncertain), and so does a train
      that has gone. "Where" is the feed's `currentLocation` only when it is about
      the stretch the dot is on (✅ it can lag a stop behind the predictions, Northern
      2026-12-22), else worked out from the dot.
    - **Data**: `{"type":"train","id"}` on the live socket (at most one a second),
      with `GET /train/:id` as for the station sheet: `{ id, now, live, line, at,
dest, via, stops: [{ id, platform, eta }], ahead, behind }`, asked again every
      30 s. The DO chains only that train's own listings again (`buildTrips`, so the
      trip has the key the tracker kept). `via` comes from `towards` ("CX" reads
      Charing Cross). `ahead` and `behind` are seconds between trains of the same line
      at the same platform: behind at its next stop, in front at the first stop ahead
      that still lists another train sooner. Null when none is listed.
    - A tram's card comes from the timetable (`tramJourney`), with no request, and
      says so. Not shown because not published: how full a train is, and lateness.
  - **Diagram view** (Phase 4, Daniel, 2026-12-22): a "Diagram" / "Map" button
    switches between the real map and Hum's own schematic (§6.6), with the same live
    trains, gaps, filter, cards and search. It swaps the network's coordinates in
    place (`ui/view.ts`), so everything drawn from them follows; the streets are
    hidden, lines are bolder, dots paler, names start at zoom 10.2. The station nearest the
    middle stays in the middle; an overview goes to the other view's overview. It is in
    the address as `view=diagram`. The file (12 KB gzipped) loads on first use.
    The operator's own diagram is **not** used, traced or imitated station for station: it is
    copyright and needs a licence, and would suggest an official app (§9, branding).
  - **Dark lines**: the Northern line keeps its official black and gets a light edge on
    both sides (map, diagram and lists), as black alone vanished on the dark map
    (Daniel, 2026-12-22).
  - **Search** (Phase 4, Daniel, 2026-12-22): a "Search" button (or "/") opens a
    popover with a station name box (a combobox: arrows, Enter, tap). It searches
    the station complexes, so Liverpool Street is one result, ignoring case,
    punctuation and word order; if nothing fits, one mistake is forgiven from 4
    letters, two from 8. At most 8 results, each with its lines' colours. Picking one
    flies to zoom 14.5 (12.2 on the diagram) and opens its sheet. All in the browser: no request. It is also
    the keyboard's way to a station.
- **Overnight (Phase 5)**: Night Tube / Night Overground patterns only; calm
  "quiet" state when the feed is empty.

## 12. Data sources

Every source is fetched by services/ingest or a build script, never by clients.
✅ = probed by `api-scout` on 2026-12-19 (fixtures in `fixtures/raw/`, gitignored).

| Source                               | Endpoint / host                                                                       | Cadence                     | Shape (measured)                                                                                                                                                                                                                                                                                                | Phase   |
| ------------------------------------ | ------------------------------------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Arrivals ✅                          | `api.tfl.gov.uk/Mode/{mode}/Arrivals?count=-1` × 5                                    | 30 s                        | §4.2; no `timeToStation`; `currentLocation` text on Tube only (§5.9)                                                                                                                                                                                                                                            | 2       |
| Line status ✅                       | `/Line/Mode/tube,dlr,overground,elizabeth-line,tram/Status` (comma list works here)   | 2 min, logged on change     | 20 lines, 18 KB, CDN 30/60 s. `lineStatuses[0].statusSeverity` (10 Good … 4 Planned Closure), `reason`, `validityPeriods`. Elizabeth id is `elizabeth`, mode `elizabeth-line`; `lineStatuses[].lineId` often null                                                                                               | 2       |
| Live station crowding ✅             | `/crowding/{naptan}/Live`                                                             | each station every 5 min    | `{dataAvailable, percentageOfBaseline (a ratio: 0.037 = 3.7 %), timeUtc}`; `no-store`; data ≈ 9 min behind                                                                                                                                                                                                      | 4       |
| Typical station crowding ✅          | `/crowding/{naptan}/{Mon…Sun}`                                                        | on first tap, cached 7 days | 96 × 15-min `timeBands` of `percentageOfBaseLine` (capital L, unlike Live), `amPeakTimeBand`, `isAlwaysQuiet`                                                                                                                                                                                                   | 4       |
| Lift disruptions ✅                  | `/Disruptions/Lifts/v2`                                                               | 3 min                       | 20 records, 6.5 KB: `stationUniqueId` (mixed `HUB…` / `910G…`), one `disruptedLiftUniqueIds` entry, free-text `message`. No timestamps, no cache headers, no lift-route structure; `includeLifts` ignored                                                                                                       | 4       |
| Station accessibility ✅             | `/StopPoint/{id}`                                                                     | build time                  | A NaPTAN id returns the hub; `Accessibility` properties (`AccessViaLift`, `LimitedCapacityLift`, …) sit on the child stop, not the hub                                                                                                                                                                          | 4       |
| Push predictions ✅ (negotiate only) | `push-api.tfl.gov.uk/signalr/hubs/signalr/negotiate`                                  | spike (A1)                  | ASP.NET SignalR 1.5, anonymous negotiate OK, `TryWebSockets: true`, keep-alive 20 s; hub `predictionsRoomHub`, server methods `AddLineRooms` / `RemoveLineRooms`; payload shape ❓                                                                                                                              | 2 spike |
| NUMBAT typical loading ✅            | `crowding.data.tfl.gov.uk/NUMBAT/NUMBAT 2025/NBT25{MON,TWT,FRI,SAT,SUN}_Outputs.xlsx` | build time                  | 12 MB xlsx each. `Link_Loads`: 1,214 directed links × 96 quarter-hours (05:00–04:59), **modelled passengers per link**, not a 1–6 level; `Link_Frequencies`: trains per link per slot. Stations by NLC + ASC code, not NaPTAN. Lines: LU, DLR, Elizabeth, the six Overground lines, trams. "Typical autumn day" | 4       |
| Platform temperatures ✅             | `data.london.gov.uk` dataset `epr8d`, one 8.9 KB CSV                                  | build time                  | Monthly average evening-peak °C (inferred) per line group: 6 deep lines, Waterloo & City, sub-surface. 2013-01 … 2024-12. OGL v3                                                                                                                                                                                | 4       |
| Underground air quality ✅ (absent)  | London Datastore search (1,315 datasets)                                              | –                           | No Underground-specific machine-readable table; only street/borough networks. **Skipped** per the brief                                                                                                                                                                                                         | –       |
| Train movements (TRUST)              | NROD STOMP (§7)                                                                       | stream                      | –                                                                                                                                                                                                                                                                                                               | 3       |
| NR station lifts ❓                  | Rail Data Marketplace API                                                             | 2–5 min                     | Needs credentials and its display guidelines                                                                                                                                                                                                                                                                    | 4       |
| Darwin `formationLoading` ❓         | Rail Data Marketplace, Push Port over Kafka                                           | stream                      | Needs Darwin registration; coverage patchy                                                                                                                                                                                                                                                                      | 4       |

Upstream calls stay constant per interval whatever the audience: arrivals 10/min
(five modes, trams included, §5.6), status 0.5/min, lifts 0.33/min, live crowding
≈ 54/min (≈ 272 stations every 5 min, spread as ≈ 27 per tick) → ≈ 65/min, under
the keyed TfL limit (500/min ❓).
Which stations return live crowding is probed once at the start of Phase 4.

## 13. Overlay layers (Phase 4)

Rules for every layer: a toggle in the layer sheet, **off by default**, loaded
lazily on first enable, attributed on the About page, and typical or historical
data is never described as live or real time.

### 13.1 Typical train loading (B1, NUMBAT)

- `packages/geo/scripts/numbat.ts` downloads the five day-type workbooks at build
  time (the script and a checksum list are committed, the 60 MB of raw downloads
  are not). It reads `Link_Loads` and `Link_Frequencies` (header on row 3).
- Station join: NLC/ASC → NaPTAN by normalised name per line, plus a hand-written
  `numbat-overrides.json` for complexes and duplicates (Bank/Monument,
  Paddington ×2, Hammersmith ×2, Edgware Road ×2, Shepherd's Bush ×2, Canary Wharf
  LU/DLR/Elizabeth, Heathrow T2&3 …). The script fails if any link maps to no
  segment and is not explicitly listed as skipped.
- Level (ours, since ✅ NUMBAT has no 1–6 scale): passengers per train =
  load ÷ trains in that slot, ÷ a nominal capacity per line → 1–6 at
  ≤ 20/40/60/80/100/> 100 % (0 = no data). Capacity (decided, Q10): the published
  capacity of each line's trains (seated + standing at the operator's planning
  density), one cited figure per line in `packages/geo`, so "very busy" means the
  same on every line.
- Output `apps/web/public/geo/loading-{mon,twt,fri,sat,sun}.v1.bin`: `Uint8` per
  directed segment × 96 slots (the `[line, dir, seg, slot]` lookup, since a
  directed segment fixes line and direction). ≈ 1,214 × 96 = 117 KB raw per day
  type; the client loads only today's (UK bank holidays use `sun` ❓). Budget
  < 300 KB gzipped for all five, measured at build.
- Client: tint and slightly enlarge Tube / DLR / Overground / Elizabeth / tram
  dots by the level for their segment and slot. Copy: "Typically busy at this
  time" with words (quiet … very busy), never a live claim.

### 13.2 Live station busyness (B2)

Cloudflare only (§4.4), 2026-12-20. The station sheet (§11) says how busy the
station is now, next to how busy it usually is at that time.

- **Source** (✅ 2026-12-20, tfl-api skill): `/crowding/{naptan}/Live` →
  `{ dataAvailable, percentageOfBaseline, timeUtc }`. Of the 509 network
  stations, 260 have data: 252 tube, 8 Elizabeth line, none on the Overground,
  DLR or trams. ❓ The ratio is the share of the busiest the station has been
  since July 2019, over the last 5 min (TfL staff on the developer forum; usually
  0–1, can exceed 1); `timeUtc` lags ≈ 6–9 min. `/crowding/{naptan}/{Mon…Sun}`
  gives the usual day on the same scale, 96 quarter-hour bands.
- **Polling, inside the slices**: no alarm of its own. When a window is
  planned (or replanned after a failure, less what it has asked already), the
  crowding requests due by its end (at most 30) fill the room the lines' slices
  leave under the budget, as small items (0.3 ms each, an estimate until fitted
  from the step log), then at most **one** slice of their own: so they cost at
  most one alarm a window (≤ 2.9 k DO requests a day) however low the budget,
  and what does not fit waits for the next window. An item counts toward a
  slice's 12, so a slice stays ≤ 36 subrequests. At run time a slice asks for
  as many requests as it has items, after its lines' requests (an invocation
  has six connections; queued behind the lines, a crowding request's timer
  would run out unsent): live values first (longest due first), then usual
  days. One try, 4 s deadline. Only stations on a tube or Elizabeth line are
  asked. Per station: with data, every **10 min**; without, again after 24 h;
  a station that has had data and says it has none (closed for the night, a
  fault upstream) after 15 min, doubling up to 24 h; after a failure, in
  2 min, but after a refusal other than 429 (a 404) in 24 h. The usual day is
  asked once per London date for each station with data. 260 stations every
  10 min ≈ 13 requests a window (26 a minute) + ≈ 260 a day, constant whatever
  the audience; within the key's 500 a minute with the line polls. ✅ Measured
  before (Preview `cf-poll`, 2026-12-20 16:00–16:25, 284 slices): the slices'
  spare budget was ≈ 3.4 ms a window but in pieces (median 0.22 ms a slice),
  so the room alone gave 2–8 requests a window, hence the one slice of their
  own (12 at the ceiling); merges took p50 4 ms, p99 10 ms, so they carry
  none. Every 5 min with items packed freely cost ≈ 1.5 extra alarms a window
  on a Sunday (review: unbounded at the budget floor, and no weekday peak
  measured), hence the cap and the 10 min. The step log counts the requests,
  so their cost can be fitted as the lines' was.
- **Kept in memory**, in the poller: per station, whether it has data, the last
  ratio and its `timeUtc`, when it is next due, today's usual bands. The
  checkpoint row (already written each merge) carries `[NaPTAN id, has, ratio,
at, next]` per station asked, by id so a rebuilt network that orders its
  stations differently cannot give one station another's value; a restored
  poller keeps each station's turn, so it does not ask the 50 without data
  again. The usual days are asked again. No SQLite rows of their own. `/health`
  counts stations with data, without, not asked, fresh and with today's usual
  day, without a date conversion per station (every merge reports it).
- **Served** in the station board (§11; `/station/:naptan` and the socket):
  `busy: { now, at, usual } | null`, `now` the ratio, `at` its `timeUtc` (epoch
  ms), `usual` the band of the usual day at `at` (null when not known). Null when
  the station has no data or its value is over 30 min old. For a complex
  (§11), the first of its own stops with a value (the primary first), never a
  stop it reaches: Barbican's busyness is not Farringdon's.
- **Words** (TfL's suggested cut-offs ❓): quiet < 0.4, busy 0.4–0.7, very busy
  ≥ 0.7. The sheet: "Busy now; usually quiet at this time." (or "Quiet now, as
  usual at this time.", or "Busy now." without a usual value) and in its note
  "How busy: an estimate for 16:05." Never "crowded" or a number of people:
  the data is a share of the station's own busiest.
- Later: a halo on station dots scaled by the ratio (a layer, off by default),
  carried in the snapshot as `busy: [stationIdx, round(ratio × 100)]`, deltas
  carrying changes. Not built yet.
- Push mode (§4.2) would need the same in ingest; not built.

### 13.3 Step-free view (B3)

- TfL: `/Disruptions/Lifts/v2` every 3 min into its own table; station-level flags
  from StopPoint child stops at build time; ids normalised (`HUB…`, `910G…`,
  `940G…` → station index) through the StopPoint hub → children mapping.
  ✅ The feed says which lift is out but not which lifts form the step-free route.
  ❓ A lift-route source is still to find (TfL station data downloads are the
  candidate); until then the panel shows the station flags and the outage message
  verbatim, with "last checked" time.
- Network Rail live lift API: started only with credentials (asked for when B3
  starts), following its display guidelines exactly. Where a station's lifts are
  run by TfL, link to the TfL data instead of showing "no lifts".
- "Step-free view" toggle: dims stations without step-free access and marks
  stations with a lift out. Accessibility of the view itself is in the Phase 5
  audit.

### 13.4 Train loading from Darwin (B4)

1. Measure first: share of London NR services with `formationLoading` over two
   weekdays, per operator (codes verified from the data, not assumed).
2. Join spike: Darwin `rid` / `uid` + start date ↔ TRUST activation (`train_uid`,
   schedule start) ↔ snapshot train. If ≥ 95 % of loaded services join to exactly
   one train: per-coach bar in the train panel plus dot tint. Otherwise: station
   panel only. The decision and its numbers are recorded here.
3. Consumer in services/ingest (the combined NR engine, §7.5); loading rows ride
   the snapshot and the log.
4. Licence: the Darwin licence on the Rail Data Marketplace (OGL-based ❓). A
   text-only attribution naming the source is approved (Q9, §9).

### 13.5 Line facts (B5, low priority)

Platform temperatures from the CSV → `temps.v1.json` (≈ 2 KB). June–September: a
"typically warmest line this month" chip and a sparkline in the line sheet, worded
"Average evening-peak platform temperature in July, 2013–2024". ✅ The data ends in
December 2024. Lines without data show nothing. Air quality: skipped (§12).

## 14. History logging and prediction

### 14.1 What ingest logs (Phase 2, first PR of the phase)

| Stream   | Rows                                                                                                                     | When                                                                                        |
| -------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `tfl`    | `[t, veh, line, dir, nap, eta, dest, plat, loc]`                                                                         | each trip's **next 3 stops every tick**, **all** predictions on the first tick of each file |
| `tfl`    | engine rows `[t, "e", train, seg, f1000, eta, flags]`                                                                    | every tick, once the engine runs                                                            |
| `tfl`    | query rows `[t, "q", mode, offsetMs, age, n, status]`                                                                    | one per arrivals response: freshness, clock offset (§5.2), prediction count, HTTP status    |
| `tfl`    | offset rows `[t, "o", offsetMs]`                                                                                         | every tick: the clock offset applied to that tick's `eta`                                   |
| `status` | `[t, line, severity, reason]`; `severity` null = the line left the feed                                                  | on change only                                                                              |
| `crowd`  | `[t, station, ratio1000]`                                                                                                | each live poll (B2 on)                                                                      |
| `nr`     | `[t, src, train, loc, event, actual, planned, variation, toc]`, `src` T (TRUST) or D (Darwin); later Darwin loading rows | each NR engine update (Phase 3+)                                                            |

`t` = seconds since the file's `t0`; `veh`, `line`, `nap`, `dest`, `plat`, `loc`
(and `mode` in query rows) are indexes into per-file dictionaries, −1 for none;
`dir` 0 none · 1 inbound · 2 outbound; `eta` = seconds from the tick to `etaAbs`
(§5.2, the `timeToStation` the per-mode feed omits). In query rows `n` is −1 when
the response failed or was not a list, and `status` is the HTTP status (0 for a
network error or timeout).

Why not every prediction every tick: ✅ measured on the 2026-12-19 capture,
7,223 rows/tick → 531 KB gzipped per 5-min file → 4.6 GB/month, over the 3 GB
target. Absolute ETAs change on almost every refresh (§5.2), so change-only
logging saves nothing. Next 3 stops every tick (1,687 rows/tick, 36 MB/day) keeps
everything the replay metrics, run times, the Kalman filter and gap detection need;
the full frame every 5 min (≈ 15 MB/day) gives conformal ranges their long
horizons.

One process writes every stream: the TfL and NR loops both live in
services/ingest, so there is one writer, one spool and one upload path.

**Interim logger (Q8, from 21 Dec 2026).** The first piece of services/ingest:
it polls the four arrivals feeds plus trams (to settle §5.6) and line status, and
writes the same file format with `rows: "all"` (every prediction every tick) and
`tt: []`. Files stay on the OptiPlex disk until R2 is set up. ✅ Measured on the
first live ticks (Saturday morning): ≈ 8,000 predictions, 63 KB gzipped per tick,
so ≈ 180–250 MB/day of local disk (weekday peaks are busier); fine for a few
weeks. Before upload they are
downsampled to `next3` if needed (§14.3). Runbook: `services/ingest/README.md`.

### 14.2 Files

- Keys (UTC): `obs/tfl/YYYY/MM/DD/HHmm.ndjson.gz`, `obs/nr/YYYY/MM/DD/HHmm.ndjson.gz`,
  `obs/status/YYYY/MM/DD.ndjson.gz` (ingest keeps the day's status rows and
  rewrites that file on each change, ≈ 20–100 writes/day).
- Line 1 is a header, so every file decodes on its own. `rows` is `next3`
  (§14.1), `all` (every prediction every tick) or `change` (status). `engine` and
  `net` are null when there is none (the interim logger has no network build):

  ```json
  {"h":1,"schema":1,"stream":"tfl","rows":"next3","engine":"<engineVersion>","net":"<hash>",
   "tt":[{"src":"tfl-timetable","date":"2026-12-18","ver":"9f2c41d07ab3"}],
   "t0":1766131200000,"dict":{"veh":[…],"line":[…],"nap":[…],"dest":[…],"plat":[…],"loc":[…],"mode":[…]}}
  ```

- **`tt` (timetable provenance)**, so routing (docs/ROUTING.md) and replay can
  later be evaluated against the exact timetable data in use:
  - One entry per timetable or schedule source the engine used for the rows that
    follow. `src` comes from a fixed list:
    - `tfl-route-sequence`: patterns (§6.1);
    - `tfl-timetable`: run times and the tram timetable (§6.4, §5.6);
    - `nr-ref`: CORPUS, BPLAN and NaPTAN rail references (§6.3);
    - `nr-schedule`: NROD SCHEDULE;
    - `darwin-ref`: Darwin reference data;
    - `hum-tt`: the Phase 6 daily bundle.
  - `date`: the date the source states (SCHEDULE extract date, TxC creation date),
    otherwise the fetch date (`YYYY-MM-DD`).
  - `ver`: the source's own version id where it has one, otherwise the first 12
    hex digits of the raw download's sha256.
  - `key` (optional): the R2 key of an archived copy. From Phase 6a, the day's
    bundle lives at `tt/YYYY/MM/DD/<ver>.bin`.
  - `[]` means no timetable data was used (raw feed only, e.g. the interim
    logger).
  - Provenance travels with the data. `packages/geo` writes a `sources` list into
    `network.v1.json`, each later build step appends to it, and the writer copies
    it into every header. `net` stays the hash of the whole build.
- **Sections**: if `engine`, `net` or `tt` changes inside a 5-min bucket (a deploy,
  a nightly refresh), the writer starts a new section in the same file: a new
  header line with its own `dict`. Readers reset dictionaries and provenance at
  every header line, so no row is ever read against the wrong versions.
- Each tick's rows are appended to a **spool** file per stream and bucket
  (plain NDJSON on the OptiPlex volume, with a context line whenever `engine`,
  `net` or `tt` changes), so a crash or restart loses nothing. The first tick in a
  new 5-min bucket turns the previous spool into the finished file (dictionaries,
  sections, gzip), writes it durably (temp file, fsync, rename, fsync of the
  folder) under `obs/…` on local disk, then deletes the spool. At start-up and on
  every tick, leftover spools are finished the same way. Robustness rules:
  - The current rows reach the spool first; finishing the previous bucket comes
    after, and a failure there only leaves its spool for the next try. A spool
    that fails 10 times is renamed `.bad` (kept, never retried), so it can't block
    the others or start-up.
  - A finished file is never overwritten. If its key is taken (a clock step back
    across a restart) the file is written as `….1.ndjson.gz`, `….2…`; an identical
    file is skipped. A small step back (within one period) stays in the open
    bucket. A reopened daily status file is read back into its new spool first.
  - Each append starts with a newline, so a line torn by a crash is closed off and
    skipped on read.
- Upload: finished files are PUT to R2 (`hum-obs`, S3 API, a token scoped to that
  bucket, Q11) by a separate queue. Failures retry with backoff (30 s → 10 min)
  and never touch polling or serving. Local copies are deleted 14 days after a
  confirmed upload, and never before.
- Health: ingest's `/healthz` and the Worker's `/health` (via the push) show
  `obs: {lastWrite, lastUpload, pendingUploads, failures}`. No write for 15 min →
  an error log line (Daniel can alert on it). The interim logger's `/healthz` is
  503 when nothing was written or no arrivals response was usable for 3 min, and
  it logs an error every 15 min while no fetch succeeds (runbook: an external
  check on Docker's health status).
- Tests: round-trip encode/decode, dictionaries, day-boundary flush, spool
  recovery after a crash, mocked R2 failure (polling unaffected, retry, nothing
  deleted before upload), and a bucket spanning a timetable change (two sections,
  each row decoded with its own `tt`).

### 14.3 Storage (measured off-peak, × 1.3 for the daily mix)

| Stream                                    | MB/day   | GB/month  |
| ----------------------------------------- | -------- | --------- |
| `tfl` predictions (next 3 + full / 5 min) | ≈ 66     | ≈ 2.0     |
| `tfl` engine rows (estimate)              | ≈ 9      | ≈ 0.27    |
| `status`, `crowd`                         | < 1      | ≈ 0.02    |
| `nr` TRUST + Darwin (estimate ❓)         | ≈ 8      | ≈ 0.24    |
| **Total**                                 | **≈ 84** | **≈ 2.5** |

Raw retention **90 days** (Q7) → ≈ 7.5 GB + aggregates ≈ 7.7 GB, inside R2's
10 GB-month free allowance. Writes ≈ 25k Class A/month of 1M free. A nightly job
(services/analytics on the OptiPlex) rolls raw files older than 90 days into
`agg/` aggregates and deletes them; an R2 lifecycle rule on `obs/` at 100 days is
the safety net. The interim logger's `rows: "all"` files are downsampled to
`next3` before upload if they would push storage over 9 GB. The holiday period (24 Dec – 2 Jan) is excluded from baselines.

### 14.4 Prediction

Methods, papers, evaluation and status live in **docs/RESEARCH.md**. Rules: each
algorithm is pure code in `packages/engine`, ships behind a feature flag (an
ingest setting), and goes live only after beating the §5 baseline on the replay harness
(`pnpm replay --from --to --algo`, Phase 2b, offline, reading the R2 logs).

## 15. Phase 0 checkpoint: decisions (2026-12-19)

Daniel approved the plan, adding: **stick to the free tier for everything.**

| Proposed change                                         | Decision                                                                                                                                                     |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1 Workers Paid ($5/month)                              | **Rejected: the $0 design** (Q1). TfL polling, the engines and logging run in services/ingest on the OptiPlex; the DO only stores and fans out (§3, §4, §10) |
| C2 web app served by the same Worker                    | approved; **changed 2026-12-19 at Daniel's request: the web app is on Cloudflare Pages** (project `hum`), the Worker serves only the live routes (§4.1)      |
| C3, C13 wire format                                     | approved (§8)                                                                                                                                                |
| C4 attribution wording                                  | approved (§9)                                                                                                                                                |
| C5 one arrivals call per mode                           | approved                                                                                                                                                     |
| C6 Overground and Elizabeth operators not drawn from NR | approved                                                                                                                                                     |
| C7 NR segments from recorded TRUST pairs                | approved; the recorder is `ingest record`                                                                                                                    |
| C8 log next 3 stops + a full frame every 5 min          | approved                                                                                                                                                     |
| C9 no idle slow-down                                    | approved                                                                                                                                                     |
| C10 NR logs through `/ingest/nr`                        | superseded by Q1: one ingest process writes and uploads every stream (§14)                                                                                   |
| C11 SignalR never in the DO                             | approved; the spike and any relay run on the OptiPlex                                                                                                        |
| C12 NUMBAT gives counts, not levels                     | approved; capacity per Q10                                                                                                                                   |

| Question                           | Answer                                                                                                                           |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Q1 Workers Paid or $0              | **$0, always free**                                                                                                              |
| Q2 names as plain descriptive text | yes                                                                                                                              |
| Q3 own palette or official colours | **official line colours**                                                                                                        |
| Q4 NROD or Rail Data Marketplace   | **both**, fused into one NR engine (§7.5)                                                                                        |
| Q5 cloud hosts                     | noted; further hosts (`tiles.openfreemap.org`, `overpass-api.de`, the NaPTAN host) are requested when a session first needs them |
| Q6 trams                           | timetable dots (§5.6)                                                                                                            |
| Q7 R2 retention                    | **90 days**: bucket `hum-obs`, lifecycle rule on `obs/` at 100 days (§14.3)                                                      |
| Q8 interim logger                  | yes: the first piece of services/ingest, running from 21 Dec (§14.1)                                                             |
| Q9 text-only operator attribution  | yes (§9)                                                                                                                         |
| Q10 NUMBAT capacity                | Daniel asked what this meant, so the call was made and recorded: published train capacities per line (§13.1)                     |
| Q11 analytics container + R2 token | yes, provided it stays free (the OptiPlex and the R2 free tier)                                                                  |

Still open: ❓ R2 may ask for a payment method on file even within the free tier;
at this usage nothing is charged.

## 16. Phase 6: rail journey planner (after v1)

A rail-only planner (Tube, DLR, Overground, Elizabeth line, trams, National Rail
inside Greater London) whose edge is reliability per change, estimated crowding,
live step-free status, and the chosen train followed live on the map. Full design
in **docs/ROUTING.md**:

- 6a: timetable pipeline, change times, walking, daily bundle archived to R2;
- 6b: McRAPTOR in a Web Worker, live adjustments, results UI;
- 6c: Plan B, calibration, step-free routing with live lifts;
- 6d (optional): addresses, full ULTRA.

Not started until Phase 5 has shipped and Daniel says go.

The only change made now is to the log: every file header records the timetable
provenance it was produced with (`tt`, §14.2).
