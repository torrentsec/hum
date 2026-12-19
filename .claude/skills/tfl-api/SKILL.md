---
name: tfl-api
description: TfL Unified API cheat sheet for Hum (modes, line ids incl. the six Overground lines, Route/Sequence, Arrivals, Timetable, crowding, rate limits, quirks). Load only when writing or debugging code that talks to api.tfl.gov.uk.
---

# TfL Unified API cheat sheet

Base `https://api.tfl.gov.uk`. Licence: TfL Transport Data Service (OGL 2.0 based).
Attribution: **"Powered by TfL Open Data"** (see docs/SPEC.md §9).

Status legend: ✅ verified live (date) · ❓ from docs/forums, verify with `api-scout`
before relying on it. **Update this file whenever the API disagrees with it.**

## Auth and limits

- ❓ Key passed as query param `app_key=<key>`; register at api-portal.tfl.gov.uk.
  In code, read it from the Worker env (`env.TFL_APP_KEY`); never log full URLs.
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
  list (`/Mode/tube,dlr/Arrivals`) returns 404. The alarm makes 4 parallel calls
  (tube, dlr, overground, elizabeth-line). Constant per interval.
- ✅ `GET /Line/{ids}/Arrivals` with all line ids comma-separated works as a single
  call, but is 6.3 MB and took 4.7 s (vs ≤ 0.65 s per mode call). Fallback only.
- ✅ Trams: **no predictions** from `/Mode/tram/Arrivals`, `/Line/tram/Arrivals` or
  `/StopPoint/{tram stop}/Arrivals` (2026-12-19 06:15 Sat, trams in service).
  Recheck during the day; see docs/SPEC.md §5.6.
- Prediction fields the engine uses: `id`, `vehicleId`, `naptanId`, `stationName`,
  `lineId`, `platformName`, `direction` (`inbound`/`outbound`, sometimes empty),
  `destinationNaptanId`, `destinationName`, `towards`, `currentLocation`,
  `timestamp`, `timeToStation` (seconds), `expectedArrival`, `modeName`,
  `timeToLive`.
- Quirks:
  - ✅ Duplicates: 167 `(lineId, vehicleId, naptanId)` groups with more than one
    entry in one tube response. De-dup before picking the soonest stop.
  - ✅ `vehicleId` blank for **all** DLR predictions and 22/2,785 tube ones; present
    for Overground and Elizabeth line. DLR needs the trip-chaining fallback
    (docs/SPEC.md §5.5).
  - ✅ `timestamp` is prediction age, not clock skew (38–58 s old at fetch). Use
    `expectedArrival` as an absolute time and the HTTP `Date` header for skew.
  - ❓ `vehicleId` is a set or trip number: unique within a line, not across lines.
  - ❓ `currentLocation` (tube) is free text: "At X Platform 2", "Between X and Y",
    "Approaching X", "Left X". Useful to confirm the previous station.
  - ❓ Trains waiting at a terminus often have no predictions at all.

## Line geometry and stop order

- `GET /Line/{id}/Route/Sequence/{inbound|outbound|all}?serviceTypes=Regular&excludeCrowding=true`
  - `lineStrings`: array of **JSON-encoded strings**, each `[[[lon,lat],...]]`.
    `JSON.parse` each one.
  - `stopPointSequences[]`: `branchId`, `prevBranchIds`, `nextBranchIds`,
    `direction`, `stopPoint[]` (`id` NaPTAN, `name`, `lat`, `lon`,
    `topMostParentId`). Branch graph for Northern, District, Central, Met, Elizabeth.
  - `orderedLineRoutes[]`: `name`, `naptanIds[]`, `serviceType`. Each is one
    end-to-end service pattern. Use these to find the previous stop for a
    destination.
- `serviceTypes=Night` gives Night Tube patterns (Phase 5 overnight mode).

## Headways (gap heatmap prior)

- ❓ `GET /Line/{id}/Timetable/{fromStopPointId}?direction=outbound`:
  `timetable.routes[].schedules[].periods[]` with `frequency.lowestFrequency` /
  `highestFrequency` (minutes) per time band. Fetch at build time, not per poll.

## Crowding (station tap)

- ❓ `GET /crowding/{naptan}/Live` → `{ dataAvailable, percentageOfBaseline,
timeUtc, timeLocal }`. Mostly tube stations; check `dataAvailable`.
- ❓ `GET /crowding/{naptan}` → typical crowding by day and 15-min band (fallback).
- Proxied by `GET /crowding/:naptan` on workers/live with a 60 s cache.

## Stations

- `GET /Line/{id}/StopPoints` for one line; `GET /StopPoint/Mode/{modes}` is huge
  (build-time only, via `api-scout`).
- Hub ids (`HUB...`) group stations across modes; the engine works on NaPTAN ids.

## Findings log

Add dated, verified findings here (newest first). Anonymous requests were enough for
all of these probes.

- 2026-12-19 06:15 UTC (Sat, off-peak) `/Mode/{mode}/Arrivals?count=-1`:
  - tube: 1,749 KB raw / 156 KB gz, 2,785 predictions, 293 vehicles, 0.50 s
  - dlr: 149 KB / 7 KB gz, 275 predictions, all with blank `vehicleId`, 0.28 s
  - overground: 1,541 KB / 101 KB gz, 2,671 predictions, 212 vehicles, 0.65 s
  - elizabeth-line: 851 KB / 46 KB gz, 1,492 predictions, 93 vehicles, 0.30 s
  - tram: empty array (also empty from Line and StopPoint arrivals)
  - Peak-hour sizes are probably larger: re-measure on a weekday at 08:30.
- 2026-12-19 `/Line/Mode/tube,dlr,overground,elizabeth-line,tram`: 11.7 KB, 20 lines.
