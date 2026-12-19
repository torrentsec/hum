# Hum: specification

Status: **Phase 0 draft, awaiting Daniel's approval.** Items marked _(proposed)_
change the original brief and are listed in §15; nothing proposed is built until
approved. Items marked ❓ are unverified API facts to confirm with `api-scout`.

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
reported elsewhere; ≤ $5/month running cost.

## 2. Hard constraints

- **Branding.** No TfL, Underground or National Rail names, roundels or logos in UI,
  metadata or assets. Never imply the app is official. Line and station names are
  used only as plain descriptive text (see question Q2 in §15). Hum uses its own
  colour palette, not the official line colours _(proposed, Q3)_.
- **Attributions** shown in the About panel and the map footer (§9).
- **Secrets** (`TFL_APP_KEY`, NR credentials, `INGEST_TOKEN`) live only in
  `.dev.vars` (local Worker), Wrangler secrets (deployed Worker and Previews) and
  `services/nr-ingest/.env` (home server). They are gitignored, denied to Claude's
  Read/Edit tools and blocked in Bash by `.claude/hooks/guard-bash.mjs`. Daniel sets
  them; Claude asks.
- **Git.** Commits authored as torrentsec; no AI attribution anywhere; small
  conventional commits; one branch per phase; a PR at the end of each phase; Daniel
  merges.
- **Cost.** Cloudflare free or cheapest paid tier plus the home server (Dell
  OptiPlex). Upstream calls per interval are constant, independent of user count.
  Clients never call TfL or Network Rail.

## 3. Architecture

```
            TfL Unified API                         Network Rail open data
          (arrivals, crowding)                       (TRUST via STOMP)
                  ▲  5 GETs / 30 s                          │ push
                  │                                         ▼
┌─────────────────┴──────────────────┐     ┌──────────────────────────────┐
│ workers/live (Cloudflare)          │     │ services/nr-ingest (Docker)  │
│  Worker: routing, /crowding cache  │◄────┤  home server, always on      │
│  DO "london" (SQLite, hibernation) │ POST│  STOMP → London filter →     │
│   alarm 30 s → engine → snapshot   │ /ingest/nr every 15–30 s        │
│   WS fan-out of deltas             │     │  engine (NR) → compact batch │
└─────────────────┬──────────────────┘     └──────────────────────────────┘
                  │ WebSocket (deltas) / GET /snapshot (fallback)
                  ▼
        apps/web (MapLibre + deck.gl), static assets on Cloudflare
        loads /geo/network.v1.json once, dead-reckons between snapshots
```

| Package              | Runtime               | Role                                                                                 |
| -------------------- | --------------------- | ------------------------------------------------------------------------------------ |
| `packages/engine`    | pure TS, no I/O       | positions, tracking, heat, wire format. Shared by worker, ingest and client helpers. |
| `packages/geo`       | Node, build time only | produces `apps/web/public/geo/*` from TfL, NaPTAN, CORPUS, BPLAN, OSM                |
| `workers/live`       | Workers + one DO      | polling, state, fan-out, ingest endpoint, crowding proxy                             |
| `services/nr-ingest` | Node 22 in Docker     | STOMP client, NR positions, POST batches                                             |
| `apps/web`           | browser               | rendering, smoothing, UI                                                             |

Decided stack: pnpm monorepo, TypeScript strict (TS 6.0; see PROGRESS.md),
Node 22, Vite, MapLibre GL, deck.gl, Wrangler, Vitest 4, ESLint 10 + Prettier.

## 4. workers/live

### 4.1 Routes (Worker)

| Route                   | Handler | Notes                                                                                       |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------- |
| `GET /ws`               | DO      | WebSocket upgrade; hibernatable                                                             |
| `GET /snapshot`         | DO      | latest full snapshot JSON; `ETag: <seq>`; edge-cached 5 s                                   |
| `POST /ingest/nr`       | DO      | `Authorization: Bearer <INGEST_TOKEN>`; constant-time compare; ≤ 256 KB                     |
| `GET /crowding/:naptan` | DO      | live value from the DO's 5-min cache + typical day curve (§13.2); never a per-user TfL call |
| `GET /health`           | DO      | last tick, train counts per mode, sockets, upstream status, `obs` log health (§14)          |
| everything else         | assets  | the web app _(proposed: same Worker, §15 C2)_                                               |

### 4.2 The Durable Object ("london")

One instance (`getByName('london')`), SQLite-backed, WebSocket Hibernation API.

**Alarm loop (every 30 s).**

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
3. Merge the latest NR batch, advanced to `now` (§7.3).
4. Compute heat (§5.8), build the snapshot (§8), diff against the last broadcast,
   send the delta to every socket (`ctx.getWebSockets()`), store the snapshot and
   tracker state in SQLite.
