# Hum: specification

Status: **Phase 0 draft, awaiting Daniel's approval.** Items marked _(proposed)_
change the original brief and are listed in §12; nothing proposed is built until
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

**Non-goals for v1**: journey planning, accounts, buses, push notifications.

Success criteria for v1: every running train is visible within ≈ 45 s of reality;
no visible backward moves or jumps; delay/gap heat visibly matches disruption
reported elsewhere; ≤ $5/month running cost.

## 2. Hard constraints

- **Branding.** No TfL, Underground or National Rail names, roundels or logos in UI,
  metadata or assets. Never imply the app is official. Line and station names are
  used only as plain descriptive text (see question Q2 in §12). Hum uses its own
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

| Route                   | Handler | Notes                                                                   |
| ----------------------- | ------- | ----------------------------------------------------------------------- |
| `GET /ws`               | DO      | WebSocket upgrade; hibernatable                                         |
| `GET /snapshot`         | DO      | latest full snapshot JSON; `ETag: <seq>`; edge-cached 5 s               |
| `POST /ingest/nr`       | DO      | `Authorization: Bearer <INGEST_TOKEN>`; constant-time compare; ≤ 256 KB |
| `GET /crowding/:naptan` | Worker  | validates id against the station index; TfL call; Cache API 60 s        |
| `GET /health`           | DO      | last tick, train counts per mode, sockets, upstream status              |
| everything else         | assets  | the web app _(proposed: same Worker, §12 C2)_                           |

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
   prediction as an absolute ETA. Record the HTTP `Date` header. Trams: §5.6.
2. Run the TfL engine (§5) with `now`, the previous tracker state and the network.
3. Merge the latest NR batch, advanced to `now` (§7.3).
4. Compute heat (§5.8), build the snapshot (§8), diff against the last broadcast,
   send the delta to every socket (`ctx.getWebSockets()`), store the snapshot and
   tracker state in SQLite.
5. Always reschedule in `finally`, aligned to the next :00 / :30 + 2 s.

A failed mode keeps its trains for up to 2 ticks (marked stale), then drops them.

**Idle policy.** If there are no sockets and no `/snapshot` reads for 10 min, poll
every 5 min instead (keeps headway baselines warm, cuts cost). The first `/ws` or
`/snapshot` request restores 30 s polling immediately.

**Storage (SQLite).**

```sql
snapshot(id INTEGER PRIMARY KEY CHECK (id = 1), seq INTEGER, ts INTEGER, body TEXT)
tracker(key TEXT PRIMARY KEY, value TEXT)            -- engine state, JSON
headway(seg INTEGER, band INTEGER, ewma_s REAL, n INTEGER, PRIMARY KEY (seg, band))
nr_batch(id INTEGER PRIMARY KEY CHECK (id = 1), ts INTEGER, body TEXT)
```

`band` = hour-of-week bucket (Europe/London), 168 values.

**WebSocket protocol.** Server → client JSON text frames:

- `{"type":"hello","v":1,"net":"<network hash>","snap":<Snapshot>}` on connect.
- `{"type":"delta","v":1,"seq":n,"ts":…,"t":[…],"gone":[…],"heat":[…]}` per tick.
- Client → server: `{"type":"resync"}` only (on a `seq` gap). Pings use
  `setWebSocketAutoResponse` so they never wake the DO.

If `net` differs from the client's cached network, the client refetches
`/geo/network.v1.json`.

### 4.3 Failure modes

