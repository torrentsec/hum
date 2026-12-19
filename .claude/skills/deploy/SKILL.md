---
name: deploy
description: Preview deploy steps for Hum on Cloudflare (Worker Previews for workers/live, plus the web app), and which steps need Daniel. Use at the Phase 2+ checkpoints when asked for a preview URL, or when touching wrangler config.
---

# Deploying Hum previews

Claude deploys **previews only**. Production (`wrangler deploy` without
`--dry-run`, `wrangler versions deploy`, Pages to `main`) is Daniel's: the
guard hook and settings deny list block it.

## What needs Daniel (ask once, then note it in PROGRESS.md)

| Need                              | Who                                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Cloudflare account + Workers plan | Daniel (Workers Paid, $5/mo, if approved: see docs/SPEC.md §10)                                                                                        |
| Wrangler login on his machine     | Daniel: `npx wrangler login`                                                                                                                           |
| Secrets for a Preview             | Daniel: `npx wrangler preview base-config secret put TFL_APP_KEY` (all new Previews) or `npx wrangler preview secret put TFL_APP_KEY --name <preview>` |
| Production secrets                | Daniel: `npx wrangler secret put TFL_APP_KEY` / `INGEST_TOKEN`                                                                                         |
| Production deploy, custom domain  | Daniel                                                                                                                                                 |
| Local secrets for `wrangler dev`  | Daniel copies `workers/live/.dev.vars.example` to `.dev.vars` and fills it in                                                                          |

Never ask Daniel to paste a secret into chat.

## Worker (workers/live) preview

Version URLs (`wrangler versions upload --preview-alias`) do **not** work for
Workers with Durable Objects. Use **Worker Previews** (Wrangler ≥ 4.135):

1. `wrangler.jsonc` must have a `previews` block (it can be `{}`); DO classes and
   migrations stay top level. Each Preview gets its own DO namespace and storage.
2. Checks first: `pnpm typecheck && pnpm lint && pnpm test`, then
   `pnpm --filter @hum/live deploy:dry`.
3. Deploy: `pnpm --filter @hum/live exec wrangler preview --name <phase-n>`.
   The URL is printed (`<name>-hum-live.<subdomain>.workers.dev`).
4. Smoke test: `curl -sS <url>/health`, `curl -sS <url>/snapshot | wc -c`,
   and a WebSocket connect from the web client.
5. Cron Triggers don't run in Previews; DO alarms do. Kick the first alarm by
   hitting `/health` (the DO schedules its alarm on first access).
6. Clean up old Previews: `wrangler preview delete --name <old>`.

## Web app (apps/web)

Decided at the Phase 0 checkpoint (docs/SPEC.md §10, change 2):

- **If served by the same Worker** (static assets, recommended): the Worker
  Preview above already serves the web app at the same URL. Nothing else to do.
- **If on Cloudflare Pages**: `pnpm --filter @hum/web build`, then
  `pnpm --filter @hum/web exec wrangler pages deploy dist --project-name hum --branch <phase-n>`
  (a non-production `--branch` makes a preview), with
  `VITE_LIVE_URL=https://<phase-n>-hum-live.<subdomain>.workers.dev` set at
  build time.

## From a cloud session

`api.cloudflare.com` may be reachable through the session proxy, which
authenticates it. If `wrangler whoami` fails, stop and ask Daniel to run the
preview command locally: give him the exact command.

## Report back

Send Daniel: the preview URL, the commit SHA, what to look at, and known issues.