5. After the broadcast, append this tick's rows to the history buffer and flush a
   finished 5-min file to R2 (§14). Its own try/catch: logging never delays or
   breaks serving.
6. Overlay polls due this tick (§12): line status every 2 min, lifts every 3 min,
   1/10 of the live-crowding stations (each station every 5 min). Each has its own
   cache table and failure counter.
7. Always reschedule in `finally`, aligned to the next :00 / :30 + 2 s.

A failed mode keeps its trains for up to 2 ticks (marked stale), then drops them.

**No idle slow-down.** The history log (§14) needs every tick, so the alarm polls
every 30 s whether or not anyone is watching. (An earlier draft slowed to 5 min
when idle; logging makes that a false saving: the cost is constant either way,
§10.) A hello after a quiet period is built from a fresh tick, never from a stored
snapshot older than 35 s.

**Storage (SQLite).**

```sql
snapshot(id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER, ts INTEGER, net TEXT, body TEXT)
tracker(key TEXT PRIMARY KEY, net TEXT, value TEXT)  -- engine state, JSON
headway(seg TEXT, band INTEGER, ewma_s REAL, n INTEGER, PRIMARY KEY (seg, band))
nr_batch(id INTEGER PRIMARY KEY CHECK (id = 1), ts INTEGER, body TEXT)
obs_buffer(stream TEXT, seq INTEGER, row TEXT, PRIMARY KEY (stream, seq))  -- §14
```

`band` = hour-of-week bucket (Europe/London), 168 values. Snapshot and tracker
rows hold array indices into one network build, so they carry its `net` hash and
are discarded on restore when the hash differs (after a geo rebuild). `headway.seg`
is the stable key `lineId:fromNaptan>toNaptan`, so learned headways survive
rebuilds.

**WebSocket protocol.** Server → client JSON text frames:

- `{"type":"hello","v":1,"sent":<ms>,"net":"<network hash>","snap":<Snapshot>}` on connect.
- `{"type":"delta","v":1,"sent":<ms>,"seq":n,"ts":…,"t":[…],"gone":[…],"heat":[…]}` per tick.
- `sent` is the server's send time (epoch ms); clients sync their clock on it, never
  on `ts` (which can be older).
- Client → server: `{"type":"resync"}` only (on a `seq` gap). Pings use
  `setWebSocketAutoResponse` so they never wake the DO.

If `net` differs from the client's cached network, the client refetches
`/geo/network.v1.json`.

### 4.3 Failure modes

| Failure                   | Behaviour                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| TfL 5xx / timeout         | keep last positions, extrapolate ≤ 2 ticks, flag stale, then drop; banner after 90 s     |
| NR batches stop (> 120 s) | NR trains fade out; About panel shows "rail feed paused"                                 |
| DO evicted / redeployed   | restore tracker + snapshot from SQLite if `net` matches; alarm restarts on first request |
| Alarm throws              | caught; logged; rescheduled (no runaway retries)                                         |
| Client WS fails           | backoff 1 s → 30 s with jitter; meanwhile poll `/snapshot` every 30 s                    |

## 5. Position engine (TfL modes)

TfL arrivals are predictions (next stop + seconds away), not coordinates. The
engine turns them into `(segment, fraction, eta)` per train. All functions are
pure; time is always passed in as `now` (epoch ms).

### 5.1 Static network (from packages/geo)

```ts
interface Network {
  hash: string;
  lines: Line[]; // idx → { id: 'northern', mode: 'tube', name, colour }
  stations: Station[]; // idx → { id: NaPTAN, name, lon, lat, lineIdxs }
  segments: Segment[]; // directed: { lineIdx, from, to, geom, reversed, lengthM, runS }
  geoms: Float32Array[]; // shared polylines [lon,lat,…] + cumulative metres
  patterns: RoutePattern[]; // { lineIdx, dir, stations: number[], segs: number[], night }
}
```

Segments are **directed** (`from → to`, fraction 0 at `from`, 1 at `to`), sharing
geometry with their reverse. ≈ 1,400 TfL segments; `segIdx` fits in uint16.
`runS` = scheduled run time including dwell at `to` (§6.4).

### 5.2 Per poll: normalise → group → resolve → track