| Failure                   | Behaviour                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------ |
| TfL 5xx / timeout         | keep last positions, extrapolate ≤ 2 ticks, flag stale, then drop; banner after 90 s |
| NR batches stop (> 120 s) | NR trains fade out; About panel shows "rail feed paused"                             |
| DO evicted / redeployed   | restore tracker + snapshot from SQLite; alarm restarts on first request              |
| Alarm throws              | caught; logged; rescheduled (no runaway retries)                                     |
| Client WS fails           | backoff 1 s → 30 s with jitter; meanwhile poll `/snapshot` every 30 s                |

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
`etaAbs = Date.parse(expectedArrival) + offset`, where `offset` = our receive time
− the response's HTTP `Date` (TfL clock skew; normally ≈ 0). Do **not** derive skew
from `timestamp`: it measures prediction age (✅ 38–58 s at fetch, from CDN
caching), not clock error, and would shift every ETA by tens of seconds. Drop
predictions whose `timestamp` is > 120 s old, with `etaAbs − now > 30 min`, an
unknown `lineId`, or a `naptanId` not on that line.

**2. Group** by `key = lineId + ':' + vehicleId`. (Missing or `000` vehicle ids:
see §5.5.) Within a group sort by `etaAbs` and de-duplicate identical
`(naptanId, etaAbs ± 20 s)` entries (the same train listed on two platforms). The
soonest is the **next station N**; the ordered rest are the train's **future stops**.

**3. Resolve the segment** (previous station P, so `seg = P → N`):

1. Candidate patterns on the line whose station list contains N followed, in order,
   by as many of the future stops as possible, preferring patterns that end at
   `destinationNaptanId`. Score = matched future stops; ties → more frequent pattern.
2. If all top candidates agree on the station before N → P found.
3. If they disagree (N is just after a junction, e.g. Camden Town southbound, Earl's
   Court, Turnham Green, Leytonstone, Harrow-on-the-Hill), disambiguate in order:
   a) **tracker memory**: last poll's N was one of the candidate P's;
   b) **`currentLocation`** text ("Between Kentish Town and Camden Town",
   "Left Chalk Farm") matched against candidate station names;
   c) **`platformName`** / `direction`;
   d) otherwise choose the most frequent pattern and set flag `uncertain` (the
   client draws it slightly dimmer). Memory fixes it on the next poll.
4. Loops and repeated stations (Circle via Edgware Road twice, Heathrow T4 loop,
   Kennington loop, Hainault loop): match on the **occurrence** of N consistent with
   the future stops and memory, never the first occurrence by default.

**4. Position.** `remaining = etaAbs − now` (s). With `runS` of the segment:

```
fraction = clamp(1 − remaining / runS, 0, 1)
eta      = max(remaining, 0)                  // seconds to reach N
```

`remaining > runS` → fraction 0: the train is still at P (dwelling or held).
`remaining ≤ 0` ("due") → fraction 1: at the platform of N.

**5. Track** (state across polls, keyed by train key):

- **Monotonic progress.** Progress = (pattern position of the segment, fraction).
  A new poll may only move a train forward along its pattern. If the new position
  is behind the previous one, keep the previous position and set `eta` from the
  new prediction (the train "waits" instead of reversing). Exception: a pattern
  change (reversal at a terminus, re-routing) starts a new trip (new train id).
- **Vanishing.** Not seen this poll → keep it, advanced by its last `eta`, flag
  `stale`. Unseen for 3 polls → `gone`. The client fades it out.
- **Terminus dwell.** A train whose last N was a terminus (or its destination) with
  `eta ≤ 90 s` and which then disappears is held **at the platform** (fraction 1,
  flag `dwell`) for up to 20 min, or until a train of that line appears departing
  that terminus. The new trip gets a new id; the held one goes `gone` at that
  moment, so the client cross-fades rather than jumps.
- **Re-keying.** If a vehicle id changes but a new key appears within 1 station of a
  vanished one on the same pattern, treat it as the same train (no fade).

### 5.3 Bearing

Not computed by the engine. The client derives it from the polyline tangent at the
fraction; it is exact and costs no bytes _(proposed: dropped from the wire, §8)_.

### 5.4 Clock skew

