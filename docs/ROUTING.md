# Hum: rail journey planner (Phase 6)

Status: **design only.** Phase 6 starts after Phase 5 has shipped **and** Daniel
says go. Every constraint in SPEC §2 still applies: no operator names or marks
in the UI, secrets only where SPEC §2 says, no AI attribution, **free tier for
everything** (Daniel, 2026-12-19), each algorithm behind a feature flag, and
nothing ships before it wins on replay. ❓ = unverified, to probe with `api-scout`
at the start of 6a. References: docs/RESEARCH.md §R.

## 1. Product

A planner for **rail only**: Tube, DLR, the six Overground lines, Elizabeth line,
trams and National Rail inside Greater London. What it does that other planners
don't:

1. **Reliability**: the probability that each change is made, learned from Hum's
   own logs (SPEC §14).
2. **Crowding**: estimated loading per leg (RESEARCH 3.6; NUMBAT typical,
   Darwin where present).
3. **Step-free**: live lift outages (SPEC §13.3) remove stations and changes.
4. **Your train on the map**: the chosen journey's train glides live on the map.

The UI says it plainly, on the search sheet and under every result: **"Rail only:
no buses, no walking routes to addresses."**

### 1.1 v1 flow

1. From / to: station search only (names, with aliases and common
   abbreviations, from the network). "Depart now" or "Depart at" (date + time).
   A **step-free** toggle.
2. Up to **3 results** from the Pareto set, labelled **Fastest**, **Most
   reliable**, **Quietest** (selection rules in §3.1). One journey that wins
   several labels is shown once with all its labels.
