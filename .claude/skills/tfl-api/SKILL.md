---
name: tfl-api
description: TfL Unified API and TfL open-data cheat sheet for Hum (modes, line ids incl. the six Overground lines, Route/Sequence, Arrivals, line status, crowding, lifts, SignalR push, NUMBAT, platform temperatures, quirks). Load only when writing or debugging code that talks to TfL data.
---

# TfL Unified API cheat sheet

Base `https://api.tfl.gov.uk`. Licence: TfL Transport Data Service (OGL 2.0 based).
Attribution: **"Powered by TfL Open Data"** (see docs/SPEC.md §9).

Status legend: ✅ verified live (date) · ❓ from docs/forums, verify with `api-scout`
before relying on it. **Update this file whenever the API disagrees with it.**

## Auth and limits

- ❓ Key passed as query param `app_key=<key>`; register at api-portal.tfl.gov.uk.
  In code, read it from services/ingest's environment (`TFL_APP_KEY`, from its env
  file on the home server); never log full URLs. The Worker never calls TfL.
- ❓ Registered key: 500 requests/min. Anonymous: much lower; fine for probes only.
- ✅ 2026-12-19 Arrivals carry `cache-control: public, must-revalidate, max-age=30,
s-maxage=60` and `age`/`x-cache: HIT` from a CDN. Prediction `timestamp`s were
  38–58 s old at fetch. Polling faster than 30 s only returns the same data.

## Modes and line ids

| Mode id (API)    | Line ids                                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `tube`           | `bakerloo` `central` `circle` `district` `hammersmith-city` `jubilee` `metropolitan` `northern` `piccadilly` `victoria` `waterloo-city` |
| `dlr`            | `dlr`                                                                                                                                   |
| `overground`     | ✅ `liberty` `lioness` `mildmay` `suffragette` `weaver` `windrush` (2026-12-19; no `london-overground` id any more)                     |
| `elizabeth-line` | `elizabeth`                                                                                                                             |
| `tram`           | `tram`                                                                                                                                  |
| `national-rail`  | per operator; not used (NR comes from Network Rail feeds)                                                                               |

Check with `GET /Line/Mode/tube,dlr,overground,elizabeth-line,tram` (comma lists
work on `/Line/Mode/...`).

## Arrivals (the 30 s poll)

- ✅ `GET /Mode/{mode}/Arrivals?count=-1`: every prediction for every stop of one
  mode. `count` = predictions per stop, `-1` = all. **One mode per call**: a comma
  list (`/Mode/tube,dlr/Arrivals`) returns 404. Ingest makes 5 parallel calls per
  tick (tube, dlr, overground, elizabeth-line, tram; SPEC §5.6). Constant per interval.
- ✅ `GET /Line/{ids}/Arrivals` with all line ids comma-separated works as a single
  call, but is 6.3 MB and took 4.7 s (vs ≤ 0.65 s per mode call). Fallback only.
- ✅ Trams: **no predictions** from `/Mode/tram/Arrivals`, `/Line/tram/Arrivals` or
  `/StopPoint/{tram stop}/Arrivals` (2026-12-19 06:15 Sat, trams in service).
  Recheck during the day; see docs/SPEC.md §5.6.
- Prediction fields the engine uses: `id`, `vehicleId`, `naptanId`, `stationName`,
  `lineId`, `platformName`, `direction` (`inbound`/`outbound`, sometimes empty),
  `destinationNaptanId`, `destinationName`, `towards`, `currentLocation`,
  `timestamp`, `expectedArrival`, `modeName`, `timeToLive`.
- ✅ `/Mode/{mode}/Arrivals` records have **no `timeToStation`** (0 of 7,223) and a
  blank or missing `direction` on 6–23 % (tube 457/2,785). `/Line/{ids}/Arrivals`
  has `timeToStation` on every record. Compute seconds-to-go from
  `expectedArrival`; take direction from the resolved pattern.