**1. Normalise** each prediction:
`etaAbs = Date.parse(expectedArrival) + offset`, where `offset` converts TfL's
clock to ours: `offset = receivedAt − (Date + Age·1000)`, clamped to ±120 s and
taken as the median over the tick's responses (normally ≈ 0). `Age` matters: on a
CDN hit `Date` is when the origin made the response, up to 60 s earlier.
❓ Some CDNs rewrite `Date` on a hit; Phase 2 checks this on live headers (if
`Date ≈ receivedAt` on hits, drop the `Age` term) and records it in the tfl-api
skill. Do **not** derive skew from `timestamp`: it measures prediction age (✅ 38–58
s at fetch), not clock error. Drop predictions whose `timestamp` is > 120 s old,
with `etaAbs − now > 30 min`, an unknown `lineId`, or a `naptanId` not on that line.

✅ ETAs are noisy: between two consecutive refreshes of the same (train, stop),
`expectedArrival` moved by p10 −25 s, median 0 s, p90 +37 s (2,447 pairs,
2026-12-19). Step 4 smooths it; the Kalman filter (§14.4) is the upgrade.

**2. Group, then split into trips.** Group by `lineId + ':' + vehicleId` (missing or
`000` vehicle ids: §5.5). ✅ A group can hold more than one physical train: 167
duplicate `(lineId, vehicleId, naptanId)` groups in one tube response (shared set
numbers, or one train listed on two platforms). So, within a group:

1. Drop exact duplicates (`naptanId` equal, `etaAbs` within ±20 s): one train on
   two platforms.
2. Split the rest into **trips**: same `destinationNaptanId` (when present) and ETAs
   that increase along one candidate pattern consistently with `runS`
   (`eta(k+1) − eta(k) ≈ Σ runS ± max(60 s, 30 %)`). A repeated `naptanId` starts a
   new trip unless the pattern genuinely revisits it (loops, §5.2.3.4).
3. Each trip is keyed `lineId:vehicleId:destination` within the poll; the tracker
   matches trips across polls by that key first, then by nearest forward position
   on the same line (destinations can change mid-trip).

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
   b) **`currentLocation`** parsed by `parseLocation()` (§5.9) and matched against
   candidate station names;
   c) **`platformName`** / `direction`;
   d) otherwise choose the most frequent pattern and set flag `uncertain` (the
   client draws it slightly dimmer). Memory fixes it on the next poll.
4. Loops and repeated stations (Circle via Edgware Road twice, Heathrow T4 loop,
   Kennington loop, Hainault loop): match on the **occurrence** of N consistent with
   the future stops and memory, never the first occurrence by default.

**4. Position.** Smooth first: for the same (train, N) as last poll,
`etaS = etaS_prev + 0.5 · (etaAbs − etaS_prev)`; otherwise `etaS = etaAbs`. Then
`remaining = etaS − now` (s). With `runS` of the segment:

```
fraction = clamp(1 − remaining / runS, 0, 1)
eta      = remaining > runS ? -1 : max(remaining, 0)   // -1 = holding at P
```

`remaining > runS` → fraction 0 and `eta = -1`: the train is still at P (dwelling or
held), so the client must not start moving it. `remaining ≤ 0` ("due") → fraction
1 and `eta = 0`: at the platform of N; the client treats `eta ≤ 0` as a hold.
If `parseLocation()` says "At X" / "At Platform" for N, hold at fraction 1 (§5.9).

**5. Track** (state across polls, keyed by trip):

- **Forward progress on the segment graph.** Progress is compared by walking the
  directed segment graph forward from the previous segment (not by pattern
  position, which differs between patterns). A new poll may only move a train
  forward. If the new position is behind the previous one, keep the previous
  position with `eta = -1` (the train waits instead of reversing).
- **Same trip, new pattern.** A destination update, a re-resolved `uncertain`
  branch or a short-turn keeps the train id. A new trip (new id) starts only when
  the new segment is the reverse of the old one or not reachable going forward
  within 3 segments.
- **Skipped stations.** With 30 s polls a train can pass 2+ short segments between
  polls. Record interpolated arrival times (by `runS` share) for each skipped
  station, so gap heat (§5.8) and the history log see every arrival. The client
  glides through the intermediate segments in order.
- **Vanishing.** Not seen this poll → keep it, advanced by its last `eta`, flag
  `stale`. Unseen for 3 polls → `gone`. The client fades it out.
- **Terminus dwell.** A train whose last N was a terminus (or its destination) with
  `eta ≤ 90 s` and which then disappears is held **at the platform** (fraction 1,
  flag `dwell`, `eta = -1`) for up to 20 min. Release, in order: (a) the same
  `vehicleId` reappears on a trip starting there; (b) otherwise first-in-first-out
  per terminus platform among held trains, one release per departing trip whose
  pattern **starts** at that terminus (through trains never release one). On
  release the new trip gets a new id and the held one goes `gone` together, so the
  client cross-fades instead of jumping. Covers multi-platform termini and partial
  terminators (Kennington loop, short-turn stations).
