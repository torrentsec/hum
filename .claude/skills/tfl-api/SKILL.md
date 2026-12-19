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
- ❓ Responses carry `cache-control` / `age`; arrivals are cached ~30 s upstream.
  Polling faster than the cache only returns the same data.

## Modes and line ids

| Mode id (API)    | Line ids                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tube`           | `bakerloo` `central` `circle` `district` `hammersmith-city` `jubilee` `metropolitan` `northern` `piccadilly` `victoria` `waterloo-city`               |
| `dlr`            | `dlr`                                                                                                                                                 |
| `overground`     | ❓ `liberty` `lioness` `mildmay` `suffragette` `weaver` `windrush` (named lines since Nov 2024; the old single `london-overground` id should be gone) |
| `elizabeth-line` | `elizabeth`                                                                                                                                           |
| `tram`           | `tram`                                                                                                                                                |
| `national-rail`  | per operator; not used (NR comes from Network Rail feeds)                                                                                             |

Check with `GET /Line/Mode/tube,dlr,overground,elizabeth-line,tram` (comma lists
work on `/Line/Mode/...`).

## Arrivals (the 30 s poll)

- ❓ `GET /Mode/{mode}/Arrivals?count=-1`: every prediction for every stop of one
  mode. `count` = predictions per stop, `-1` = all. Forum evidence says **one mode
  per call**, so the alarm makes 5 calls (tube, dlr, overground, elizabeth-line,
  tram). Still constant per interval, independent of users.
- ❓ Alternative: `GET /Line/{ids}/Arrivals` with comma-separated line ids. Compare
  size and completeness with the Mode call before choosing.
- Prediction fields the engine uses: `id`, `vehicleId`, `naptanId`, `stationName`,
  `lineId`, `platformName`, `direction` (`inbound`/`outbound`, sometimes empty),
  `destinationNaptanId`, `destinationName`, `towards`, `currentLocation`,
  `timestamp`, `timeToStation` (seconds), `expectedArrival`, `modeName`,
  `timeToLive`.
- ❓ Expected quirks to confirm and record here:
  - The same train appears 2-3 times (several platforms or stop entries): de-dup
    by `vehicleId + lineId`, keep the soonest `timeToStation`.
  - `vehicleId` is a set or trip number: unique within a line, not across lines;
    may be empty or `000` for some modes. Fallback key: destination + soonest stop.
  - `currentLocation` (tube) is free text: "At X Platform 2", "Between X and Y",
    "Approaching X", "Left X". Useful to confirm the previous station.
  - Trains waiting at a terminus often have no predictions at all.
  - `timestamp` is the server's time; use it, not local time, for clock-skew checks.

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

Add dated, verified findings here (newest first), e.g.
`2026-12-20 ✅ /Mode/tube/Arrivals?count=-1: 1.9 MB raw / 180 KB gz, 9,100 predictions.`