- Quirks:
  - ✅ Duplicates: 167 `(lineId, vehicleId, naptanId)` groups with more than one
    entry in one tube response. De-dup before picking the soonest stop.
  - ✅ `vehicleId` blank for **all** DLR predictions and 22/2,785 tube ones; present
    for Overground and Elizabeth line. DLR needs the trip-chaining fallback
    (docs/SPEC.md §5.5).
  - ✅ Overground and Elizabeth line `vehicleId`s are **journey** ids
    (`202612198737786`), one per journey, not per train. A journey that hasn't
    started lists its origin at a placeholder ETA ≈ 50 s in the past however far
    off it leaves; time it by the second stop. They also keep listing stations
    the train has left (ETAs down to −8 min). SPEC §5.2 steps 3b and 4.
  - ✅ One train under sibling ids on the Elizabeth line: 910GLIVST + 910GLIVSTLL,
    910GPADTON + 910GPADTLL (same parent hub). Termini are sometimes listed a
    second time with no direction, minutes off (Hammersmith H&C, Clapham Junction
    Mildmay).
  - ✅ The tube lists **arrivals only**: no departure from an origin terminus
    (Aldgate, Upminster); a train there shows as due (≈ −10 to −35 s) at the
    terminus, often with the next trip's destination already set.
  - ✅ The same Metropolitan train can be listed under `hammersmith-city` too
    (vehicle ids 401, 413, 435-437 at Liverpool Street, 15:42).
  - ✅ ETA gaps between a train's consecutive stops vs distance-based `runS`:
    gap − t p5 −73 s, median +18 s, p95 +103 s; far-ahead stops are a flat 60 s
    apart.
  - ✅ `timestamp` is prediction age, not clock skew (38–58 s old at fetch). Use
    `expectedArrival` as an absolute time and the HTTP `Date` header for skew:
    offset = receive time − `Date`. ✅ The CDN sets `Date` to the serve time on a hit,
    so `Age` is not part of it (2026-12-19, SPEC §5.2).
  - ✅ ETAs jitter: for the same (vehicle, stop) one refresh apart, `expectedArrival`
    moved p10 −25 s / median 0 / p90 +37 s (2,447 pairs). Smooth before use.
  - ❓ `vehicleId` is a set or trip number: unique within a line, not across lines.
  - ✅ `currentLocation` is text on **Tube only**; Overground, Elizabeth and DLR send
    `""`. Tube classes (2,785 strings, all classified): Between X and Y (963), At X
    [Platform N] (1,101), At Platform (121), Approaching X [Platform N] (244),
    Left/Leaving/Departing/Departed X (275), Reversing Between X and Y (10), Near X
    (1), bare places like "Barking Sidings" / "Woodford Junction" (35), "" (35).
    Quirks: truncation ("…Kings Cross St. P"), double spaces, "King's Cross" vs
    "Kings Cross St. Pancras", "&" vs "and", stationName suffixes
    ("Hammersmith (Dist&Picc Line)") missing from the text. Parser: SPEC §5.9.
  - ❓ Trains waiting at a terminus often have no predictions at all.
  - ❓ Windrush: several journeys share one placeholder listing at Dalston
    Junction (≈ −56 s, no direction, no destination). Treated as pending.

## Line geometry and stop order

- ✅ `GET /Line/{id}/Route/Sequence/all?serviceTypes=Regular,Night&excludeCrowding=true`
  (comma list = union of both; the Regular part equals a Regular-only call).
  Cached `max-age=43200, s-maxage=86400`. 11–255 KB per line, 0.4–10 s.
  Fetched by `pnpm --filter @hum/geo fetch:tfl` into `fixtures/raw/route-sequence/`.
  - `lineStrings`: array of **JSON-encoded strings**, each `[[[lon,lat],...]]`.
    `JSON.parse` each one. ✅ **They join station points only**: every vertex is a
    stop's coordinates (Northern: 0 m from the nearest vertex for all 52 stops),
    so every segment drawn from them is a straight line between two stations, on
    every line and mode. Not 1:1 with `stopPointSequences` and they don't chain.
    Real track shapes need another source (SPEC §6.1).
  - `stopPointSequences[]`: `branchId`, `prevBranchIds`, `nextBranchIds`,
    `direction`, `serviceType`, `stopPoint[]` (`id` NaPTAN, `name`, `lat`, `lon`,
    `topMostParentId`, also `stationId`, `icsId`, `zone`, `modes`, `stopType`,
    `lines`, `status`). Branch graph for Northern, District, Central, Met, Elizabeth.
    ✅ Ids: tube `940GZZLU…`, DLR `940GZZDL…`, tram `940GZZCR…`, Overground and
    Elizabeth `910G…` (one `9100…`); 146 stops have a `HUB…` `topMostParentId`.
  - ✅ Names carry mode suffixes: "… Underground Station", "…-Underground",
    "… DLR Station", "… Rail Station", "… Tram Stop", "(London)"; the geo build
    strips them (`cleanName`, keeps "Battersea Power Station").
  - `orderedLineRoutes[]`: `name` (✅ HTML entities like `&harr;`, double and
    trailing spaces), `naptanIds[]`, `serviceType`. Each is one end-to-end service
    pattern. ✅ Circle's two routes run Edgware Road → Hammersmith via the loop, so
    Edgware Road appears twice. Use these to find the previous stop for a
    destination.
  - ✅ 2026-12-19 build: 20 lines → 509 stops, 1,224 directed segments, 140
    patterns (15 Night: Central, Jubilee, Northern, Piccadilly, Victoria, Windrush);
    every stop within 133 m of its lineString (p95 ≤ 1 m).