3. Each result: legs (line, direction, stops), changes, walking minutes,
   **arrival as a range** ("18:12–18:19", calibrated p10–p90), reliability %
   (only once calibrated, §4.3), crowding per leg ("typically busy" / "estimated
   busy", never "live").
4. Selecting a result highlights its path, then **follows your train**: the
   matching live dot is ringed, with a countdown to the next change and to
   arrival. If the train can't be matched, the card says so and the countdown
   falls back to the timetable.
5. Shareable URL: `#plan?from=<stationId>&to=<stationId>&at=<ISO or now>&sf=1`.

**Out of scope for v1**: buses, fares, addresses / geocoding (6d), accessibility
beyond step-free, accounts, saved trips.

## 2. Data pipeline (6a)

Everything runs offline on the OptiPlex (`services/analytics/timetable`), nightly
at 02:30 Europe/London. Clients never call TfL or Network Rail.

### 2.1 Timetables

**Model** (GTFS-like, built per **service day**, 04:00–03:59 local):
`stops` (station-level, with platform children where known), `routes`, `trips`,
`stop_times`, `transfers`, plus a `calendar` resolved away at build time (each
daily bundle holds only that day's trips).

**Sources and the probe plan.**

| Source                                                                                      | Covers                                                                                                                                                                        | Licence                                                                                                       | Notes                                                                                                                                   |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| TfL journey planner timetables (TransXChange zip, `tfl.gov.uk/tfl/syndication/feeds/…`) ❓  | Tube, DLR, trams (plus buses, river, cable car, which we drop). Overground and Elizabeth line ❓ (expected **not** included: they are Network Rail schedules; probe confirms) | TfL open data (SPEC §9)                                                                                       | Weekly. **No planned engineering works.** TfL has said it has no plans for GTFS. A 2024 notice mentions TxC schema 2.4                  |
| TfL Unified API `/Line/{id}/Timetable/{from}` and `…/to/{to}` ❓                            | per line and origin: `stationIntervals`, `schedules[].knownJourneys`, `periods[].frequency`                                                                                   | same                                                                                                          | One call per line × origin × direction; day types, not dates. Fallback if TxC is incomplete                                             |
| Network Rail SCHEDULE (NROD), all-operator JSON full extract daily + updates                | National Rail, Overground, Elizabeth line, including short-term plans (STP) and cancellations                                                                                 | Network Rail data feeds licence (OGL-based)                                                                   | Same NROD account as TRUST (Phase 3). STP overlays resolved per date. Planned works **included** (as STP), which TfL's TxC lacks        |
| RDG timetable (DTD via Rail Data Marketplace): MSN minimum change times, ALF fixed links ❓ | NR station minimum connection times; fixed links between NR stations (walk / Tube) used by journey planners                                                                   | RSP licence: **regular feeds need a licence fee**; the free weekly download is for proof of concept only (R1) | **Not used** (free tier only). Change times come from §2.2 defaults and overrides. Recheck if RDM's terms change                        |
| Planned closures                                                                            | `/Line/{ids}/Status/{start}/to/{end}` ❓ (severity 4 "Planned Closure", affected stops / routes if structured)                                                                | TfL open data                                                                                                 | Masks TfL trips through closed sections each night; if only free text, the result card warns "planned works on this line today" instead |

Probe in 6a (`api-scout`, results recorded here): trips per line per day from each
TfL source against published frequencies; whether Overground and Elizabeth appear
in TxC; how TxC encodes bank holidays (`BankHolidayOperation`) and serviced
organisations; whether planned closures carry structured stops.

**Choice (provisional, confirm in 6a):** TxC for Tube, DLR and trams (dated
trips); NROD SCHEDULE for every National Rail train including Overground and
Elizabeth (dated, includes planned works); the Unified API timetable only as a
cross-check and fallback.

**Clipping (NR):** keep a trip if any passenger call is inside the Greater London
polygon (SPEC §6.3); cut it to its calls inside plus the **first call outside at
each end**, so "change at Shenfield" still works. Passenger calls only
(public times, activity codes for pick-up / set-down); passing points dropped.

**Converters.** Licences checked on 2026-12-19 (repository pages; LICENSE files
not opened):

| Tool                                                    | Converts             | Licence                                   | Fit                                                   |
| ------------------------------------------------------- | -------------------- | ----------------------------------------- | ----------------------------------------------------- |
| ITSLeeds/UK2GTFS (R)                                    | TxC, ATOC CIF        | GPL-3.0                                   | complete; a 2025 post says development looks inactive |
| planarnetwork/dtd2mysql, now `gb-transit` monorepo (TS) | DTD, CIF, TxC → GTFS | GPL-3 (README only; no LICENSE file seen) | closest to our stack; GPL                             |
| HTenkanen/transx2gtfs (Python)                          | TxC                  | MIT                                       | TxC only; maintained ❓                               |
| odileeds/ATOCCIF2GTFS (C#, .NET 8)                      | ATOC CIF             | MIT (its outputs CC BY 2.0 per source)    | CIF only                                              |
| Transporter-Project/transxchange-to-gtfs (Obj-C)        | TxC                  | MIT                                       | README: rough, ignores public holidays. No            |
| timhowgego/atcociftogtfs (Python)                       | ATCO-CIF (bus)       | MIT                                       | wrong format (bus ATCO-CIF). No                       |

**Decision (provisional):** write our own small TypeScript readers for the subset
we need, in `services/analytics/timetable`:

- the NROD **JSON** schedule (no fixed-width CIF parsing; STP overlay resolution is
  the hard part, about 150 lines plus tests);
- TxC for three modes (JourneyPatternSections, VehicleJourneys, OperatingProfile,
  bank holidays).

Why: one language, our own validation, no GPL code in the repository. The GPL
tools (UK2GTFS, gb-transit) may still be **run** as separate programs in 6a as
test oracles (trip counts per line and day must agree within 1 %); running GPL
software places no terms on our code or data. If our TxC reader takes over 3 days,
switch to transx2gtfs (MIT) run as a separate step.

**Bundle** (client format, one per service day):

- Trips are stored as `(pattern, profile, departure)`: a _pattern_ is a stop
  sequence, a _profile_ is the shared arrival/departure offsets along it. Most
  trips on a line share a few profiles, so a trip costs ≈ 4 bytes.
- Typed arrays (Uint16/Uint32), delta-encoded, gzip. RAPTOR routes = patterns
  split until no trip overtakes another (FIFO).
- Footpaths and transfers in CSR arrays; station metadata (names, step-free
  flags, hub id) in a small JSON header.
- Budget **< 3 MB gzipped per day** (target < 1 MB; ≈ 25–30k trips/day estimated,
  ❓ measured in 6a).

**Validation** (the build fails and the last good bundle stays live):

- no negative run or dwell times, and times never decrease along a trip;
- every trip has ≥ 2 stops;
- every stop is geocoded inside the Greater London polygon + 20 km;
- FIFO holds per route after splitting;
- trips per line within ± 20 % of the same weekday last week, otherwise a
  warning in the report;
- every station in `network.v1.json` is served by at least one trip on a normal
  weekday.

A short report is published next to each bundle.

**Publish and archive (free tier):**

- Bundles for days D…D+6 are built each night, so a few failed nights are
  harmless.
- R2 keys `tt/YYYY/MM/DD/<ver>.bin` plus `tt/manifest.json` (date → `ver`, size,
  sha256, sources). Every day's bundle is **kept** (≈ 1 MB/day ≈ 0.4 GB/year), so
  replay can always rebuild what a user was shown.
- Log file headers point at the bundle via their `tt` entry (SPEC §14.2, added
  now).
- Served by the Worker: `/tt/:date` reads R2 and caches the response with the
  Cache API and long immutable headers (bundles never change). There is no custom
  domain (R2), so R2's public bucket hosting is not an option. Cost: one Worker
  request per client per day against the free 100k, plus R2 Class B reads on
  cache misses only.
- Raw downloads stay on the OptiPlex for 30 days; their names, dates and sha256
  are listed in the manifest.

**Departures debug page** (6a deliverable, hidden route `#dev/departures`): the
next departures from a station according to the bundle, side by side with the live
snapshot's predictions. This is the visual check before any routing exists.

### 2.2 Interchanges and walking

- **Station grouping:** TfL StopPoint hubs (`HUB…`) and NaPTAN stop areas group
  platforms into one interchange (e.g. King's Cross St Pancras). TIPLOC/CRS ↔
  NaPTAN via NaPTAN `RailReferences` (SPEC §6.3).
- **Change times:**
  - TfL publishes no interchange-time table that we know of. ❓ Probe the TxC
    `Interchange` elements and StopPoint properties.
  - NR: MSN minimum connection times are not available for free (R1), so NR
    stations use the defaults and overrides below like everything else.
  - Otherwise defaults by complexity class: **A** same platform or cross-platform,
    2 min; **B** same station, one level change, 4 min; **C** deep Tube ↔
    surface or sub-surface, 6 min; **D** large complex, 8 min.
  - The class comes from the station's mode mix, depth (deep-level lines) and
    platform count.
- **Overrides** (committed `interchanges.overrides.json`, per station and line
  pair, each value with its source): Bank/Monument, King's Cross St Pancras,
  Stratford, Canary Wharf, Liverpool Street, Waterloo, London Bridge, Paddington.
  Values come from OSM indoor routing where mapped, cross-checked against the
  walking legs that TfL's planner returns in the §4.2 comparison. Never copied
  from a proprietary source.
- **Walking between stations** (out-of-station interchanges such as Bank ↔
  Cannon Street, Euston ↔ Euston Square):
  - Geofabrik Greater London OSM extract, routed offline on the OptiPlex by an
    open-source router in Docker (OSRM foot profile, BSD-2, or Valhalla, MIT).
  - Station entrances from OSM `railway=subway_entrance` / `entrance` and
    NaPTAN access areas.
  - Pairs within **1.5 km walking**, speed 4.5 km/h.
  - The step-free variant excludes `highway=steps` and uses 3.6 km/h.
  - One footpath per change (no chained walks), which keeps RAPTOR correct without
    a transitive closure.
  - The footpath table is a derivative database of OSM, so it is published under
    **ODbL** (it ships in the bundle; About credits OSM, SPEC §9).
- **ULTRA** (Baum et al.): kit-algo/ULTRA is **MIT** (licence check 2026-12-19), so
  its ideas and even its code may be reused with the notice kept. Evaluated in 6d:
  unrestricted walking via ULTRA shortcuts, compared with the 1.5 km table on the
  500 evaluation queries. Adopted if ≥ 5 % of journeys improve by ≥ 2 min.
- **Step-free:**
  - station street-to-platform flags (TfL StopPoint child properties, SPEC §13.3;
    NR from RDG station data ❓);
  - per-change step-free flags from overrides and OSM;
  - joined at query time with live lift outages (B3), which remove stations and
    changes.

### 2.3 Live adjustments

- **National Rail** (incl. Overground and Elizabeth). The combined TRUST + Darwin
  engine (SPEC §7.5) gives each running train its schedule join (`train_uid` +
  start date), so it matches the bundle trip exactly.
  - Current delay is propagated forward with the RESEARCH 3.5 model (until it
    ships: "delay persists", with recovery at long dwells and the terminus).
  - Cancellations remove the trip or its cancelled calls.
  - Darwin forecasts replace propagated times where they are fresher.
- **High-frequency TfL lines** (median headway ≤ 10 min in the slot) are treated as
  frequency-based:
  - **First wait** = live countdown for the real next train at the origin, from the
    snapshot.
  - **Ride times** = learned run-time distributions (RESEARCH 3.1), median for the
    arrival criterion, the full distribution for ranges.
  - **Later waits** = learned headway distributions per line, direction, station
    and slot. A traveller arriving at random waits E[H²] / 2E[H], more than H / 2
    when gaps are irregular (renewal theory, RESEARCH §R).
  - Within 20 min, trains already running towards the change station are the
    real candidates.
  - **Mechanism**: before each query, the worker swaps today's TfL trips in the
    next 90 min for "live trips" made from the snapshot. These are the tracked
    trains with their predicted calls, extended by learned run times, followed by
    synthetic departures at learned headways. RAPTOR stays trip-based, and the
    frequency uncertainty enters through the reliability and range criteria, not
    a second routing model.

## 3. Algorithms

### 3.1 McRAPTOR (6b)

Delling, Pajor & Werneck (RESEARCH §R). Rounds = boardings; **max 4 changes** (5
rounds). Labels carry:

| Criterion       | Unit, ε                                                     | Notes                                                                                                                               |
| --------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| arrival time    | seconds                                                     | minimised                                                                                                                           |
| changes         | rounds                                                      | implicit in RAPTOR rounds                                                                                                           |
| reliability     | −Σ log P(make change), ε = 0.02 in probability              | timed boardings only (a scheduled NR trip, or a TfL trip when ≤ 20 min away); frequency boardings add 0 and widen the range instead |
| peak crowding   | level 1–6, max over legs; unknown = 3 with a "no data" flag | a bottleneck criterion, monotone along a path, so label-setting stays valid; ε = 1 level                                            |
| walking minutes | whole minutes                                               | sum of footpaths and in-station walks                                                                                               |

- **Step-free is a hard filter**, not a criterion: non-step-free stops, changes and
  stations with a live lift outage are removed before the search.
- **Pruning:** target pruning against the destination bag, local pruning, and a
  slack bound (drop labels arriving > fastest + 30 min, a restricted Pareto set
  in the sense of Delling et al. SEA 2013).
- **P(make change)** = P(arr₁ + change time ≤ dep₂), with arr₁ from the leg's
  delay or run-time distribution and dep₂ from the departing trip's. Both are
  discretised to 30 s histograms, independent unless the two legs are the same
  train.
- **Arrival range:** the arrival distribution is convolved along the journey and
  its p10–p90 shown. This is calibrated nightly by conformal residuals from replay
  (RESEARCH 3.3 method, applied to journeys).

**Choosing the cards** from the final Pareto set:

1. **Fastest**: earliest arrival (ties: fewer changes, then more reliable).
2. **Most reliable**: the highest reliability among journeys arriving ≤ Fastest +
   15 min. Shown separately only if it is ≥ 5 points more reliable than Fastest.
   Otherwise its label merges into Fastest.
3. **Quietest**: the lowest peak crowding among journeys ≤ Fastest + 15 min. Shown
   separately only if ≥ 1 level quieter than every card already shown.
   Otherwise its label merges.

A label whose data is not yet trustworthy (reliability uncalibrated, crowding
unknown on most legs) is hidden behind its feature flag. A "Later" button re-runs
the query from the first card's departure + 1 min.

### 3.2 Plan B (6c)

Dibbelt, Strasser & Wagner, minimum expected arrival time (MEAT) on the Connection
Scan Algorithm (RESEARCH §R):

- For the selected journey, at each **timed change**, compute a decision graph over
  a 2 h window of connections that minimises expected arrival given the delay
  distributions above.
- Keep **at most 2 fallbacks per change**, shown in a "Plan B" card: "Miss the
  17:42 at Stratford? Take the 17:52 (arrive 18:20) or the Central line to
  Liverpool Street (arrive 18:24)."
- CSA's connection array is flattened from the same bundle, inside the Web Worker,
  only for the window.

### 3.3 Where it runs

- **Code:** `packages/router`, pure TypeScript, no I/O, `now` passed in (like
  `packages/engine`).
- **Runtime:** a browser **Web Worker** holding the day's bundle and the live state
  that the main thread forwards from the existing WebSocket each tick. A query
  never touches the Worker or any upstream API, so per-query cost is zero and the
  cost rule holds.
- **Budget:** p95 < **150 ms** per query on a mid-range phone (Moto G class, 4×
  CPU throttle), measured by `perf-profiler` over the 500 evaluation queries.
- **If over budget**, in order:
  1. tighter ε and slack;
  2. drop walking minutes to a tie-break;
  3. a two-phase search (rRAPTOR for arrival, then McRAPTOR inside its slack);
  4. Trip-Based routing (Witt).
- Rust → WASM only if profiling shows JavaScript itself is the bottleneck. Not
  pre-emptively.

## 4. Evaluation

### 4.1 Tests

- **Unit**, on hand-built networks: overtaking trips, same-stop changes, footpaths,
  services after midnight, step-free removal, ε-dominance, label merging, and
  live-trip substitution.
- **Property** (fast-check, MIT):
  - every journey is feasible (times monotone, each change ≥ its change time);
  - McRAPTOR's fastest arrival equals plain RAPTOR's, and equals Dijkstra on a
    time-expanded graph for small random networks;
  - no returned journey is dominated by another;
  - a later departure never yields an earlier arrival;
  - step-free results use only step-free stops and changes.

### 4.2 Baseline comparison (TfL's journey planner)

- **Queries:** 500 random origin–destination–time triples.
  - Stations are uniform over the network. Times are 60 % weekday peaks, 30 %
    weekday off-peak and 10 % weekend.
  - Each query is planned with modes `tube,dlr,overground,elizabeth-line,tram,national-rail`
    (rail only, to compare like with like).
- **Running it:**
  - Offline on the OptiPlex, ≤ 1 request / 2 s, far under the documented
    500/min.
  - Cached in `services/analytics/eval/cache/` (gitignored), never served to
    users.
- **Report:**
  - % of our Fastest arriving within 2 min of theirs, and the 20 worst cases
    investigated (data, change time, walking, closures).
  - Run through `test-runner`, summary tables only.
- Internal only: no comparison with any named planner appears in the product or
  its copy.

### 4.3 Replay against the logs (6c)

- **Inputs:** a sample of historical queries, routed with that day's archived
  bundle and the live state reconstructed from the obs log at query time (SPEC
  §14).
- **Ground truth:** the logged movements.
  - TfL: train arrivals and departures from the next-3-stops rows.
  - NR: TRUST and Darwin actuals.
- **Measures:**
  - Was each change made?
  - Did the arrival fall inside the promised range (coverage)?
  - Is "Most reliable" made more often than "Fastest"?
- **Calibration:** a reliability diagram (predicted P in 10 buckets against observed
  frequency) and the Brier score.
- **Ship rule:** reliability claims ship only if every bucket with ≥ 200 samples
  is within **± 5 points**. Otherwise the % stays hidden and the label is off.

## 5. Phases (each behind a flag, preview first, then production via the pinned deploy commands)

| Sub-phase           | Scope                                                                                                                                                                                                                                      | Effort (eng. days) | Gate / data needs                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ | ---------------------------------------------------------------------------------------- |
| **6a** pipeline     | probes; TxC + NROD JSON readers; STP resolution; clipping; stations, hubs, TIPLOC joins; change-time defaults and overrides; OSM footpaths; bundle encoder/decoder; validation; nightly job, R2 publish and archive; departures debug page | **22–27**          | NROD account (Phase 3); raw timetables archived since Phase 3 (R4)                       |
| **6b** routing + UI | `packages/router` RAPTOR then McRAPTOR, distributions and labels, live-trip substitution, NR live patching, Web Worker, perf to p95 150 ms, results UI, follow-my-train, share URL, the 500-query comparison                               | **25–30**          | 3.1 run times shipped; crowding (3.6) optional (label hidden without it)                 |
| **6c** robustness   | MEAT/CSA Plan B and its card, replay calibration report, step-free routing with live lifts (TfL + NR)                                                                                                                                      | **13–17**          | ≥ 6 weeks of logs **overlapping archived bundles** (so 6a + 6 weeks at the earliest); B3 |
| **6d** optional     | addresses: offline gazetteer from OS Open Names + Code-Point Open (both OGL, no API calls), walk to nearby stations; full ULTRA if §2.2 showed gains                                                                                       | 6–8 (+ 8–12 ULTRA) | only if 6b/6c land and Daniel wants it                                                   |

## 6. Risks

- **Planned works:** TfL's TxC omits engineering works. Without structured closure
  data, weekend results can route through closed sections, which is the fastest
  way to lose trust. Mitigation: the closure mask (§2.1), plus a warning on any
  leg on a line with a planned closure today.
- **Reliability is ours, not the person's:** P(make change) uses train data and a
  standard change time. A slow walker at Bank misses changes the model calls 90 %.
  Copy says "the change usually works", not a promise.
- **Calibration takes time** and resets at the May and December timetable changes.
  Sparse pairs are pooled (station × line pair × slot), which can be
  miscalibrated during disruption.
- **Performance:** five criteria in JavaScript on a phone at 150 ms p95 is
  ambitious. §3.3 lists the fallbacks in order.
- **Licences:** DTD change times aren't free (R1), so NR change times are ours
  and may be wrong at complex stations until overrides catch up; GPL converters
  are used only as external oracles.
- **Free-tier ceilings:** bundle hosting (§2.1) and the Worker's 100k
  requests/day.

## 7. Open questions, answered by Daniel on 2026-12-19

- **R1.** Is the DTD timetable (MSN change times, ALF links) free? Daniel wasn't
  sure; RDG's own pages say regular timetable feeds need an RSP licence fee and
  the free weekly download is for proof-of-concept work only. **Decision: not
  used.** Change times come from defaults and overrides (§2.2). Revisit only if
  the RDM terms Daniel sees when registering (Phase 3) say otherwise.
- **R2.** No custom domain on Cloudflare. **The Worker serves bundles** (§2.1).
- **R3.** Yes to a separate TfL key for the 500-query comparison. Daniel asked
  Claude to get it, but registering means an account in Daniel's name and
  accepting TfL's terms, and the key must never pass through Claude (CLAUDE.md
  secrets rule). So Daniel registers a second app at api-portal.tfl.gov.uk at
  the Phase 6 go and saves the key through the secure credential form or the
  ingest env file.
- **R4.** Yes: from Phase 3, ingest archives the raw timetable sources (TfL TxC
  weekly, NROD SCHEDULE daily) on the OptiPlex disk, so calibration can start the
  day 6a ships.
