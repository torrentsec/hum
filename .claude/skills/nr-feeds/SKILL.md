---
name: nr-feeds
description: Network Rail open data cheat sheet for Hum (STOMP topics, TRUST/TD message types, CORPUS/SMART/BPLAN/CIF joins, London filtering, TD areas). Load only when working on services/ingest, packages/geo NR scripts or NR engine code.
---

# Network Rail feeds cheat sheet

Status legend: ✅ verified (date) · ❓ from documentation or memory, verify before
relying on it. **Update this file whenever a feed disagrees with it.**
Best community reference: the Open Rail Data Wiki (wiki.openraildata.com).

## Access (Daniel registers; Claude never holds the credentials)

- ❓ NROD (Network Rail Open Data): `publicdatafeeds.networkrail.co.uk`, STOMP on
  port `61618`, login = registered email + password. Subscribe per topic in the
  account settings first.
- ❓ Rail Data Marketplace (raildata.org.uk) is the successor platform; some feeds
  are Kafka there. Check which one is live for TRUST when Phase 3 starts and pick
  one. Record the choice in PROGRESS.md.
- Credentials live only in `services/ingest/.env` on the home server
  (`NR_USERNAME`, `NR_PASSWORD`, `INGEST_URL`, `INGEST_TOKEN`). Template:
  `services/ingest/env.example`.

## STOMP essentials

- Topics: `/topic/TRAIN_MVT_ALL_TOC` (TRUST movements, Phase 3),
  `/topic/TD_ALL_SIG_AREA` (train describer, Phase 5). Also exist, unused:
  `VSTP_ALL`, `RTPPM_ALL`, `TSR_ALL_ROUTE`.
- ❓ Use a durable subscription: STOMP `client-id` header on CONNECT +
  `activemq.subscriptionName` on SUBSCRIBE, `ack: client-individual`, so a short
  disconnect replays missed messages.
- Heart-beat `15000,15000`. Reconnect with exponential backoff (1 s → 60 s, jitter).
  Treat 60 s of silence as dead.
- Each frame body is a JSON **array** of messages: `[{ header, body }, ...]`.

## TRUST (TRAIN_MVT_ALL_TOC)

`header.msg_type`:

| Type | Meaning            | Engine use                                      |
| ---- | ------------------ | ----------------------------------------------- |
| 0001 | Activation         | new train_id ↔ schedule uid, origin, start time |
| 0002 | Cancellation       | remove train                                    |
| 0003 | Movement           | position + delay (the main one)                 |
| 0005 | Reinstatement      | undo 0002                                       |
| 0006 | Change of origin   | update origin                                   |
| 0007 | Change of identity | train_id changes: re-key                        |
| 0008 | Change of location | correct a location                              |

0003 body fields used: `train_id` (10 chars; chars 3-6 = headcode), `event_type`
(`ARRIVAL`/`DEPARTURE`), `loc_stanox`, `actual_timestamp`, `planned_timestamp`,
`timetable_variation` (minutes), `variation_status` (`ON TIME`/`EARLY`/`LATE`/
`OFF ROUTE`), `next_report_stanox`, `next_report_run_time` (minutes),
`platform`, `train_terminated`, `direction_ind`, `toc_id`.

- `next_report_stanox` + `next_report_run_time` give the next timing point and the
  expected run time to it, so v1 interpolation needs **no** CIF schedule parsing.
- ❓ Timestamps are strings of epoch milliseconds, reported to have been in UK
  local time (off by 1 h during BST) in some feeds. Check against a known event
  before trusting them.
- Numbers arrive as strings; parse defensively. Empty strings mean null.

## TD (Phase 5)

- C-class: `CA` berth step (`area_id`, `from`, `to`, `descr` = headcode, `time`),
  `CB` cancel, `CC` interpose, `CT` heartbeat. S-class (signalling bits): ignore.
- Berth → location: SMART reference data (`TD`, `FROMBERTH`, `TOBERTH`, `STANOX`,
  `EVENT`, `PLATFORM`, `FROMLINE`/`TOLINE`).
- London TD areas: derive the list from SMART rows whose STANOX falls inside the
  Greater London polygon. Do not hard-code guesses. Record the list here once built.

## Reference data joins

- **CORPUS** (NROD reference JSON): `STANOX`, `TIPLOC`, `3ALPHA` (CRS), `NLC`,
  `NLCDESC`. No coordinates.
- **BPLAN** (Network Rail, TSV): `LOC` records hold TIPLOC + OSGB36
  easting/northing for every timing point including junctions; `NWK` records hold
  links and running times. Best coordinate source for non-station timing points.
- **NaPTAN** `RailReferences`: `AtcoCode` (`9100xxxx`), `TiplocCode`, `CrsCode`,
  lat/lon. Coordinates for stations.
- **CIF / SCHEDULE JSON** (daily full + updates): only if `next_report_*` proves
  insufficient. STP overlay precedence: C (cancel) > O (overlay) > N (new) > P.
- Join path: `loc_stanox` → CORPUS → TIPLOC → NaPTAN (stations) or BPLAN (other
  timing points) → lat/lon → snap to the OSM rail graph.

## London filter

Keep a train while its last or next STANOX is in the London STANOX set: every
STANOX whose coordinates fall inside the Greater London boundary polygon (not just
the bbox `[-0.51, 51.28, 0.34, 51.70]`), plus a 2 km buffer so trains don't pop at
the boundary. Built by packages/geo into `stanox-london.json`.

## Delay

`delaySec = timetable_variation * 60`, signed (`EARLY` → negative). Between reports
keep the last value; on `OFF ROUTE` hold the train and mark it stale.

## Logging (docs/SPEC.md §14)

services/ingest writes NR rows itself, like every other stream:
`[t, src, trainId, loc, eventType, actualTs, plannedTs, variation, toc]`, with
`src` `T` (TRUST) or `D` (Darwin), to `obs/nr/YYYY/MM/DD/HHmm.ndjson.gz`, then
uploads them to R2 with the bucket-scoped token (Q11). The NR engine fuses TRUST
and Darwin (docs/SPEC.md §7.5, Q4).

## Darwin Push Port (Phase 4, scope addition B4)

- ❓ Via Rail Data Marketplace, over Kafka. Needs Daniel's RDM Darwin registration;
  ask when Phase 3 starts (Q4: both NROD and the Rail Data Marketplace). Licence:
  the Darwin terms on the Rail Data Marketplace (OGL-based ❓); a text-only
  attribution naming the source is approved (docs/SPEC.md §9, Q9).
- ❓ `formationLoading` gives per-coach loading (%) for some services only. First
  measure London coverage per operator over two weekdays; take operator codes from
  the data, never assume them.
- Join to the map: Darwin `rid` / `uid` + start date ↔ TRUST activation
  (`train_uid`, schedule start) ↔ snapshot train. Decision rule: docs/SPEC.md §13.4.

## Station lifts (Phase 4, scope addition B3)

- ❓ Network Rail's live lift and escalator API on Rail Data Marketplace. Needs
  credentials (ask when B3 starts). Follow its display guidelines exactly. Where a
  station's lifts are run by TfL, link to the TfL data instead of "no lifts".
