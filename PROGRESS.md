# Progress

Hand-off file between sessions. Update it at the end of every phase and before any /compact.

## Current status

**Phase 0 approved by Daniel on 2026-12-19**, with "stick to the free tier for everything". His
answers are applied (SPEC §15): a $0 design where `services/ingest` on the OptiPlex polls TfL, runs
the engines and writes the logs, and the Worker + DO only store and fan out. The **interim logger**
(Q8) is built, reviewed and ready to run (`services/ingest/README.md`). PR #1 (Phase 0) was
merged on 2026-12-19; PR #2 (checkpoint decisions, Phase 6 design, the logger) waits for Daniel.
Start the logger before Monday 21 Dec. Next: Phase 1.

## Phases

- [x] **Phase 0 – Bootstrap**: CLAUDE.md, SPEC, PROGRESS; `.claude/` settings, hooks, agents,
      skills; `.mcp.json`; pnpm monorepo scaffold (tooling only); CI. Scope additions folded in
      and every new source probed. Reviewer findings fixed. **Checkpoint passed 2026-12-19.**
- [x] **Interim logger** (Q8): `services/ingest` logs all arrivals (5 modes incl. trams) every
      30 s and line status on change, in the SPEC §14.2 format, spooled so restarts lose nothing.
      Reviewer findings fixed (spool can't block, no overwrites, fsync, health needs a usable
      fetch); 43 tests; live ticks and the Docker image verified here.
- [ ] **Phase 1 – Geo data**: packages/geo TfL scripts, committed `network.v1.json` (plus the
      station-name alias table for `currentLocation`), static dark map. Checkpoint: screenshot.
- [ ] **Phase 2 – Live TfL trains** ($0 design, SPEC §3–4). Needs the R2 bucket and token (Q7, Q11).
  - [ ] 2.1 **Logging to R2**: upload queue (S3 API, bucket-scoped token), `next3` row selection
        once trips exist, `/healthz` obs block, R2-failure tests. The writer and format exist.
  - [ ] 2.2 Engine in ingest, test-first: normalise (offset = receivedAt − Date), trips, segment
        resolution, tracker (SPEC §5.2), `parseLocation()` with one fixture per class (A2, §5.9).
  - [ ] 2.3 Push envelope → DO store + fan-out (CPU measured against the 10 ms limit), WebSocket,
        client animation (SPEC §4, §8, §11). Engine rows join the log. Tram timetable dots (Q6).
  - [ ] 2.4 SignalR spike (A1, 1 h time box, local Node client; SPEC §15 C11). Not blocking.
  - Checkpoint: preview URL.
- [ ] **Phase 2b – Replay and first algorithms** (needs ≈ 3 normal days of logs; RESEARCH.md):
      `pnpm replay`, metrics report; 3.1 learned run times, 3.2 Kalman, 3.3 conformal ranges, each
      behind a flag. Needs `services/analytics` on the OptiPlex and an R2 token (Q11).
- [ ] **Phase 3 – National Rail**: OSM track; NROD (TRUST, SCHEDULE) **and** Rail Data Marketplace
      (Darwin) in `services/ingest`, fused into one NR engine (SPEC §7.5, Q4); NR log rows;
      rendering. Needs both registrations. 3.5 NR delay v1 after 4 weeks of logs. Also start
      archiving raw timetables on the OptiPlex (TfL TxC weekly, NROD SCHEDULE daily) for Phase 6
      (ROUTING.md R4).
- [ ] **Phase 4 – Enhancements**: heat layer, station sheet, line filter, About + attributions,
      PWA, share URLs; overlays (SPEC §13): B1 typical loading, B2 live busyness, B3 step-free
      view, B4 Darwin loading, B5 temperatures; 3.4 BOCPD (off by default), 3.6 crowding nowcast.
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

1. Daniel merges PR #2 and starts the interim logger on the OptiPlex (README steps). Then this
   branch restarts from `main`.
2. Phase 1: `api-scout` probes one `/Line/{id}/Route/Sequence/all` per mode; `build:tfl` →
   `network.v1.json` with its `sources` provenance list (SPEC §14.2); official line colours (Q3);
   dark static map; screenshot (request `tiles.openfreemap.org` when the first tile load is
   refused). The interim logger's tram rows settle Q6 (live or timetable dots).
3. Phase 2.1 as soon as the R2 bucket and token exist: the upload queue, so the logger's files
   reach R2.

## Decisions (one line each, with rationale)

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

## Open questions

- Phase 0 questions Q1–Q11 are answered (SPEC §15).
- ❓ R2 may ask for a payment method on file even within the free tier (nothing is charged at
  this usage). Daniel decides when creating the bucket.
- Phase 6 questions R1–R4 answered early (docs/ROUTING.md §7): DTD not used (paid feed), the
  Worker serves bundles (no custom domain), a separate eval key (Daniel registers it), raw
  timetables archived from Phase 3.

## Needs Daniel (when)

- **Now (before Mon 21 Dec)**: start the interim logger on the OptiPlex
  (`services/ingest/README.md`); optionally put `TFL_APP_KEY` in `services/ingest/.env`
  (api-portal.tfl.gov.uk). Merge PR #2.
- Phase 2.1: R2 bucket `hum-obs` (free tier), lifecycle rule on `obs/` at 100 days, an R2 API
  token scoped to that bucket (object read and write) in `services/ingest/.env`.
- Phase 2.3: `INGEST_TOKEN` (`openssl rand -base64 32`) in `services/ingest/.env` and as a
  Wrangler secret; the Cloudflare credential on the `hum` cloud environment for previews.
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