- **Re-keying.** If a vehicle id changes but a new key appears within 1 station of a
  vanished one on the same pattern, treat it as the same train (no fade).

### 5.3 Bearing

Not computed by the engine. The client derives it from the polyline tangent at the
fraction; it is exact and costs no bytes _(proposed: dropped from the wire, §8)_.

### 5.4 Clock skew

Absolute ETAs (`expectedArrival`) make the engine independent of response age, and
`offset` (5.2.1) of TfL's clock. The DO's clock is the reference. The client
corrects its own clock from each message's `sent` (server send time, ms) vs its
receive time (median of the last 5 messages), never from `ts`, and animates in
server time.

### 5.5 Missing vehicle ids

✅ Needed: **every DLR prediction has a blank `vehicleId`** (275/275), and 22 of
2,785 tube predictions do (2026-12-19 probe). Fallback: chain predictions with the
same `(lineId, direction, destinationNaptanId)` into trips by ETA consistency
(`eta(k+1) ≈ eta(k) + runS(k, k+1) ± 60 s`), then key the trip by
`lineId:dest:firstEta`. Tracker memory then matches trips across polls by nearest
predicted position on the same pattern. Part of Phase 2, with a DLR fixture.

### 5.6 Trams (open, Q6)

✅ On 2026-12-19 at 06:15 (Saturday) the API returned **zero** tram predictions from
`/Mode/tram/Arrivals`, `/Line/tram/Arrivals` and `/StopPoint/{tram stop}/Arrivals`,
while trams are in service. Recheck during the day before concluding. If it holds,
there is no live source: draw trams from the timetable as "scheduled" dots (flag 16,
dimmer, labelled "scheduled" in the station sheet), or leave them out of v1.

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

Use in the engine: when the parsed segment clearly differs from the resolved one
(different segment, both ends known on this line), prefer the parsed segment; an
"At" class holds the train at that station. The raw string is kept for the tooltip
(wire: §8 `loc`). Debug metric on `/health`: share of trains whose parsed segment
disagreed with the resolved one, per line, over the last hour.

## 6. packages/geo (build time)

Scripts run manually (`pnpm --filter @hum/geo build:<step>`), never at runtime.
Output is committed under `apps/web/public/geo/` and imported by the Worker at
bundle time. Network calls use `api-scout`-verified endpoints.

### 6.1 TfL lines (Phase 1)

For each line id: `GET /Line/{id}/Route/Sequence/all?serviceTypes=Regular,Night`.
`lineStrings` (JSON-encoded) give geometry; `stopPointSequences` give stations with
lat/lon and the branch graph; `orderedLineRoutes` give the patterns.
Cut each line string at the projected station points to get per-segment
geometry; where a line string is missing or misaligned (> 150 m from a station),
fall back to a straight segment and log it. Simplify (Douglas-Peucker, 3 m),
round to 5 dp (≈ 1 m).

### 6.2 National Rail track (Phase 3)

One Overpass query, run once: `way["railway"="rail"]` in the Greater London bbox
`[-0.51, 51.28, 0.34, 51.70]` + 2 km buffer, excluding `service=yard|siding|spur`
and `usage=industrial`. Build a routable graph; route between timing points (6.3)
with Dijkstra on length. Output is ODbL (§9).

### 6.3 Stations and timing points

- TfL stations: from Route/Sequence (already NaPTAN ids + coordinates).
- NR stations: NaPTAN `RailReferences` (TIPLOC, CRS, lat/lon).
- Non-station timing points (junctions): BPLAN `LOC` easting/northing (OSGB36 →
  WGS84).
- CORPUS: STANOX ↔ TIPLOC. Result: `stanox-london.json` for nr-ingest's filter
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

## 7. National Rail (Phase 3)

### 7.1 services/nr-ingest

- Node 22, Docker Compose, `restart: unless-stopped`, on Daniel's OptiPlex.
- STOMP durable subscription to `TRAIN_MVT_ALL_TOC` (TD in Phase 5), heart-beats
  15 s, reconnect with backoff 1 s → 60 s + jitter; 60 s silence = reconnect.
- Filter: keep a train while its `loc_stanox` or `next_report_stanox` is in
  `stanox-london.json`. Drop TOCs the TfL feed already covers (London Overground,
  Elizabeth line) so no train is drawn twice _(proposed, §15 C6)_.
- Every 20 s: compute positions with `@hum/engine/nr`, POST one compact batch
  (§8) to `/ingest/nr` with the bearer token. Retry once; never queue more than the
  latest batch (state, not events).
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
before Phase 3 (`nr-ingest record`); `packages/geo` routes every observed
`(loc_stanox, next_report_stanox)` pair over the OSM graph and appends those
segments to the network. Pairs not in the table at runtime: the train is shown at
its last reported point (no interpolation) and the pair is logged for the next
geo build.

