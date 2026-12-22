# Progress

Hand-off file between sessions. Update it at the end of every phase and before any /compact.

## Current status

**Cloudflare-only experiment (SPEC §4.4, 2026-12-20, branch `claude/bold-thompson-ve5z90`)**:
the Durable Object polls TfL itself in 10 ms slices, so the live map needs no home server.
Running on Worker Preview `cf-poll` (`POLL` on) with Daniel's TfL key (`TFL_APP_KEY` on the
Previews Base, 2026-12-20): every line answers, 0 retries, ≈ 360 trains, ≈ 5,100 predictions a
window; web preview `https://cf-poll.hum-673.pages.dev` shows them (screenshot checked). PR #9
merged 07:46. After it: a step log per alarm, costs fitted on Cloudflare's own CPU times (tube
8.6 µs a prediction, ≈ 1.4× this container), ceiling 4 ms, and a line killed for CPU sits out its
window so the loop cannot die. PR #10 merged 09:06. Then **heavy lines run in parts** (fetch,
parse and normalise | trips and update, over consecutive alarms; three parts above twice the
ceiling): CPU p50 3 ms, p90 5 ms, p99 7 ms (was 15), 0.5 % of alarms over 10 ms (was 2 %), none
killed, ≈ 21 alarms a window (Preview `cf-poll` recreated 09:30, ≈ 500 trains). Production
unchanged. Since 11:00 `cf-poll` also sends **gap heat** (SPEC §5.8) and the web preview glows
it, with the install manifest: ≈ 570 trains, 31 heated segments at 11:10 (28 level 1, 3 level
2), CPU per alarm unchanged (p50 3, p90 4, p99 6 ms over 611 alarms, all ok). With the
segment guard (recreated, booted 13:42): at 14:54 ≈ 615 trains, 46 heated (25/19/3), none on a
terminus exit, 52 segments held back (Circle north side and H&C branch, Piccadilly Uxbridge
branch and Heathrow, District Wimbledon, DLR terminus approaches); CPU p50 3, p90 4, p99 7 ms
over 3,785 alarms, all ok.

**Phase 2.3 is done and merged (PR #6, 2026-12-20)**: live trains end to end; previews `phase-2` (Worker and Pages) await `INGEST_TOKEN`. **Production is live** since 2026-12-20 06:10 UTC, from fd09d03: `https://hum-673.pages.dev` (map, lines, credits; checked with a screenshot) and the Worker `hum-live` (`/health` 200, no push yet). Trains appear once Daniel sets the production `INGEST_TOKEN` and the OptiPlex pushes to it (Needs Daniel). **Phase 7 design is written and reviewed** (docs/MODELS.md) and the **simulator skeleton** is built (`services/sim`); models wait for Daniel's go. Phase 1 (`network.v1.json`: 20 lines, 509 stations, 621
station pairs, 620 of them on OpenStreetMap track; the static dark map) was approved and merged
in PR #3. Worker Preview `phase-1` of `hum-live` is live on workers.dev (static map only, assets
embedded as a stopgap; see decisions). Phase 0 and the interim logger were merged in
PRs #1 and #2. The $0
design (SPEC §15): `services/ingest` on the OptiPlex polls TfL, runs the engines and writes the
logs; the Worker + DO only store and fan out. Start the logger before Monday 21 Dec.

## Phases

- [x] **Phase 0 – Bootstrap**: CLAUDE.md, SPEC, PROGRESS; `.claude/` settings, hooks, agents,
      skills; `.mcp.json`; pnpm monorepo scaffold (tooling only); CI. Scope additions folded in
      and every new source probed. Reviewer findings fixed. **Checkpoint passed 2026-12-19.**
- [x] **Interim logger** (Q8): `services/ingest` logs all arrivals (5 modes incl. trams) every
      30 s and line status on change, in the SPEC §14.2 format, spooled so restarts lose nothing.
      Reviewer findings fixed (spool can't block, no overwrites, fsync, health needs a usable
      fetch); 43 tests; live ticks and the Docker image verified here.
- [x] **Phase 1 – Geo data**: `fetch:tfl`, `fetch:osm`, `build:tfl` → committed
      `network.v1.json` (65 KB gzipped, `sources` provenance, alias table for `currentLocation`,
      `check:locations`: 96 % of live tube locations match); OSM track router; official colours
      (Colour Standard issue 11); static dark map on OpenFreeMap. **Checkpoint passed 2026-12-19**
      (PR #3).
- [ ] **Phase 2 – Live TfL trains** ($0 design, SPEC §3–4). Needs the R2 bucket and token (Q7, Q11).
  - [ ] 2.1 **Logging to R2**: upload queue (S3 API, bucket-scoped token), `next3` row selection
        once trips exist, `/healthz` obs block, R2-failure tests. The writer and format exist.
  - [ ] 2.2 Engine in ingest, test-first: normalise (offset = receivedAt − Date), trips, segment
        resolution, tracker (SPEC §5.2), `parseLocation()` with one fixture per class (A2, §5.9).
        Done: network lookups, normaliser, fixtures (whole London; 8 polls of tube + DLR),
        trips (stop slots + path-cover chaining), segment resolution, placement (`locate`).
        Whole-London 15:42 tick: 400 tube, 35 DLR, 63 Overground, 44 Elizabeth line placed,
        0 unresolved, 6 % uncertain (SPEC §5.2 step 4).
        Tracker across polls (SPEC §5.2 step 5): matching, smoothing, never backwards,
        stale/gone, terminus dwell and FIFO release, skipped-station arrivals. 8 recorded polls:
        ≤ 2.5 % new ids and ≤ 2.1 % gone per poll, no backwards moves.
        `parseLocation()` (§5.9, every recorded class), snapshot + delta encoders (§8: whole
        London 6.8 KB gzipped), tracker save/restore keyed by network hash.
  - [x] 2.3 Push envelope → DO store + fan-out, WebSocket, client animation (SPEC §4, §8, §11).
        Done 2026-12-19: ingest runs the engine on the logger's own fetches (45 ms per tick,
        state in `data/tracker.json`) and pushes with one retry; the DO checks token, size,
        `boot` and `seq`, stores the snapshot in SQLite and fans deltas out over hibernating
        sockets; the web app draws deck.gl dots that glide, never go backwards and fade in and
        out. Verified end to end locally against live TfL (hello 484 trains, delta 294).
        Previews deployed: Worker `phase-2` and Pages branch `phase-2`. Left for later in
        Phase 2: engine rows in the log (`tt`), DO CPU from the dashboard metrics once real
        traffic exists.
  - [x] Trams from the timetable (Q6, SPEC §5.6), 2026-12-20: the live feed still had no tram
        predictions (Sunday 09:32). `fetch:tram` + `build:tram` → `trams.v1.json` (15 routes,
        677 weekday departures, 14 KB; trams passing Church Street dropped as duplicates);
        `scheduledTrams()` in the engine; the client places them every 10 s, dimmer, in a
        store of their own. 25 trams at 08:00 on a weekday, 17 on a Sunday at 10:00.
        Screenshot checked on `cf-poll.hum-673.pages.dev` (Croydon).
  - [ ] 2.4 SignalR spike (A1, 1 h time box, local Node client; SPEC §15 C11). Not blocking.
  - Checkpoint: preview URL.