- `serviceTypes=Night` gives Night Tube patterns (Phase 5 overnight mode).

## Headways (gap heatmap prior)

- ✅ `GET /Line/{id}/Timetable/{fromStopPointId}` (2026-12-20, used by
  `packages/geo` `fetch:headways`): `timetable.routes[]`, each with its own
  `stationIntervals[]` (`id`, `intervals[]` of `stopId`, `timeToArrival` minutes) and
  `schedules[]` (`name` such as "Monday - Friday", "Sunday", "Saturdays and Public
  Holidays"; `knownJourneys[]` of `hour`, `minute`, `intervalId`; hours past 23 for
  after midnight). Interval ids are per route. Fetch at build time, not per poll.
  - 404 for `elizabeth` and all six Overground lines: no timetable there.
  - The pattern's start without a direction (`dir` empty) answers 400: skip it.
  - A through train is listed again from each start it passes (drop by time at the
    start and at the last stop).
  - Circle line from Edgware Road: a train runs round the loop and comes back to
    Edgware Road, then goes on to Hammersmith. The round-the-loop journey lists the
    whole run, and the going-on is listed again as its own departure from Edgware
    Road, 0–7 min after the loop's time back there on weekdays (the loop's later
    times leave that wait out). Counted twice, the Hammersmith branch shows 12 trains
    an hour instead of 6.

## Line status

- ✅ `GET /Line/Mode/tube,dlr,overground,elizabeth-line,tram/Status`: 20 lines,
  18 KB, CDN `max-age=30, s-maxage=60`. Use `lineStatuses[0].statusSeverity`
  (10 Good Service, 9 Minor Delays, 6 Severe Delays, 4 Planned Closure, …),
  `statusSeverityDescription`, `reason` (null when good), `validityPeriods`
  (`isNow`). `lineStatuses[].lineId` is often null: key by the parent `id`. Reason
  text can say "GOOD SERVICE on the rest of the line" while severity < 10.

## Crowding (station tap, overlays)