### 7.4 TD (Phase 5)

Berth steps (`CA`) via SMART for berth-level precision in busy London areas,
overriding TRUST interpolation where a berth maps to a known segment fraction.

## 8. Wire format

All positions are projected to the snapshot time `ts`, so time is not repeated
per train _(proposed; the brief had per-train `modeIdx`, `bearing` and `ts`)_.

```ts
type TrainTuple = [
  id: number, // compact id assigned by the DO, stable for the train's life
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
comfortably under 40 KB. A binary encoding (Int32/Uint16 arrays) is a Phase 5
option if profiling shows decode cost.

## 9. Licences and attributions

| Source                                 | Licence                                     | Attribution text (About panel; map footer where noted)                                                                                                                            |
| -------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TfL Unified API                        | TfL Transport Data Service (OGL 2.0 based)  | **"Powered by TfL Open Data"** (footer). The brief's "Data provided by Transport for London" appears on some TfL pages, but the licence text asks for "Powered by TfL Open Data". |
| TfL data containing OS data            | same                                        | "Contains OS data © Crown copyright and database rights [year]" (❓ only if line geometry includes OS data; check the licence page)                                               |
| Network Rail open data                 | Network Rail data feeds licence (OGL based) | ❓ "Contains Network Rail Infrastructure Ltd data" per the brief; verify the exact wording on the licence page before Phase 3 (unreachable from the build sandbox)                |
| NaPTAN                                 | OGL v3                                      | "Contains public sector information licensed under the Open Government Licence v3.0."                                                                                             |
| OpenStreetMap (NR track, basemap data) | ODbL 1.0                                    | "© OpenStreetMap contributors" linked to the copyright page (footer). The derived `network.v1.json` NR geometry is published under ODbL.                                          |
| OpenFreeMap tiles                      | free, no limits, attribution required       | "OpenFreeMap © OpenMapTiles Data from OpenStreetMap" (footer, MapLibre attribution control)                                                                                       |

The app says plainly: "Hum is an independent project, not affiliated with or
endorsed by any transport operator."

## 10. Cost model

Per-invocation CPU on the **Workers Free plan is 10 ms**, and Durable Objects have
the same per-invocation CPU limit as Workers. The arrivals feeds are ✅ ≈ 4.3 MB of
JSON per tick even off-peak (§4.2); `JSON.parse` alone takes tens of milliseconds,
before the engine runs. That cannot fit in 10 ms.

| Option              | Where TfL polling + engine run                                        | Monthly cost                                                                             | Trade-off                                                     |
| ------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| **A (recommended)** | DO on **Workers Paid**                                                | **$5 flat** (est. usage well inside the included 10M requests, 30M CPU-ms, 400k DO GB-s) | TfL trains keep working when the home server is down          |
| B                   | home server (`services/ingest` polls TfL too); Worker is a thin relay | $0                                                                                       | home server becomes a single point of failure for every train |

Estimate for A: alarm 2,880/day + NR batches 4,320/day + WS connects ≈ 0.3M DO
requests/month; CPU ≈ 50 ms × 2,880/day ≈ 4.3M CPU-ms/month; DO duration ≈ 3 s
wall × 2,880/day × 0.125 GB ≈ 32k GB-s/month. Static assets are free and unlimited.
Outgoing WebSocket messages are free. Polling runs around the clock (no idle
slow-down, §4.2), so these figures hold whatever the audience.

Scope additions: history log on **R2** ≈ 2.4 GB/month, steady state ≈ 9.8 GB at
120-day retention, right at the 10 GB-month free allowance (§14.3; overage is
cents). ≈ 25k Class A writes/month of 1M free. Overlay polling adds ≈ 60 TfL calls
per minute (§12), still constant per interval. The SignalR push option (A1) must
not run in the DO: an outbound WebSocket cannot hibernate, so it would keep the DO
resident (128 MB × 86,400 s ≈ 11,000 GB-s/day ≈ 330k GB-s/month of the 400k
included on Paid, and 85 % of the Free plan's 13,000 GB-s/day).

## 11. Client (apps/web)

- **Map**: MapLibre GL with a dark, label-light style derived from an OpenFreeMap
  style (self-hosted style JSON, OpenFreeMap tiles). Lines drawn from the network
  as MapLibre line layers with a soft glow (wide, blurred, low-opacity underlay).
- **Trains**: one deck.gl `ScatterplotLayer` (core) + one additive halo layer, fed
  binary `Float32Array` attributes rewritten each frame. No per-frame allocation.
- **Motion model** per train: displayed progress chases the server trajectory
  `f(t) = clamp(1 − (eta − (t − ts)/1000) / runS, f0, 1)` with `runS` from the
  network (no division by `eta`, so `eta = 0` is safe), frozen when `eta ≤ 0`
  (including `-1`), with a critically damped spring (τ ≈ 1.2 s) in path-distance
  space. NR trains also stop at the server's cap (0.97). Never decreases: if the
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
  (`#z/lat/lon/lines`).
