# Progress

Hand-off file between sessions. Update it at the end of every phase and before any /compact.

## Current status

**Phase 0 (Bootstrap) is done and waiting at its checkpoint.** Daniel must approve the plan,
the engine design (docs/SPEC.md §5), the scope additions (SPEC §12–14, docs/RESEARCH.md) and the
proposed changes (SPEC §15) before Phase 1. Branch: `claude/bold-thompson-ve5z90`, draft PR #1.

## Phases

- [x] **Phase 0 – Bootstrap**: CLAUDE.md, SPEC, PROGRESS; `.claude/` settings, hooks, agents,
      skills; `.mcp.json`; pnpm monorepo scaffold (tooling only); CI. Scope additions folded in
      and every new source probed. Reviewer findings fixed. **Checkpoint.**
- [ ] **Phase 1 – Geo data**: packages/geo TfL scripts, committed `network.v1.json` (plus the
      station-name alias table for `currentLocation`), static dark map. Checkpoint: screenshot.
- [ ] **Phase 2 – Live TfL trains**. Needs `TFL_APP_KEY` and the R2 bucket (Q7).
  - [ ] 2.1 **History logging first** (URGENT, SPEC §14): DO alarm poll, `obs_buffer`, 5-min
        gzipped NDJSON to R2, status-change log, `/health` obs block, tests (round trip,
        dictionaries, day boundary, R2 failure). Needs no geo, so it can run alongside Phase 1.
  - [ ] 2.2 Engine, test-first: normalise (Date + Age offset), trips, segment resolution,
        tracker (SPEC §5.2), `parseLocation()` with one fixture per class (A2, §5.9).
  - [ ] 2.3 DO snapshot + WebSocket + client animation (SPEC §8, §11). Engine rows join the log.
  - [ ] 2.4 SignalR spike (A1, 1 h time box, local Node client; SPEC §15 C11). Not blocking.
  - Checkpoint: preview URL.
- [ ] **Phase 2b – Replay and first algorithms** (needs ≈ 3 normal days of logs; RESEARCH.md):
      `pnpm replay`, metrics report; 3.1 learned run times, 3.2 Kalman, 3.3 conformal ranges, each
      behind a flag. Needs `services/analytics` on the OptiPlex and an R2 token (Q11).
- [ ] **Phase 3 – National Rail**: OSM track, nr-ingest (Docker), `/ingest/nr` incl. TRUST log
      rows, rendering. Needs NR credentials. 3.5 NR delay v1 after 4 weeks of TRUST logs.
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

## Next step (after approval)

1. Start the session on the **`hum` cloud environment** (allows `api.tfl.gov.uk`,
   `push-api.tfl.gov.uk`, `crowding.data.tfl.gov.uk`, `data.london.gov.uk`).
2. If Daniel has created the R2 bucket and set `TFL_APP_KEY`: Phase 2.1 logging PR first, on its
   own branch, so data collection starts as early as possible. Otherwise start with Phase 1.
3. Phase 1: `api-scout` probes one `/Line/{id}/Route/Sequence/all` per mode and rechecks tram
   arrivals in the daytime (Q6); `build:tfl` → `network.v1.json`; dark static map; screenshot
   (request `tiles.openfreemap.org` when the first tile load is refused).

## Decisions (one line each, with rationale)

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
- 2026-12-19 Env templates: `workers/live/.dev.vars.example` and `services/nr-ingest/env.example`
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

## Open questions for Daniel (docs/SPEC.md §15)

- **Q1** Workers Paid ($5/mo) for the DO (recommended) vs. a $0 design on the home server.
- **Q2** OK to use line and station names as plain descriptive text (no logos or marks)?
- **Q3** Own muted line palette instead of the official line colours?
- **Q4** NROD or Rail Data Marketplace for Network Rail feeds? (Register early: it takes days.)
- **Q5** Cloud hosts: 4 TfL/London hosts now allowed in `hum`; later `tiles.openfreemap.org`,
  `overpass-api.de`, the NaPTAN host. The Cloudflare credential lives on the Default environment,
  so it must be re-added to `hum` before a cloud session can run `wrangler preview`.
- **Q6** Trams: no tram predictions at all. Timetable "scheduled" dots, or leave trams out of v1?
- **Q7** R2 bucket `hum-obs` + binding + 130-day lifecycle rule; 120-day (≈ 9.8 GB) or 90-day
  (≈ 7.2 GB) raw retention?
- **Q8** Interim logger on the OptiPlex now, to catch the normal weekdays 21–23 Dec?
- **Q9** Text-only operator attribution on About for Darwin / NR lifts if their licences need it?
- **Q10** NUMBAT capacity: published rolling-stock capacities, or relative-to-line scale?
- **Q11** `services/analytics` container on the OptiPlex + R2 token scoped to `hum-obs` (Phase 2b)?
- Approve C2 (same-Worker web app), C3 and C13 (wire format), C8–C12 (scope additions).

## Needs Daniel (when)

- Now / Phase 2.1: `TFL_APP_KEY` (api-portal.tfl.gov.uk; `wrangler secret put` and
  `workers/live/.dev.vars`); R2 bucket + binding + lifecycle rule (Q7); Cloudflare credential on
  the `hum` environment; deploying the logging Worker to production once merged.
- Phase 2b: `services/analytics` container on the OptiPlex and an R2 API token (Q11).
- Phase 3: Network Rail registration, 2–3 weekdays of TRUST recording, `INGEST_TOKEN`
  (`openssl rand -base64 32`, set in both places).
- Phase 4: Network Rail station-lift API credentials (B3); Darwin registration on Rail Data
  Marketplace (B4). Both requested when that work starts.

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
- Unverified: Network Rail licence wording; TfL rate limit for a registered key; peak-hour
  arrivals size; whether TfL's CDN rewrites `Date` on a hit; lift-route data source.