- ✅ `GET /crowding/{naptan}/Live` (NaPTAN `940GZZLU…` form works) →
  `{ dataAvailable, percentageOfBaseline, timeUtc, timeLocal }`. 128 B,
  `cache-control: no-store`. `percentageOfBaseline` is a **ratio** (0.037 = 3.7 %).
  Data lagged the request by ≈ 9 min. ✅ `timeUtc` is ISO with `Z`, on the minute
  ("2026-12-20T16:01:00.000Z", asked 6–9 min later).
  ✅ Which stations have data (2026-12-20 16:07 UTC, all 509 network stations asked,
  anonymous, 1 per 1.3 s, no 429): **tube 252 of 272, Elizabeth line 8 of 40, Overground
  0 of 113, DLR 0 of 45, tram 0 of 39** (grouped by each station's first line). A
  station without data answers 200 `{"dataAvailable": false}`.
  ❓ Meaning, from TfL staff on the developer forum (not in the API docs): the share of
  the busiest the station has been since data began (July 2019), measured over the last
  5 min; usually 0–1, can exceed 1. Suggested words: quiet < 0.4, busy 0.4–0.7, very
  busy > 0.7.
- ✅ `GET /crowding/{naptan}/{Mon|Tue|…|Sun}` → `{ naptan, dayOfWeek, amPeakTimeBand,
pmPeakTimeBand, isFound, isAlwaysQuiet, timeBands[96] }`, each band
  `{ timeBand: "HH:MM-HH:MM", percentageOfBaseLine }`: note the **capital L**,
  unlike Live. 15-min bands from 00:00. 5.4 KB, `no-store`: cache it ourselves.
- Served in the station board (`/station/:naptan` and the socket, SPEC §13.2) from the
  DO's own memory; the DO polls Live inside its slices.

## Lifts and accessibility

- ✅ `GET /Disruptions/Lifts/v2`: array of `{ stationUniqueId, disruptedLiftUniqueIds:
[one id "<station>-Lift-<n>"], message }`. 20 records, 6.5 KB. Mixed id formats
  (`HUB…` and `910G…`), one duplicated lift id, no timestamps, no cache headers,
  no route structure. `?includeLifts=true` is ignored (identical body).
- ✅ `GET /StopPoint/{naptan}` returns the **hub** (`HUBKGX`) with the stop as a
  child; `additionalProperties` with category `Accessibility` (`AccessViaLift`,
  `LimitedCapacityLift`, `SpecificEntranceRequired`, …, string values) are on the
  child, not the hub. Cacheable 12 h / 24 h at the CDN.
- ❓ Lift-route data (which lifts form the step-free route) not found yet.

## Push (SignalR, spike A1)

- ✅ `GET https://push-api.tfl.gov.uk/signalr/hubs/signalr/negotiate?clientProtocol=1.5&connectionData=[{"name":"predictionsroomhub"}]`
  works anonymously: ASP.NET SignalR 1.5, `TryWebSockets: true`, keep-alive 20 s,
  disconnect 30 s. The connection token is a credential-like value: never log it.
- ✅ `GET https://push-api.tfl.gov.uk/signalr/hubs` (CDN-cached 7 days): one hub
  `predictionsRoomHub`, server methods `AddLineRooms` / `RemoveLineRooms`.
  ❓ Payload shape (e.g. `[{"LineId":"victoria"}]`) and client event names unverified.

## Open data outside the API

- ✅ NUMBAT: `https://crowding.data.tfl.gov.uk/` is a JS bucket browser; list with
  `https://s3-eu-west-1.amazonaws.com/crowding.data.tfl.gov.uk/?list-type=2` (505
  keys, one page). `NUMBAT/NUMBAT 2025/NBT25{MON,TWT,FRI,SAT,SUN}_Outputs.xlsx`,
  12 MB each. `Link_Loads` (header on row 3): `Link` ("ELEu_BAK_NB>LAMu_BAK_NB@BAK"),
  `Line`, `Dir` (NB/SB/EB/WB/IB/OB/IR/OR), `Order`, `From NLC`, `From ASC`,
  `From Station`, `To …`, `Total`, period totals, and 96 quarter-hour columns
  `0500-0515` … `0445-0500` of **modelled passengers per link**. `Link_Frequencies`:
  trains per link per slot. 1,214 links incl. DLR, Elizabeth, the six Overground
  lines and trams. "Typical autumn day". Build time only.
- ✅ Platform temperatures: London Datastore dataset `epr8d`, CSV
  `Year,Month,Bakerloo,Central,Jubilee,Northern,Piccadilly,Victoria,Waterloo_and_City,Sub-surface_lines`
  (+3 empty columns, CRLF), 2013-01 … 2024-12, OGL v3. The Datastore search API
  ignores `q` and `rows` and returns the whole catalogue (10.5 MB).

## Stations

- `GET /Line/{id}/StopPoints` for one line; `GET /StopPoint/Mode/{modes}` is huge
  (build-time only, via `api-scout`).
- Hub ids (`HUB...`) group stations across modes; the engine works on NaPTAN ids.

## Findings log

Add dated, verified findings here (newest first). Anonymous requests were enough for
all of these probes.

- 2026-12-19 07:02 UTC (Sat), first live tick of the interim logger: on CDN hits
  the `Date` header is the **serve** time: `receivedAt − Date` ≈ 0.1 s on all five
  arrivals feeds while `Age` was 42 / 22 / 4 / 0 / 35 s (tube, dlr, overground,
  elizabeth-line, tram). So the clock offset is `receivedAt − Date`, without `Age`
  (docs/SPEC.md §5.2). 7,958 predictions, 63 KB gzipped per tick in the log format;
  tram still empty at 07:02 London time. Node's built-in fetch needs
  `NODE_USE_ENV_PROXY=1` behind the cloud sandbox's proxy (not on the OptiPlex).

- 2026-12-19 06:20 UTC: line status, crowding Live/Sat, lifts v2, StopPoint, SignalR
  negotiate, NUMBAT, platform temperatures (sections above). Two tube frames one
  refresh apart: 2,447 matched (vehicle, stop) pairs, `timestamp` advanced 27 s
  (median), `expectedArrival` moved p10 −25 / p90 +37 s.

- 2026-12-19 06:15 UTC (Sat, off-peak) `/Mode/{mode}/Arrivals?count=-1`:
  - tube: 1,749 KB raw / 156 KB gz, 2,785 predictions, 293 vehicles, 0.50 s
  - dlr: 149 KB / 7 KB gz, 275 predictions, all with blank `vehicleId`, 0.28 s
  - overground: 1,541 KB / 101 KB gz, 2,671 predictions, 212 vehicles, 0.65 s
  - elizabeth-line: 851 KB / 46 KB gz, 1,492 predictions, 93 vehicles, 0.30 s
  - tram: empty array (also empty from Line and StopPoint arrivals)
  - Peak-hour sizes are probably larger: re-measure on a weekday at 08:30.
- 2026-12-19 `/Line/Mode/tube,dlr,overground,elizabeth-line,tram`: 11.7 KB, 20 lines.
