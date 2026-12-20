# Hum: guide for Claude Code

A calm, ambient live map of every train moving across Greater London.
**Read docs/SPEC.md for product, architecture and engine design. Read PROGRESS.md
first in every session: it has the current phase, next step and open questions.**

## Commands

```sh
pnpm install                          # Node >= 22.19, pnpm 10 (packageManager field)
pnpm check                            # typecheck + lint + format:check + test (before every PR)
pnpm typecheck | pnpm lint | pnpm test | pnpm format
pnpm --filter @hum/<pkg> test         # pkgs: engine geo web live ingest sim
pnpm --filter @hum/live dev           # wrangler dev; needs workers/live/.dev.vars (Daniel creates it)
pnpm --filter @hum/live deploy:dry    # bundle check, no deploy
pnpm --filter @hum/live deploy:prod   # production Worker hum-live (deploy skill)
pnpm --filter @hum/web publish:prod   # production web app on Pages project hum (deploy skill)
```

Every merge to main deploys production by itself (`.github/workflows/deploy.yml`). Show Daniel
changes on production (https://hum-673.pages.dev), not on preview links (Daniel, 2026-12-20).

## Layout

```
apps/web            Vite + MapLibre + deck.gl client
workers/live        Worker + Durable Object "london": snapshot store, WS fan-out, /ingest, /crowding
services/ingest     Node 22 Docker service on Daniel's home server: TfL poll, NR feeds, engines, log
services/sim        Phase 7 simulator (synthetic London: obs/ + truth/), docs/MODELS.md §5
packages/engine     pure position logic: no I/O, `now` passed in, test-first with recorded fixtures
packages/geo        build-time scripts -> apps/web/public/geo/ (committed; never open raw output)
tools/              tests for repo tooling (the Claude hooks)
.claude/            settings, hooks, agents, skills
```

## Conventions

- TypeScript strict everywhere (TS 6.0; see PROGRESS.md decisions), ESM, `verbatimModuleSyntax`,
  `erasableSyntaxOnly` (no enums or namespaces), `noUncheckedIndexedAccess`.
- Workspace libraries export TS source (`exports: ./src/index.ts`); no library build step.
- Tests: Vitest 4, `src/**/*.test.ts` or `test/**`. Engine tests use recorded fixtures (record-fixture skill).
- Small conventional commits (`feat(engine): ...`, `fix(web): ...`, `chore: ...`).
  One branch per phase, PR at the end of the phase, Daniel merges.
- Hooks: prettier + eslint --fix run after every edit; the affected packages are typechecked on stop.
- Write files with Write/Edit, not shell heredocs: the Bash guard scans the whole command text.
  Messages that name env files go via `git commit -F <file>` / `--body-file` (also scanned).
  Search with `rg` or `git grep` (recursive `grep` is blocked: it reads ignored env files).
- Never name source files `*secret*`: Read/Edit of such paths is denied.

## Hard constraints (non-negotiable)

- **Branding**: no TfL, Underground or National Rail names, roundels or logos in UI, metadata or
  assets. Never imply the app is official. Attributions exactly as docs/SPEC.md §9. Line and
  station names as plain text and the official line colours are allowed (SPEC §15, Q2, Q3).
- **Secrets**: `TFL_APP_KEY`, NR credentials and `INGEST_TOKEN` live only in `.dev.vars`, Wrangler
  secrets and `services/ingest/.env`. Never read, print, log or commit them. Ask Daniel to set them.
- **Git**: commits by torrentsec. NO AI attribution anywhere: no Co-Authored-By trailers, no
  "Generated with" lines in commits or PR bodies (`attribution` is off in .claude/settings.json).
- No force pushes. **Production deploys: this app only** (Worker `hum-live`, Pages project `hum`),
  only with `pnpm --filter @hum/live deploy:prod` and `pnpm --filter @hum/web publish:prod`, after
  `pnpm check` and from a committed tree (Daniel, 2026-12-20). Never deploy, change or delete any
  other Cloudflare app. Secrets, rollbacks, custom domains and project settings stay Daniel's
  (deploy skill).
- **Cost**: Cloudflare **free tier only**, plus the home server (Daniel's decision). Upstream calls
  per interval are constant whatever the user count; clients never call TfL or Network Rail.
  Never create a paid resource.

## How to work

- Plan before code on anything non-trivial; engine and DO design changes go in docs/SPEC.md first.
- Data sources, overlays and history logging: SPEC §12–14; prediction algorithms: docs/RESEARCH.md;
  Phase 7 research models: docs/MODELS.md (build only on Daniel's go).
- Never paste raw API JSON, lockfiles, generated GeoJSON or minified files into context. Use the
  `api-scout` agent, `jq`, `head -c`, `wc`.
- Agents: `api-scout` (probe an endpoint), `test-runner` (noisy test runs), `reviewer` (phase diff
  before each PR), `perf-profiler` (Phase 5).
- Skills: `tfl-api` and `nr-feeds` (load only for that feed's code), `record-fixture`, `deploy`.
- If an API behaves differently from the docs or a skill, trust the API and log the finding in
  that skill.
- Done means: tests green, typecheck clean, and for UI work one Playwright screenshot at the
  checkpoint (Playwright MCP only at checkpoints).
- Keep README.md current (Daniel, 2026-12-20): when a user-visible feature, a command, the
  layout or a deploy step changes, update README.md in the same branch. It is the public
  front page: plain language, accurate, no secrets, the branding rules apply.
- At the end of every phase and before any /compact, update PROGRESS.md (done, decisions with a
  one-line rationale, next step, open questions).
- Ask Daniel only at checkpoints, for secrets, for paid resources and for anything irreversible.
  Otherwise make the sensible call and record it in PROGRESS.md.