- [ ] **Phase 2b – Replay and first algorithms** (needs ≈ 3 normal days of logs; RESEARCH.md):
      `pnpm replay`, metrics report; 3.1 learned run times, 3.2 Kalman, 3.3 conformal ranges, each
      behind a flag. Needs `services/analytics` on the OptiPlex and an R2 token (Q11).
- [ ] **Phase 3 – National Rail**: NR timing points routed on the OSM `TrackGraph` (built in
      Phase 1); NROD (TRUST, SCHEDULE) **and** Rail Data Marketplace
      (Darwin) in `services/ingest`, fused into one NR engine (SPEC §7.5, Q4); NR log rows;
      rendering. Needs both registrations. 3.5 NR delay v1 after 4 weeks of logs. Also start
      archiving raw timetables on the OptiPlex (TfL TxC weekly, NROD SCHEDULE daily) for Phase 6
      (ROUTING.md R4).
- [ ] **Phase 4 – Enhancements**: heat layer, station sheet, line filter, About + attributions,
      PWA, share URLs; overlays (SPEC §13): B1 typical loading, B2 live busyness, B3 step-free
      view, B4 Darwin loading, B5 temperatures; 3.4 BOCPD (off by default), 3.6 crowding nowcast.
  - [x] Line filter, share link, About (SPEC §11), 2026-12-20: "Lines" and "About" buttons top
        left. Lines is a non-modal `<dialog popover>`: a checkbox per line (colour stroke, plain
        name, a thin rule between modes, no mode names), Show all / Hide all; a hidden line's
        track fades to 12 %, its trains (trams too) get alpha 0. `lines=` in the hash next to
        `map=` (absent all, empty none, unknown ids ignored). About is a modal `<dialog
closedby="any">` opened by `command="show-modal"`: what the dots are, trams from the
        timetable, the independent notice, the §9 credits. Popover and Invoker Commands
        polyfills load only where missing (separate 4 KB and 2 KB gzipped chunks); `closedby`
        fallback for Safari. Checked in Chromium on `cf-poll.hum-673.pages.dev` (1280×800 and
        390×844): panel, URL round trip, Esc, light dismiss, focus on Close; screenshot sent.
  - [x] Installable (SPEC §11), 2026-12-20: `manifest.webmanifest` (standalone, dark colours)
        and Hum's own icon (two curves and a glowing dot; no roundel or bar), SVG plus 192, 512,
        maskable 512 and a 180 apple-touch PNG drawn by `tools/render-icons.mjs`. The Pages
        bundle now embeds binary files as base64. Chromium on `cf-poll`: no installability or
        manifest errors, every icon 200.
  - [x] Gap heat (SPEC §5.8), 2026-12-20: tube and DLR only (TfL has no timetable for the
        Elizabeth line or the Overground). `headways.v1.json` (40 KB gz): timetabled trains per
        hour on every segment from `/Line/{id}/Timetable/{start}`, four day types
        (`fetch:headways`, `build:headways`). The DO keeps the last arrival per segment (the
        tracker's `Arrival.seg`) and at each merge sends `[[seg, level]]` in the snapshot and
        every delta: level 1 at ≥ 1.5× the expected gap and ≥ 2 min over it, 2 at 2× and 4 min,
        3 at 3× and 8 min; only on lines TfL answered this window with ≥ 3 trains, inside the
        timetabled span, gaps counted from the first answer. `/health` `poll.heat` counts per
        level. The web glows amber, orange, red under the core, follows the line filter, clears
        when the feed pauses; "Long gaps glow warm" checkbox first in Lines (on; remembered on
        the device); About explains it. Watching it on `cf-poll` found three faults, all fixed:
        the Circle line counted twice west of Edgware Road (timetable), no arrival recorded
        when a train turns back at its terminus (tracker: every terminus approach glowed), and
        lines seen at well under their plan (Circle 53 %) glowing end to end; now each line's
        expected gaps are stretched by its **coverage** (arrivals seen / planned, last hour),
        and below 40 % it shows none. `/health` `poll.arrivals`: counts and coverage per line.
        A fourth: the first stretch out of some termini (Cockfosters, Upminster, Morden,
        Edgware) glowed all day because TfL lists a leaving train only a station or two out.
        Now a **segment guard**: each segment counts its own seen and planned (3 h decay) and
        glows only with ≥ 4 planned and ≥ 40 % seen; `/health` `poll.blind` names the rest.
        Screenshots checked.
  - [x] Station sheet (SPEC §11), 2026-12-20: tap a station dot (zoom ≥ 11, nearest within
        12 px) for a non-modal `<dialog>`: name, lines, next 3 trains per line and platform
        with destination and minutes, "as of" time; tram stops list scheduled trams from
        `trams.v1.json` (engine `tramsAt`). Data: `GET /station/:naptan` from the DO, which now
        keeps each line's latest normalised predictions (no upstream call); refresh 30 s while
        open and visible. Panel on the right on wide screens; on narrow ones a fixed-height
        sheet above the credits, the map sliding the station above it; Esc and Close. Checked
        on `cf-poll` (1280×800 and iPhone 13): King's Cross (11 groups), East Croydon (trams),
        no console errors. A dark block above the phone sheet was the sheet itself scrolling
        (headless Chromium); only the times scroll now, under a fixed name and lines.
        After the review: the sheet asks on the live socket (`{"type":"station","id"}`, the
        DO answers on that socket; `GET /station` only as a fallback), so an open sheet costs
        no Worker request and 1/20 of a DO request per ask; tram stops refresh; a train listed
        twice keeps its soonest entry; a line's predictions over 3 min old are left out; Esc
        leaves the sheet open under the Lines panel. Checked: two asks, two answers, no HTTP.
  - [x] B2 live station busyness (SPEC §13.2), 2026-12-20, Cloudflare only: a probe of all
        509 stations found live crowding data at 260 (252 tube, 8 Elizabeth line; none on the
        Overground, DLR or trams). The poller asks the ≈ 300 tube and Elizabeth line
        stations: those with data every 5 min, those without once a day, as small items
        packed into each window's slices (≤ 30 a window, one try), and today's usual day once
        per station. The board carries `busy {now, at, usual}`; the sheet says "Busy now;
        usually quiet at this time." with TfL's suggested cut-offs (< 0.4 quiet, < 0.7 busy).
        On `cf-poll` (booted 16:32): 30 requests a window, none failed; 217 stations with
        values by 16:36. A request costs ≈ 0.2 ms CPU (slices of 8–12 alone took 2–4 ms);
        alarms a window 25 → 27. After the review (no blockers left): the checkpoint keeps
        values by NaPTAN id with each station's next turn (by index, a rebuilt network could
        have shown one station another's value); requests fill the lines' slices and at most
        one slice of their own a window, every 10 min per station (packed freely, the extra
        alarms had no bound at the budget floor); a station that had data and says it has
        none waits 15 min, doubling, not a day; a 404 waits a day; crowding requests go after
        a slice's line requests (six connections); `/health` counts without a date per
        station; Barbican's busyness is its own, not Farringdon's; the board says `ends`
        (two stations are called Bethnal Green) and echoes the id asked.
  - [x] Station complexes (Daniel, 2026-12-20: "Liverpool Street shows three different
        stations"; "Farringdon and Barbican is one station for the Elizabeth line, as is
        Moorgate and Liverpool Street"): stops sharing TfL's hub id are one complex (48 with
        more than one stop), one label on the stop with the most lines, the stops joined by a
        soft link; Barbican and Moorgate also hold the Elizabeth line stop their platforms
        reach (dashed link). Any dot opens its complex's sheet: every line, one board from the
        DO over all its stops (SPEC §11), a line's trains grouped by platform name across the
        stops (the feed lists Liverpool Street's Elizabeth line A and B under two of them);
        trains ending there read "Terminates here". Seen on `cf-poll`: the Elizabeth line track
        spikes up to the Liverpool Street Elizabeth line stop's dot (its geometry passes
        through the stop point, about 130 m off the line); a geometry fix for later.
  - [x] Train card and station search (Daniel, 2026-12-22; SPEC §11): tap a dot for its
        destination and branch, place, every predicted stop with platform, and the gaps in
        front and behind; the DO answers `{"type":"train","id"}` from the predictions it
        already holds (`poll/train.ts`), trams from `tramJourney`. Search is a popover
        combobox over the station complexes with typo tolerance (`ui/find.ts`). Clicks go
        through `ui/pick.ts` (train or station, one sheet at a time). Checked against live
        data locally at 1280×800 and iPhone 13: Northern, DLR and tram cards, no console
        errors.
  - [x] Diagram view and a visible Northern line (Daniel, 2026-12-22: "toggle between this
        actual map and the standard tfl map"; SPEC §6.6, §11): the official diagram is
        copyright and off limits under the branding rule, so Hum computes its own schematic
        (`build:diagram`, annealing on a grid, 12 KB gzipped). Coordinates are swapped in
        place, so trains, gaps, cards and search work on both. Northern: black with a light edge.
  - [ ] Next in Phase 4: overlays B5, B1, B3 (needs NR lift credentials for its NR half; B4
        needs Darwin); B2's halo layer on the map (snapshot `busy`); heat's EWMA of observed
        gaps (Phase 2b). Opening a station from the keyboard: done through Search.
  - [ ] Heat follow-ups seen on `cf-poll` (Sunday): Circle seen at 62 % and H&C at 132 % with
        the Circle's north side held back, so shared-track trains may be credited to the wrong
        line; Piccadilly Turnham Green ↔ Acton Town glows level 3 most of the day (trains run
        non-stop through Turnham Green). Recheck both on a weekday (Mon 21 Dec).
- [ ] **Phase 5 – Polish**: TD berths, perf pass, Lighthouse ≥ 90, accessibility audit (incl. the
      step-free view), error/empty states, overnight mode, production deploy.
- [ ] **Phase 6 – Rail journey planner** (docs/ROUTING.md, SPEC §16). **Do not start until Phase 5
      has shipped and Daniel says go.** Only the log-header `tt` provenance is done now (SPEC §14.2).
  - [ ] 6a Timetable pipeline: TxC + NROD SCHEDULE readers, change times, OSM walking, daily bundle
        published and archived to R2, departures debug page (22–27 days).
  - [ ] 6b `packages/router` McRAPTOR in a Web Worker, live adjustments, results UI, follow my
        train, share URL, 500-query comparison (25–30 days). Flagged, preview first.
  - [ ] 6c Plan B (MEAT on CSA), calibration report from replay, step-free routing with live lifts
        (13–17 days; needs ≥ 6 weeks of logs overlapping archived bundles).
  - [ ] 6d Optional: addresses from an offline OGL gazetteer, full ULTRA (6–8 + 8–12 days).
- [ ] **Phase 7 – Research models** (docs/MODELS.md; effort and data calendar in MODELS §8).
      **Build the models only when Daniel says go.** Each ships behind a flag, only after beating
      its baselines on replay of logged days (the sim alone never suffices), with a model card.
  - [ ] 7a Logging prerequisites first (MODELS §0.5: status heartbeat and validity periods,
        `crowd`, typical-curve snapshots, stop-point disruptions, retention exemption); then the
        simulator calibrated to NUMBAT and real busyness, and the prior OD ensemble.
        Done so far: MODELS.md written and reviewed (S1–S15 addressed), `services/sim` skeleton
        (whole-network peak in 4.6 s), references in RESEARCH §M.
  - [ ] 7b M1 disruption duration: KM, AFT, discrete-time competing risks, pooled conformal
        ranges (≈ 3 months of status logs; NR variant on NR history after Phase 3).
  - [ ] 7c M2 train loading: B2c and B3 first, then the ES-MDA smoother; sim checks, then
        whole-line held-out Darwin (Elizabeth line) on real days.
  - [ ] 7d M3 platform crowding: the same smoother's queues, B3 rule, checked against
        overcrowding closures and Darwin top bins; labels only.
  - [ ] 7e M4 crowding-aware routing in the Phase 6 router; headline only on measured legs.

### Scope additions: effort (engineering days, rough)

| Item                               | Phase | Effort      | Item                           | Phase | Effort |
| ---------------------------------- | ----- | ----------- | ------------------------------ | ----- | ------ |
| Part 1 history logging             | 2.1   | 2–3         | B1 NUMBAT typical loading      | 4     | 3–4    |
| A1 SignalR spike (+ relay if kept) | 2.4   | 0.5 (+2)    | B2 live busyness               | 4     | 2      |
| A2 `currentLocation` parser        | 2.2   | 1–1.5       | B3 step-free (TfL + NR)        | 4     | 3 + 2  |
| Part 2 replay harness              | 2b    | 3           | B4 Darwin (measure, spike, UI) | 4     | 3–6    |
| 3.1 / 3.2 / 3.3                    | 2b    | 3 / 4–5 / 2 | B5 temperatures                | 4     | 0.5–1  |
| 3.4 BOCPD / 3.6 crowding           | 4     | 3–4 / 2     | 3.5 NR delay v1                | 3+    | 3      |

## Next step

**Production polls TfL itself since 2026-12-20** (Daniel: "can this always push to production
instead of this dev link. new code should auto deploy to prod"): `POLL` on in production, off
in Previews (one loop per account), the `cf-poll` Preview deleted. Every merge to main deploys
production (`.github/workflows/deploy.yml`, after CI) once Daniel adds the repository secret
`CLOUDFLARE_API_TOKEN` (README "Deploying"). Work is shown on https://hum-673.pages.dev, not on
preview links. Item 0 below is now about watching production.

0. **Cloudflare-only** (SPEC §4.4): watch the Preview a few days (weekday peaks: alarms a
   window, kills, `poll.window` errors and `split`). Heavy lines already run in parts; if the
   Elizabeth line's first part (its 1.2 MB parse) gets killed at a peak, nothing more can be
   split there: it sits out that window. To restart it: recreate the Preview (`wrangler preview delete --name cf-poll -y`, then `wrangler preview --name cf-poll`:
   base secrets reach new Previews only, and an updated Preview's busy DO kept running the old
   code), watch `/health` (`poll.window`: errors, hits, coasted; Workers observability for
   CPU per alarm), publish `node tools/publish-web.mjs cf-poll`, screenshot. Then Daniel decides
   whether production switches: delete `cf-poll` first (one poll loop per account), set
   `POLL` on, `TFL_APP_KEY` on production, deploy.
1. Daniel reviews the Phase 1 checkpoint (PR screenshots) and starts the interim logger on the
   OptiPlex (README steps) if not yet running.
2. Phase 2 checkpoint: Daniel sets `INGEST_TOKEN` on the `phase-2` Worker Preview (and in
   `services/ingest/.env` with `INGEST_URL`), then the Pages preview shows live trains
   (deploy skill, "Worker secrets"). Then engine rows in the log (trams are done).
   Phase 2.1 as soon as the R2 bucket and token exist: the upload queue, so the logger's files
   reach R2.
3. Phase 7 checkpoint: Daniel reads docs/MODELS.md (§6 review log, §7 supported vs
   aspirational, §8 effort) and decides on the **time-critical logging prerequisites** (MODELS
   §0.5), which must land in the logger to give M1 a usable history. Models only on his go.
4. Small geo follow-ups (not blocking): re-run `fetch:osm` when Overpass answers, so the query's
   relation-member ways fix the last fallback pair, the Heathrow T4 loop (SPEC §6.1); offset lines that share one
   track (District/Circle/H&C) in Phase 5's visual pass.

## Decisions (one line each, with rationale)

- 2026-12-19 **Web app on Cloudflare Pages** (Daniel's request; was C2, same Worker): project
  `hum` (`hum-673.pages.dev`), Worker keeps only the live routes, `ORIGINS` limits browsers.
- 2026-12-19 **`seq` = tick slot, `boot` = ingest start**: a skipped tick is a visible gap
  (client resyncs) and a restarted ingest makes the DO send fresh hellos, so no client keeps
  ghosts from an encoder that started over.
- 2026-12-19 **Tracker state in a JSON file**, replaced atomically each tick, ignored after
  5 min: SPEC's SQLite table waits for the learned headways, which need queries.
- 2026-12-19 **Client chase is a first-order lag, not a spring**: a spring overshoots, which
  reads as moving backwards; the target uses the encoder's own extrapolation (SPEC §11).
- 2026-12-19 **Preview deploys from a cloud session**: the proxy replaces upload JWTs, so the
  Pages preview ships one `_worker.js` with the assets embedded via the deployments API
  (deploy skill). Daniel's own `wrangler pages deploy` uploads real static assets.

- 2026-12-19 **Checkpoint answers** (SPEC §15): $0 (Q1), names as plain text (Q2), official line
  colours (Q3), NROD + RDM fused (Q4), tram timetable dots (Q6), 90-day logs (Q7), interim
  logger (Q8), text-only attribution (Q9), analytics container if free (Q11).
- 2026-12-19 Q10 (Daniel asked what it meant): NUMBAT loading levels use published train
  capacities per line, so "very busy" means the same on every line.
- 2026-12-19 `services/nr-ingest` renamed `services/ingest`: under $0 it also polls TfL and writes
  the logs. One container, one writer, one R2 token; TfL and NR keys never reach Cloudflare.
- 2026-12-19 Logs are written on the OptiPlex (spool per tick → finished 5-min file → R2 upload
  queue), not in the DO: no 10 ms CPU limit, nothing lost on restart, local copy kept 14 days.
- 2026-12-19 **Clock offset = `receivedAt − Date`** (no `Age`): measured on the first live tick, a
  CDN hit's `Date` is the serve time; `Date + Age` would have shifted ETAs by ≈ 20 s (SPEC §5.2).
- 2026-12-19 Interim logger keeps **all** predictions (`rows: "all"`, ≈ 180–250 MB/day locally): no
  trip grouping exists yet, and it is a superset of `next3`.
- 2026-12-19 The interim logger also polls tram arrivals: zero predictions so far, so its rows
  settle Q6 without a separate probe.
- 2026-12-19 Logger review fixes (SPEC §14.2): rows reach the spool before the previous bucket
  is finished, and a spool that fails 10× becomes `.bad`, so one bad file can't stop logging; a
  finished file is never overwritten (`.N` suffix after a clock step back); `/healthz` also needs a
  usable fetch within 3 min; status rows commit only once written; base image pinned.
- 2026-12-19 Ingest runs TypeScript directly on Node 22 (type stripping), no build step;
  `allowImportingTsExtensions` in its tsconfig. The Docker image has no npm dependencies.
- 2026-12-19 Phase 6 converters (ROUTING.md §2.1): our own TS readers for NROD JSON and TxC; GPL
  tools (UK2GTFS, gb-transit) only as external test oracles; transx2gtfs (MIT) as fallback.

- 2026-12-19 TypeScript pinned to **6.0.3**, not 7.x: typescript-eslint 8.76 supports TS < 6.1.
- 2026-12-19 **Vitest 4.1**, not 5: `@cloudflare/vitest-pool-workers` (DO tests in Phase 2) needs ^4.1.
- 2026-12-19 ESLint 10 flat config with `strictTypeChecked`: catches floating promises in DO code.
- 2026-12-19 Workspace libraries export TS source: Vite, Wrangler (esbuild) and Vitest all read TS.
- 2026-12-19 `worker-configuration.d.ts` is generated by `wrangler types` at typecheck and
  gitignored (655 KB).
- 2026-12-19 `attribution` uses the object form `{commit:"", pr:"", sessionUrl:false}`; the CLI
  documents it as identical to `false`, and older CLIs reject the boolean. Plus legacy
  `includeCoAuthoredBy: false`.
- 2026-12-19 Commit identity: `torrentsec <197302222+torrentsec@users.noreply.github.com>`, set in
  the repo's local git config (GitHub noreply, so no personal address is published).
- 2026-12-19 Env templates: `workers/live/.dev.vars.example` and `services/ingest/env.example`
  (no leading dot, because Claude is denied `**/.env*`).
- 2026-12-19 Bash guard (`.claude/hooks/guard-bash.mjs` + `lib/guard-rules.mjs`, 131 tests) fails
  closed and blocks recursive grep, dotfile globs, env dumps, force-adds, pushes to main, deploys
  and attribution; `tools/test/tracked-files.test.ts` fails CI if a secret-like file is tracked.
  Best effort: the Read/Edit deny rules and .gitignore are the other layers.
- 2026-12-19 Reviewer suggestions that would change `.claude/settings.json` permissions
  (`**/.dev.vars*` deny, dropping `docker compose *` / `git push *` allows) were **not** applied:
  that file governs Claude's own permissions, so Daniel decides. Listed in the PR.
- 2026-12-19 Stop hook checks files changed on the branch since origin/main (not only
  uncommitted), dependents transitively, everything on root config changes. Format hook runs
  eslint --fix before prettier. Package tsconfigs no longer include `vitest.config.ts` (root does).
- 2026-12-19 Previews use **Worker Previews** (`wrangler preview`): Version URLs are not generated
  for Workers with Durable Objects; Previews isolate DO state per branch.
- 2026-12-19 Subagent `tools:` lists tool names only. api-scout is limited to curl/jq by its prompt
  and by the guard hook, not by a `Bash(curl)` pattern (not documented for agents).
- 2026-12-19 Wrangler `send_metrics: false`; banner hidden via settings env. Staying on Wrangler
  although its banner now recommends the new `cf` CLI (no migration without a reason).
- 2026-12-19 Engine design fixed after review (SPEC §5.2): clock offset uses `Date + Age`; groups
  split into trips; progress compared on the segment graph; skipped stations get interpolated
  arrivals; terminus release by vehicle id then FIFO; state keyed by network hash; `eta = -1`
  for every hold; `sent` (ms) for client clock sync.
- 2026-12-19 Underground air quality skipped: no machine-readable Underground table exists on the
  London Datastore (1,315 datasets searched); the brief said skip if it needs PDF scraping.

- 2026-12-19 **Geometry from OpenStreetMap track**, not TfL `lineStrings`: those hold only the
  station points (straight chords). Dijkstra on the OSM track graph, preferring the line's own
  route relations; TfL cut and straight lines are logged fallbacks (SPEC §6.1).
- 2026-12-19 Station snapping keeps one edge per way and every own-track snap (big stations'
  platforms and main lines crowded out the line's own track), and reaches 600 m for its own only
  when nothing closer.
- 2026-12-19 Review fixes: every geometry starts and ends exactly on its station points and `m`
  is the stored polyline's length (the engine's fraction 0/1 = station dot); routes may only use
  their own line's stops; provenance hashes come from the files as read; the file carries
  `licence` + `attribution`; SPEC §5.1 now uses the file's field names (line, rev, m).
- 2026-12-19 Share URLs use MapLibre's `hash: 'map'` (`#map=z/lat/lon&lines=…`) so Phase 4's line
  filter can sit beside the view; credits collapse only on narrow screens (OSMF guidance).
- 2026-12-19 **Line colours from TfL's Colour Standard issue 11** (Overground swatches sampled from
  TfL's 2024 lines PDF): two colour lists found online were wrong or out of date.
- 2026-12-22 **Licence: MIT for the code** (Daniel asked for the most appropriate one): short, well
  known, compatible with every dependency (MIT, ISC, BSD, Apache-2.0). Data files keep their
  own terms: network and diagram ODbL 1.0, timetables their source's (`geo/NOTICE.md`).
- 2026-12-19 `network.v1.json` contains OSM-derived geometry, so it is published under ODbL 1.0
  (`apps/web/public/geo/NOTICE.md`, SPEC §9); the map footer already credits OpenStreetMap.
- 2026-12-19 Overpass: `overpass-api.de` sometimes resets connections from the sandbox; the fetch
  tries two mirrors and retries for 3 rounds. Hosts allowed by Daniel on the `hum` environment.
- 2026-12-19 Web: MapLibre's worker is shipped via `?url` + `setWorkerUrl` (bundling breaks its
  default path); layers go on at `style.load` so lines show without tiles; portrait screens open
  on zones 1–4; the view lives in the URL hash; rotation and pitch are off (calm map).
- 2026-12-19 Northern line (#000000) gets a grey glow (luminance < 0.02), so it shows on the dark
  map while the core keeps the official colour.
- 2026-12-19 Station names: one manual alias (`Heathrow Terminal 2,3`) plus `Pla?t?f?orm` for the
  "Plaform" typo; the other 4 % of misses need parser logic (non-stopping stations, junctions),
  written up in SPEC §5.9 for Phase 2.
- 2026-12-19 workers/live serves `apps/web/dist` as static assets (SPEC §15 C2): one URL per
  Preview, and asset requests are free.
- 2026-12-19 **Cloud-session previews embed the web app** in the Worker as Data modules: the
  session proxy overwrites every `Authorization` header to api.cloudflare.com, which breaks the
  Workers Assets upload JWT (401). Preview-only (it costs Worker requests); the deploy skill
  has the details. Production uses the real assets config from Daniel's machine.
- 2026-12-19 Engine trip chaining is a **min-cost path cover** with an asymmetric tolerance
  (`0.2·t − 60 ≤ gap ≤ 2·t + 120`), not a fixed ±60 s: measured gaps run long (p95 +103 s)
  and greedy in-order chaining split one tube train into 2.4 trips.
- 2026-12-19 Overground and Elizabeth line ids name journeys (`journeyIds()`): their origin ETAs
  are placeholders, so departures are timed from the second stop, and a due origin with
  nothing else listed is pending; on the tube and DLR a due listing is a train at the platform.
- 2026-12-19 Trips whose next station is further off than `2·runS + 120 s` are **pending**
  (not drawn) rather than held at P: they are later trips of a vehicle, trains at unlisted
  origins or duplicates under a second line. The tracker keeps known trains through gaps.
- 2026-12-19 Tracker matching is a cheapest-first assignment by segment relation (same, ahead
  k ≤ 3, sibling branch, behind, reversed), not by trip key: `#n` keys of id-less DLR trips
  shift between polls, and keyed matching gave them each other's ids.
- 2026-12-19 Re-keying of changed vehicle ids (SPEC §5.2 step 5) is deferred: no case in the
  fixtures; revisit with logged data in Phase 2b.
- 2026-12-19 `currentLocation` is used for branch choice only, never to override the ETA
  position: it is as old as the prediction (30–60 s), and overriding would make trains lag
  (SPEC §5.9, measured on the 15:42 tick).

- 2026-12-20 Phase 7 simulator in TypeScript on Node 22, not Python or a native core: profiled
  first; the whole network (1.65 M trips) runs in 4.6 s and 362 MB, so the 5-min target has
  ≈ 60× headroom, and it reuses the network file, tooling and CI.
- 2026-12-20 Sim passengers are individual typed-array rows, not cohorts: at minute resolution
  almost every OD × minute cell holds one trip, so cohorts saved nothing.
- 2026-12-20 The sim is a code and identifiability check (SBC) plus a robustness bench; no model
  ships on it alone (review S2). Disruptions are injected on scheduled trains only, since logged
  days already contain theirs.
- 2026-12-20 M1's main model is a discrete-time (2-min) competing-risks logit, not the drafted
  hierarchical semi-Markov model; the joint model is dropped for now (review S9, S10).
- 2026-12-20 M2's demand smoother is scoped to the tube and measured-Darwin lines; other modes
  get B2c (gap-adjusted typical through the capacity-capped queue), and say so (review S14).
- 2026-12-20 Nowcast results ride ingest's push (`overlays.nowcast`) instead of a second POST to
  the Worker: no second secret, no extra Worker requests (MODELS D5).
- 2026-12-20 Claude may deploy production, for this app only (Worker `hum-live`, Pages `hum`),
  through two pinned commands after `pnpm check` (Daniel asked; he is not technical and wanted
  it published). The guard blocks every other app, extra arguments and secret writes.
- 2026-12-20 The production website ships as one `_worker.js` with the files embedded
  (`tools/publish-web.mjs`): the session proxy breaks Pages' asset upload. Cost: page requests
  count against the shared free 100k/day; the fix is Cloudflare's Git integration (Daniel).
- 2026-12-20 ~~Ingest stays on the OptiPlex~~ superseded the same day: the "≈ 10× the 10 ms"
  figure was a first, cold poll; warm, the whole network is ≈ 16 ms and one line ≤ 3.4 ms
  (SPEC §4.4). The NR feeds and the history log still need an always-on computer.
- 2026-12-20 **Cloudflare-only TfL polling as an experiment** (Daniel: "try the cloudflare only
  version"): the DO polls by line in slices under a self-tuning CPU budget (slow start + AIMD,
  first-fit packing, warm-up at module load), merges every 30 s; off unless `POLL` is "on".
  Scoped `Tracker.update(…, lines)` and a per-station-pair travel index made it fit.
- 2026-12-20 **One poll loop per account**: a DO awake all day uses 10,800 of the free
  13,000 GB-s, so a Preview and production never poll at the same time.
- 2026-12-20 Previews need `previews.durable_objects.bindings` repeated (not inherited; every
  request threw 1101 without it). Read Worker exceptions with the observability API.
- 2026-12-20 Slice costs come from Cloudflare, not this container: a least-squares fit of
  742 alarms' `cpuTimeMs` (observability, joined to the per-step log by requestId). Ceiling
  4 ms of estimate, because GC adds up to 6 ms for 1 % of slices.
- 2026-12-20 A single line killed for CPU sits out its window (all over-ceiling lines after a
  reset): retrying it unchanged would fail until the platform dropped the alarm, ending the loop.
- 2026-12-20 Updating a Preview did not restart its busy DO (old code kept running): recreate
  the Preview (delete + create) to roll out a change.
- 2026-12-20 **Trams are placed in the browser** from a build-time timetable, not by the DO: no
  server CPU or requests, and they show whatever the live feed does. Holiday timetables are not
  in the API, so only Christmas Day (no service) is special-cased.
- 2026-12-20 **A line heavier than the ceiling runs in parts** over consecutive alarms (fetch,
  parse, normalise | trips | update), split by its estimate, not by the adaptive budget (that
  would split every line after each boot): one line alone took 11–21 ms; in parts p99 is 7 ms.
  Costs ≈ 6 more alarms a window (≈ 62k DO requests a day of the free 100k).
- 2026-12-20 **TfL 429 from Cloudflare** without a key: one request per line at its plain URL
  (cache hits), 2 retries inside the invocation, and a line that answered last window keeps its
  trains for one failed window. Helped (210 → 255 trains) but half the lines still fail, so
  the key is needed: with it TfL counts our calls alone (500/min; we make ≈ 40).
- 2026-12-20 **Map buttons top left**, not bottom left: the credits span the whole bottom edge
  on wide screens and open over it on phones; below 56rem the status line moves under them.
- 2026-12-20 **Native dialogs and popovers, polyfilled only where missing** (modern-web-guidance:
  `dialog`, `declarative-dialog-popover-control`, `light-dismiss-a-dialog`): no UI framework,
  ≈ 3 KB more in the main bundle; the polyfills are separate chunks old browsers fetch alone.
- 2026-12-20 Hidden lines keep a 12 % trace and their stations: the map keeps its shape, and
  a shared link with a few lines still reads as London.
- 2026-12-20 **App install from a standard manifest only**: no `navigator.install` (the guide
  marks it volatile, and browsers already offer install from a manifest); the icon is Hum's own
  drawing, so nothing in it can read as an operator's mark.
- 2026-12-20 **Gap heat from the timetable alone** (SPEC §5.8): the observed-gap EWMA needs
  days of history the DO does not keep; trains per hour from the published timetable give the
  expected gap now, at no request cost (built once, bundled, 195 KB raw).
- 2026-12-20 **Heat needs ratio and minutes**: 1.5× alone lights every 2-minute line after a
  late train; "≥ 2 min over" keeps it to waits a rider would notice.
- 2026-12-20 **No heat without fresh data**: a line TfL did not answer this window, or with
  fewer than 3 trains, shows none; gaps count from the poller's first answer, so a restart
  never shows a gap it did not see.
- 2026-12-20 **The heat switch is a device preference** (`localStorage`), not in the share
  link: whether someone likes the glow is theirs, not the link's.
- 2026-12-20 **Gap heat calibrated per line by coverage** (SPEC §5.8): the timetable knows no
  engineering work and the tracker misses some arrivals; dividing the expected gap by the
  share of the plan seen keeps local gaps visible without lighting whole lines. Cost: a
  line-wide disruption softens its own glow (the dots show it).
- 2026-12-20 **Station complexes from TfL's hub ids, plus two hand-listed reaches**: the hub id
  groups the stops riders call one station without a distance rule that would also merge
  neighbours (the two Edgware Roads stay apart); Barbican and Moorgate are separate hubs, so
  the Elizabeth line's long platforms are listed by hand (`REACHES`). The map keeps every
  dot on its lines and only joins them, so the track stays true.
- 2026-12-20 **Station times on the live socket**: the sheet asks over the WebSocket it already
  has; incoming messages count 1/20 of a DO request and need no Worker request, where a GET
  every 30 s per open sheet would have grown both quotas with the audience (review finding).
- 2026-12-20 **Auto-deploy with GitHub Actions after CI, not Cloudflare's Git integration**: the
  Pages project `hum` is a direct-upload project and cannot be connected to Git without a new
  project and a new address; a workflow keeps the address, runs only after CI passes, uses the
  same pinned commands, and needs one secret (Daniel's). From Actions the website is a static
  upload (no Worker request per page view), which also ends the `_worker.js` stopgap's cost.
- 2026-12-20 **Production polls; Previews do not**: one poll loop per account (DO duration and
  request quotas), and Daniel wants production rather than preview links.
- 2026-12-20 **Busyness every 10 min, at most one slice of its own a window** (review): a bound
  of one alarm a window (≤ 2.9 k DO requests a day) whatever the budget, with the free plan's
  100 k a day shared by every DO on the account and no weekday peak measured yet; TfL's value
  is ≈ 6–9 min behind anyway, so 10 min loses little.
- 2026-12-20 **Live busyness polled by the DO, packed into slices**: only what the slices left
  over gave 2–8 requests a window (spare budget in pieces of ≈ 0.2 ms), too few for 260
  stations every 5 min; packing them as 0.3 ms items fills the gaps and adds ≈ 1.5 alarms a
  window. No SQLite rows: values live in the poller and ride the checkpoint row.
- 2026-12-20 **Busyness words from TfL's forum guidance** (quiet < 0.4, busy < 0.7, else very
  busy) on the share of the station's busiest, never a head count or "crowded"; the usual
  value is TfL's day profile at the live value's time.
- 2026-12-20 **Station times from the DO's own predictions**: the poller already holds every
  line's latest predictions, so a station board is a filter in memory; no per-user upstream
  call, so TfL requests stay constant. Destinations come from the network's names (the feed's
  own names can carry brand suffixes); unknown ones read "Check front of train".
- 2026-12-20 **Gap heat only where the feed is seen** (SPEC §5.8, segment guard): TfL does
  not list a train leaving a terminus at the first station out, so those segments never see
  an arrival. Per-segment evidence (seen / planned, 3 h decay) holds such blind spots back
  without a hand list of termini. A 3 h constant keeps a real stop glowing for hours; the
  cost is no heat on a segment for its first few planned trains after a restart.
- 2026-12-20 **A train turning back at its terminus arrived there**: the tracker ended it and
  started a new train without an arrival, so terminus approaches never saw a train.
- 2026-12-20 **README kept current** (Daniel): the public front page; CLAUDE.md now asks for
  it to be updated with each user-visible change.
- 2026-12-20 **Circle line counted once at Edgware Road**: TfL lists its going-on to
  Hammersmith again as a departure (0–7 min after the round-the-loop journey's time back
  there), which doubled the branch to 12 trains an hour and lit it all day; each return now
  drops its one nearest onward listing (tfl-api skill, findings).

## Open questions

- Phase 0 questions Q1–Q11 are answered (SPEC §15).
- ❓ R2 may ask for a payment method on file even within the free tier (nothing is charged at
  this usage). Daniel decides when creating the bucket.
- Phase 6 questions R1–R4 answered early (docs/ROUTING.md §7): DTD not used (paid feed), the
  Worker serves bundles (no custom domain), a separate eval key (Daniel registers it), raw
  timetables archived from Phase 3.

## Needs Daniel (when)

- **Now, once**: the repository secret `CLOUDFLARE_API_TOKEN` (README "Deploying": a custom
  Cloudflare token with Account · Workers Scripts · Edit and Account · Cloudflare Pages · Edit,
  pasted under GitHub → Settings → Secrets and variables → Actions). Until then a merge does not
  deploy by itself; Claude deploys production from the session instead.

- Done 2026-12-20: `TFL_APP_KEY` on the Previews Base (key of "500 Requests per min"). For the
  switch to production he adds the same secret under **Production**. Both subscriptions' keys
  were shown in a chat screenshot: regenerating them is advised. Claude never sets secrets.
- **Now (before Mon 21 Dec)**: start the interim logger on the OptiPlex
  (`services/ingest/README.md`); optionally put `TFL_APP_KEY` in `services/ingest/.env`
  (api-portal.tfl.gov.uk). Merge PR #2.
- Phase 2.1: R2 bucket `hum-obs` (free tier), lifecycle rule on `obs/` at 100 days, an R2 API
  token scoped to that bucket (object read and write) in `services/ingest/.env`.
- **Now**: replace the Cloudflare token on the `hum` environment with a custom one (Account ·
  Workers Scripts · Edit, his account only, with an expiry) and revoke the current one: probed
  2026-12-19, it can also read KV, R2, Pages, Queues, Builds, zones, members, Access and tunnels.
- **Production data**: set `INGEST_TOKEN` on the production Worker `hum-live` (dashboard:
  Workers → hum-live → Settings → Variables and Secrets) and the same value plus
  `INGEST_URL=https://hum-live.<subdomain>.workers.dev/ingest` in `services/ingest/.env` on
  the OptiPlex, then restart ingest. Until then production shows the map without trains.
- Optional: connect the repo to Cloudflare's Git integration so Pages serves static files
  without counting Worker requests (deploy skill). Say whether the `hum` Worker he made in the
  dashboard (15:44, Hello World, workers.dev off) is meant for Hum; Claude leaves it alone.
- **Phase 2 checkpoint**: an `INGEST_TOKEN` (`openssl rand -hex 32`; the Worker refuses
  anything under 32 characters) set on the Preview with
  `pnpm --filter @hum/live exec wrangler preview secret put INGEST_TOKEN --name phase-2`, and in
  `services/ingest/.env` with `INGEST_URL=https://phase-2-hum-live.<subdomain>.workers.dev/ingest`.
  The guard hook stops Claude from setting Worker secrets, Previews included. Production later:
  `wrangler secret put INGEST_TOKEN` and the production `INGEST_URL`. The narrower Cloudflare
  token now needs Cloudflare Pages · Edit as well as Workers Scripts · Edit.
- **Phase 7 checkpoint (time-critical)**: OK the logging prerequisites of MODELS §0.5 (SPEC §14
  update plus a small ingest change: status heartbeat, validity periods, `crowd`, curve
  snapshots, stop-point disruptions). When creating the R2 bucket, exempt `obs/status`,
  `obs/crowd` and the stop-point stream from the 100-day lifecycle rule (≈ 0.02 GB/month).
- Phase 3: **register now for both** NROD and the Rail Data Marketplace (Darwin) (Q4; it takes
  days); 2–3 weekdays of TRUST recording (`ingest record`) before the NR geo build.
- Phase 4: Network Rail station-lift API credentials (B3).
- Phase 6 go: a second TfL app key for the 500-query comparison (R3; registered by Daniel).

## Verified facts (2026-12-19; sources in the Phase 0 PR description)

- Workers Free: 10 ms CPU per invocation; Workers Paid: 30 s default, 5 min max. DOs have the same
  per-invocation CPU limits as Workers. DOs on Free: SQLite-backed only; 100k requests/day,
  13,000 GB-s/day.
- Static asset requests are free and unlimited. Outgoing WebSocket messages are not billed;
  incoming are billed at 20:1. Outbound WebSockets from a DO cannot hibernate.
- R2 free tier: 10 GB-month storage, 1M Class A, 10M Class B per month; Standard storage
  $0.0185/GB-month for subscriptions from 1 Jan 2027. Lifecycle rules expire objects by prefix
  and age (removed within ≈ 24 h).
- Version URLs: not generated for Workers that implement a Durable Object. Worker Previews
  (Wrangler ≥ 4.135): per-Preview DO namespace and storage; secrets via `wrangler preview secret`.
- TfL licence attribution: "Powered by TfL Open Data". OpenFreeMap: free, no request limits,
  attribution required.
- TfL probes (details in the tfl-api skill): one mode per arrivals call; ≈ 4.3 MB per tick
  off-peak; CDN-cached; per-mode arrivals lack `timeToStation`; ETAs jitter ±25–37 s between
  refreshes; `currentLocation` only on Tube (15 classes); DLR has no vehicle ids; duplicates in
  tube responses; no tram predictions; status, crowding, lifts, SignalR negotiate, NUMBAT and
  platform temperatures probed (SPEC §12).
- History log size (measured from the capture): every prediction every tick 4.6 GB/month; next 3
  stops per tick + full frame per 5 min ≈ 2.0 GB/month, ≈ 2.4 GB with engine, status and NR rows.
- ✅ TfL's CDN sets `Date` to the serve time on a hit (offset ≈ 0.1 s while `Age` was 0–42 s).
  First live logger tick: ≈ 8,000 predictions, 63 KB gzipped per tick; trams still empty.
- Unverified: Network Rail licence wording; TfL rate limit for a registered key; peak-hour
  arrivals size; lift-route data source. RDM/DTD: RDG's pages say regular timetable feeds need
  a licence fee (R1), so it is not used.