- **Overnight (Phase 5)**: Night Tube / Night Overground patterns only; calm
  "quiet" state when the feed is empty.

## 12. Data sources

Every source is fetched by the DO, nr-ingest or a build script, never by clients.
✅ = probed by `api-scout` on 2026-12-19 (fixtures in `fixtures/raw/`, gitignored).

| Source                               | Endpoint / host                                                                       | Cadence                     | Shape (measured)                                                                                                                                                                                                                                                                                                | Phase   |
| ------------------------------------ | ------------------------------------------------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Arrivals ✅                          | `api.tfl.gov.uk/Mode/{mode}/Arrivals?count=-1` × 4                                    | 30 s                        | §4.2; no `timeToStation`; `currentLocation` text on Tube only (§5.9)                                                                                                                                                                                                                                            | 2       |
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

Upstream calls stay constant per interval whatever the audience: arrivals 8/min,
status 0.5/min, lifts 0.33/min, live crowding ≈ 54/min (≈ 272 stations every 5
min, spread as ≈ 27 per tick) → ≈ 63/min, under the keyed TfL limit (500/min ❓).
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
  ≤ 20/40/60/80/100/> 100 % (0 = no data). Capacity source: Q10.
- Output `apps/web/public/geo/loading-{mon,twt,fri,sat,sun}.v1.bin`: `Uint8` per
  directed segment × 96 slots (the `[line, dir, seg, slot]` lookup, since a
  directed segment fixes line and direction). ≈ 1,214 × 96 = 117 KB raw per day
  type; the client loads only today's (UK bank holidays use `sun` ❓). Budget
  < 300 KB gzipped for all five, measured at build.
- Client: tint and slightly enlarge Tube / DLR / Overground / Elizabeth / tram
  dots by the level for their segment and slot. Copy: "Typically busy at this
  time" with words (quiet … very busy), never a live claim.

### 13.2 Live station busyness (B2)

- The DO polls `/crowding/{naptan}/Live` for every station that has live data,
  1/10 of the list per tick, so each is refreshed every 5 min. The snapshot carries
  `busy: [stationIdx, round(ratio × 100)]`; deltas carry changes.
- Halo on the station dot scaled by the live ratio. The station panel shows "Now"
  (live estimate, with its `timeUtc`) against the typical curve for today (day
  endpoint, fetched on first request and cached in the DO for 7 days).
- `GET /crowding/:naptan` serves both from the DO cache: no per-user TfL call.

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
3. Consumer in nr-ingest; loading rows ride the normal batch POST and the log.
4. Licence: NRE's Darwin licence (OGL-based ❓). Its attribution may need to name
   the operator: Q9.

### 13.5 Line facts (B5, low priority)

Platform temperatures from the CSV → `temps.v1.json` (≈ 2 KB). June–September: a
"typically warmest line this month" chip and a sparkline in the line sheet, worded
"Average evening-peak platform temperature in July, 2013–2024". ✅ The data ends in
December 2024. Lines without data show nothing. Air quality: skipped (§12).

## 14. History logging and prediction

### 14.1 What the DO logs (Phase 2, first PR of the phase)

| Stream   | Rows                                                                                    | When                                                                                        |
| -------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `tfl`    | `[t, veh, line, dir, nap, eta, dest, plat, loc]`                                        | each trip's **next 3 stops every tick**, **all** predictions on the first tick of each file |
| `tfl`    | engine rows `[t, "e", train, seg, f1000, eta, flags]`                                   | every tick, once the engine runs                                                            |
| `status` | `[t, line, severity, reason]`                                                           | on change only                                                                              |
| `crowd`  | `[t, station, ratio1000]`                                                               | each live poll (B2 on)                                                                      |
| `nr`     | `[t, train, stanox, event, actual, planned, variation, toc]`; later Darwin loading rows | each nr-ingest batch (Phase 3+)                                                             |

`t` = seconds since the file's `t0`; `veh`, `line`, `nap`, `dest`, `plat`, `loc`
are indexes into per-file dictionaries; `dir` 0 none · 1 inbound · 2 outbound; `eta`
= seconds from the tick to `etaAbs` (the `timeToStation` the per-mode feed omits).

