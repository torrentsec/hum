---
name: record-fixture
description: How to capture, trim, anonymise and name real API fixtures for the position engine's tests under packages/engine/test/fixtures/. Use when adding or refreshing a TfL or Network Rail fixture, or writing a test that needs recorded data.
---

# Recording engine fixtures

The engine is written test-first against **real, recorded** feed data. Fixtures are
small, trimmed, deterministic, and never contain keys.

## 1. Capture (raw, never committed)

- TfL: delegate to the `api-scout` agent. It saves the raw body to
  `fixtures/raw/` (gitignored) and returns only a schema summary.
- Sequences (vanishing train, gap, clock skew): capture several polls 30 s apart in
  one go, e.g. 6 polls = 3 minutes:
  ```sh
  mkdir -p fixtures/raw/seq-northern
  for i in 0 1 2 3 4 5; do
    n=$(printf %03d $i)
    date -u +%Y-%m-%dT%H:%M:%S.%3NZ > "fixtures/raw/seq-northern/$n.received"
    curl -sS -D "fixtures/raw/seq-northern/$n.headers" \
      "https://api.tfl.gov.uk/Mode/tube/Arrivals?count=-1" \
      -o "fixtures/raw/seq-northern/$n.json"; sleep 30
  done
  ```
  Keep the `Date` and `Age` headers and the receive time for each frame (§4).
  ✅ The CDN sets `Date` to the serve time on a hit, so the clock offset is the
  receive time − `Date` (SPEC §5.2).
- Network Rail: Claude has no NR credentials. Ask Daniel to run
  `docker compose run --rm ingest record --minutes 10` on the home server (the
  `record` command is Phase 3 work and not built yet)
  (Phase 3) and copy the JSONL out. The recorder already drops header fields.

Never open a raw file in the main context. Use `jq`, `wc -c`, `head -c 300`.

## 2. Trim with jq

Keep only the fields the engine reads and only the lines the scenario needs.
TfL arrivals:

```sh
jq '[ .[] | select(.lineId == "northern")
      | { id, vehicleId, naptanId, stationName, lineId, platformName, direction,
          destinationNaptanId, destinationName, towards, currentLocation,
          timestamp, timeToStation, expectedArrival, modeName } ]
    | sort_by(.vehicleId, .timeToStation)' fixtures/raw/x.json
```

TRUST movements (one message per line in JSONL):

```sh
jq -c 'select(.header.msg_type == "0003") | { msg_type: .header.msg_type,
  body: (.body | { train_id, event_type, loc_stanox, actual_timestamp,
  planned_timestamp, timetable_variation, variation_status, next_report_stanox,
  next_report_run_time, platform, train_terminated, direction_ind, toc_id }) }'
```

Targets: under 50 KB per fixture file; under 300 KB for a whole-London replay frame.

## 3. Anonymise and sanitise

- Remove any URL or header that carries `app_key`, tokens or credentials.
- TRUST headers: drop `user_id`, `source_dev_id`, `source_system_id`,
  `original_data_source` (operational staff and device ids).
- Keep real ids (vehicle, NaPTAN, STANOX, headcodes): they are public operational
  data and the engine's joins depend on them.
- Do not hand-edit values to manufacture an edge case. Derive it in the test
  (e.g. clock skew: shift `expectedArrival`, `timestamp` and the frame's `date`
  together by ±90 s in the test setup, since the engine's offset comes from the
  HTTP `Date` + `Age`) so the fixture stays a faithful recording.

## 4. Name and wrap

Path: `packages/engine/test/fixtures/<source>/<scenario>--<yyyymmddThhmmZ>.json`

- `<source>`: `tfl-arrivals`, `tfl-route-sequence`, `nr-trust`, `nr-td`.
- `<scenario>`: kebab-case and specific, e.g. `northern-camden-branch-split`,
  `central-west-ruislip-terminus-dwell`, `duplicate-vehicle-district`,
  `night-empty-feed`, `train-vanishes-between-polls`.

Wrap the data so a test knows when and how it was captured:

```json
{
  "meta": {
    "source": "tfl-arrivals",
    "request": "GET /Mode/tube/Arrivals?count=-1",
    "capturedAt": "2026-12-19T08:15:00Z",
    "scenario": "northern-camden-branch-split",
    "trim": "lineId == northern; engine fields only",
    "notes": "Train 123 appears twice (two platforms) at Camden Town."
  },
  "frames": [
    {
      "t": "2026-12-19T08:15:00Z",
      "receivedAt": "2026-12-19T08:15:00.412Z",
      "date": "Sat, 19 Dec 2026 08:14:51 GMT",
      "age": 9,
      "data": []
    }
  ]
}
```

Single polls have one frame; sequences have one frame per poll, in order. Every
TfL frame records the response's `Date` and `Age` headers and our receive time:
the engine's clock offset is computed from them (docs/SPEC.md §5.2).

## 5. Use in tests

- Load with `JSON.parse(readFileSync(new URL('./fixtures/...', import.meta.url)))`
  from a test helper in `packages/engine/test/helpers.ts` (the engine itself does
  no I/O).
- Freeze time at `frames[i].t` (pass `now` explicitly; the engine never calls
  `Date.now()`).
- One `describe` per scenario; assert on positions (`segIdx`, `fraction`), not on
  internal state.

Required scenarios (docs/SPEC.md §5.7): branch junction, loop line, terminus dwell,
duplicate vehicle, train vanishing, clock skew, empty night feed, plus one
whole-London frame per mode for the size budget test.