Absolute ETAs (`expectedArrival`) make the engine independent of response age, and
`offset` (5.2.1) of TfL's clock. The DO's clock is the reference. The client
corrects its own clock from `snap.ts` vs receive time (median of the last 5
messages) and animates in server time.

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
| Duplicate vehicle                                                   | one train, soonest prediction wins                                                                 |
| Train vanishing                                                     | stale for ≤ 2 polls, then gone                                                                     |
| Never backwards                                                     | a later poll with an earlier position does not move the train back                                 |
| Clock skew (±90 s)                                                  | same positions as with zero skew                                                                   |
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
  Elizabeth line) so no train is drawn twice _(proposed, §12 C6)_.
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
  eta: number, // seconds until f reaches 1000; -1 = holding (dwell/unknown)
  delay: number, // seconds, signed; 0 for TfL modes
  flags: number, // 1 dwell · 2 uncertain · 4 stale · 8 national rail · 16 scheduled
];
interface Snapshot {
  v: 1;
  seq: number;
  ts: number /* epoch s */;
  net: string;
  t: TrainTuple[];
  heat: [segIdx: number, level: 1 | 2 | 3][];
  quiet?: true;
}
interface Delta {
  v: 1;
  seq: number;
  ts: number;
  t: TrainTuple[];
  gone: number[];
  heat: [number, number][];
}
```

A delta carries only trains whose trajectory changed (segment changed, flags
changed, or the client's extrapolation would be off by > 2 % of the segment or

> 5 s of eta), plus `gone` ids. Heat is sent in full (it is tiny).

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
Outgoing WebSocket messages are free.

## 11. Client (apps/web)

- **Map**: MapLibre GL with a dark, label-light style derived from an OpenFreeMap
  style (self-hosted style JSON, OpenFreeMap tiles). Lines drawn from the network
  as MapLibre line layers with a soft glow (wide, blurred, low-opacity underlay).
- **Trains**: one deck.gl `ScatterplotLayer` (core) + one additive halo layer, fed
  binary `Float32Array` attributes rewritten each frame. No per-frame allocation.
- **Motion model** per train: displayed progress chases the server trajectory
  `f(t) = f0 + (1 − f0) · (t − ts) / eta` (frozen when `eta = -1`) with a critically
  damped spring (τ ≈ 1.2 s) in path-distance space. Never decreases: if the target
  is behind the displayed point, the dot waits. Across segments it follows the
  pattern's next segment; if the new segment is not adjacent, it cross-fades.
- **Lifecycle**: fade in 1 s; `stale` dims; `gone` (or unseen for 3 snapshots)
  fades out over 2 s.
- **Data**: WebSocket first; on failure poll `GET /snapshot` every 30 s with ETag.
  `requestAnimationFrame` pauses when the tab is hidden; on return, snap to the
  extrapolated target (no long catch-up animation).
- **UI (Phase 4)**: heat layer toggle, station tap sheet (crowding + next trains),
  line filter, About with attributions, PWA manifest, share URLs
  (`#z/lat/lon/lines`).
- **Overnight (Phase 5)**: Night Tube / Night Overground patterns only; calm
  "quiet" state when the feed is empty.

## 12. Proposed changes and open questions (Phase 0 checkpoint)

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

Questions for Daniel:

- **Q1.** Approve C1 (Workers Paid) or prefer option B ($0)?
- **Q2.** Is plain descriptive use of line and station names ("Northern", "Elizabeth
  line", "Overground", "Tube") in the filter and station sheet acceptable, given no
  logos, roundels or brand marks? Without it the line filter is unusable.
- **Q3.** Own muted palette rather than the official line colours (safer for "never
  imply official"), with lines still distinguishable?
- **Q4.** Network Rail access: NROD or Rail Data Marketplace? Registering takes
  days, so starting now avoids blocking Phase 3.
- **Q5.** Cloud sessions need these hosts allowed: `api.tfl.gov.uk` (now allowed
  in the new `hum` environment), later `tiles.openfreemap.org` (map screenshots),
  `overpass-api.de` and the NaPTAN host (Phase 3).
- **Q6.** Trams: the API returned no tram predictions at all (§5.6). If that holds
  during the day, show trams as timetable-driven "scheduled" dots (dimmer, labelled
  as scheduled), or leave trams out of v1?