Why not every prediction every tick: ✅ measured on the 2026-12-19 capture,
7,223 rows/tick → 531 KB gzipped per 5-min file → 4.6 GB/month, over the 3 GB
target. Absolute ETAs change on almost every refresh (§5.2), so change-only
logging saves nothing. Next 3 stops every tick (1,687 rows/tick, 36 MB/day) keeps
everything the replay metrics, run times, the Kalman filter and gap detection need;
the full frame every 5 min (≈ 15 MB/day) gives conformal ranges their long
horizons.

nr-ingest sends its rows inside the existing `/ingest/nr` batch rather than
writing to R2 itself: no extra credential on the OptiPlex, one writer and one retry
path (≈ 1–3 KB more per batch).

### 14.2 Files

- Keys (UTC): `obs/tfl/YYYY/MM/DD/HHmm.ndjson.gz`, `obs/nr/YYYY/MM/DD/HHmm.ndjson.gz`,
  `obs/status/YYYY/MM/DD.ndjson.gz` (the DO keeps the day's status rows in SQLite
  and rewrites that object on each change, ≈ 20–100 writes/day).
- Line 1 is a header, so every file decodes on its own:
  `{"h":1,"schema":1,"stream":"tfl","rows":"next3","engine":"<engineVersion>",
"net":"<hash>","tt":[{"src":"tfl-timetable","date":"2026-12-18","ver":"9f2c41d07ab3"}],
"t0":<epoch ms>,"dict":{…}}`. `rows` is `next3` (§14.1) or `all` (every
  prediction every tick).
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
- Rows go to `obs_buffer` (SQLite) each tick, so eviction loses nothing. The first
  tick in a new 5-min bucket gzips (`CompressionStream`) and PUTs the finished
  file, then deletes those rows. Day boundaries flush on time.
- Failures never touch serving: the flush runs after the broadcast in its own
  try/catch; failed files stay buffered and retry with backoff (30 s → 10 min);
  beyond 30 min of buffer the oldest rows are dropped and counted. `/health` shows
  `obs: {lastWrite, pending, dropped, failures}`; no write for 15 min →
  `console.error("obs: no write for 15 min")` (Daniel can attach a Workers Logs
  alert).
- Tests: round-trip encode/decode, dictionaries, day-boundary flush, mocked R2
  failure (serving unaffected, retry, drop count), and a bucket spanning a
  timetable change (two sections, each row decoded with its own `tt`).

### 14.3 Storage (measured off-peak, × 1.3 for the daily mix)

| Stream                                    | MB/day   | GB/month  |
| ----------------------------------------- | -------- | --------- |
| `tfl` predictions (next 3 + full / 5 min) | ≈ 66     | ≈ 2.0     |
| `tfl` engine rows (estimate)              | ≈ 9      | ≈ 0.27    |
| `status`, `crowd`                         | < 1      | ≈ 0.02    |
| `nr` TRUST (estimate)                     | 2–3      | ≈ 0.08    |
| **Total**                                 | **≈ 78** | **≈ 2.4** |

Raw retention 120 days → ≈ 9.6 GB + aggregates ≈ 9.8 GB, at the edge of R2's
10 GB-month free allowance (overage $0.0185/GB-month from 2027, so cents); 90
days would hold ≈ 7.2 GB (Q7). Writes ≈ 25k Class A/month of 1M free. A nightly
job (services/analytics on the OptiPlex) rolls raw files older than 120 days into
`agg/` aggregates and deletes them; an R2 lifecycle rule on `obs/` at 130 days is
the safety net. The holiday period (24 Dec – 2 Jan) is excluded from baselines.

### 14.4 Prediction

Methods, papers, evaluation and status live in **docs/RESEARCH.md**. Rules: each
algorithm is pure code in `packages/engine`, ships behind a feature flag (Worker
var), and goes live only after beating the §5 baseline on the replay harness
(`pnpm replay --from --to --algo`, Phase 2b, offline, reading the R2 logs).

## 15. Proposed changes and open questions (Phase 0 checkpoint)

Changes, with evidence:

- **C1. Workers Paid ($5/month)** for the DO (§10). Evidence: Cloudflare limits
  docs: free plan 10 ms CPU/invocation, DOs share Workers CPU limits. Option B
  keeps $0 at the cost of resilience.
- **C2. Serve apps/web from the same Worker (static assets) instead of Pages.**
  Same origin (no CORS, WS on the same host), one deploy, static requests free and
  unlimited, and a single `wrangler preview` gives one isolated URL including its own
  DO state. Version URLs don't work for DO Workers, and a Pages preview can't pair
  automatically with a Worker Preview.
- **C3. Wire format**: per-snapshot `ts`; drop per-train `modeIdx` (derivable) and
  `bearing` (derivable exactly); add `eta` + `flags` so clients glide without waiting
  for the next snapshot (§8).
- **C4. Attribution wording**: "Powered by TfL Open Data" per the TfL licence;
  add OSM/ODbL, OpenFreeMap and NaPTAN attributions (§9).
- **C5. Arrivals cadence**: ✅ one call per mode, 4 per 30 s in parallel (still
  constant per interval). `/Line/{all ids}/Arrivals` is a working single-call
  fallback but is slower (4.7 s vs ≤ 0.65 s) and larger.
- **C6. Exclude Overground and Elizabeth line TOCs from TRUST** to avoid drawing a
  train twice.
- **C7. NR segments from recorded TRUST pairs** (§7.3): needs Daniel to run the
  recorder for 2–3 weekdays before the Phase 3 geo build.

From the scope additions (2026-12-19):

- **C8. Log each trip's next 3 stops every tick plus a full frame every 5 min**,
  not every prediction every tick (§14.1). Evidence: full logging measured at
  4.6 GB/month, over the 3 GB target; this layout ≈ 2.4 GB/month total.
- **C9. No idle slow-down of polling** (§4.2): the log needs every tick.
- **C10. nr-ingest logs through `/ingest/nr`**, not its own R2 token (§14.1).
- **C11. SignalR push (A1) never runs in the DO.** An outbound WebSocket cannot
  hibernate (Cloudflare DO docs) and would keep the DO resident (§10). The 1 h
  spike runs as a local Node client measuring message rate, payload and lead time
  over polling. If push wins, the client runs on the OptiPlex beside nr-ingest and
  POSTs to the worker, with 30 s polling kept as the fallback. Otherwise it is
  rejected and the reason recorded here.
- **C12. NUMBAT gives passenger counts, not a 1–6 scale** (§12): the level is
  derived from load per train ÷ capacity (§13.1).
- **C13. Wire additions**: `loc` per train + `locs` strings (raw `currentLocation`
  for the tooltip), `busy` for B2, `sent` (ms) on every message, `ts` in ms, `eta =
-1` for every hold (§8). The Kalman filter (§14.4) keeps the same wire: it feeds
  `eta` from its position and speed.

Questions for Daniel:

- **Q1.** Approve C1 (Workers Paid) or prefer option B ($0)?
- **Q2.** Is plain descriptive use of line and station names ("Northern", "Elizabeth
  line", "Overground", "Tube") in the filter and station sheet acceptable, given no
  logos, roundels or brand marks? Without it the line filter is unusable.
- **Q3.** Own muted palette rather than the official line colours (safer for "never
  imply official"), with lines still distinguishable?
- **Q4.** Network Rail access: NROD or Rail Data Marketplace? Registering takes
  days, so starting now avoids blocking Phase 3.
- **Q5.** Cloud sessions need these hosts allowed: `api.tfl.gov.uk`,
  `push-api.tfl.gov.uk`, `crowding.data.tfl.gov.uk` and `data.london.gov.uk` (now
  allowed in the `hum` environment), later `tiles.openfreemap.org` (map
  screenshots), `overpass-api.de` and the NaPTAN host (Phase 3).
- **Q6.** Trams: the API returned no tram predictions at all (§5.6). If that holds
  during the day, show trams as timetable-driven "scheduled" dots (dimmer, labelled
  as scheduled), or leave trams out of v1?
- **Q7.** R2 for the history log: create bucket `hum-obs`, bind it to the Worker
  and add a lifecycle rule on `obs/` at 130 days? Cloudflare may ask for a payment
  method to enable R2 even within the free tier ❓. Keep raw data 120 days
  (≈ 9.8 GB, at the free-tier edge) or 90 days (≈ 7.2 GB)?
- **Q8.** Start an interim logger on the OptiPlex now (a small Node script, same
  file format, local disk, later uploaded) to capture the normal weekdays
  21–23 Dec before the holiday period? Otherwise the first usable baseline days are
  from Monday 4 January.
- **Q9.** Darwin (B4) and the NR lift API (B3) may require naming the operator
  in an attribution, or showing a logo. Allow a text-only attribution on the About
  page as an exception? If a logo is mandatory, drop that source?
- **Q10.** NUMBAT levels need a nominal capacity per train: use published
  rolling-stock capacities (cited in `packages/geo`), or a scale relative to each
  line's own busiest slot?
- **Q11.** Phase 2b: a `services/analytics` container on the OptiPlex (nightly
  learned run times, roll-ups, deletions) with an R2 API token scoped to `hum-obs`
  (object read and write)?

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
