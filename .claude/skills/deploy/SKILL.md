---
name: deploy
description: Preview and production deploy steps for Hum on Cloudflare (Worker hum-live and Pages project hum only), and which steps need Daniel. Use when asked for a preview URL, to publish, or when touching wrangler config.
---

# Deploying Hum (previews and production)

Since 2026-12-20 (Daniel) Claude may deploy **this app** to production: the
Worker `hum-live` and the Pages project `hum`, through the two pinned commands
below and nothing else. Every other Cloudflare app on the account (the wedding
site, layered, queuetips, veylo, flight-delay-explainer, the `hum` Hello World
Worker) is off limits. The guard hook enforces it: raw `wrangler deploy`,
`versions deploy`, `rollback`, `delete`, secret writes, pinned commands with
extra arguments, and API writes to any other project or Worker are blocked.

## Production

**Production, not previews** (Daniel, 2026-12-20: "always push to production
instead of this dev link; new code should auto deploy to prod"):

- Every merge to `main` deploys itself: `.github/workflows/deploy.yml` runs after
  CI passes and uses the same two commands, with the repository secret
  `CLOUDFLARE_API_TOKEN` (Daniel sets it; README "Deploying"). From GitHub
  Actions the website is a static upload, so page requests cost no Worker
  request; from a cloud session it is the `_worker.js` stopgap.
- Show Daniel work on `https://hum-673.pages.dev`, not a preview link: when a
  change is ready (committed, `pnpm check` green, reviewed), deploy it to
  production with the steps below, then open the PR. The merge redeploys the
  same code.
- Production polls TfL itself (`POLL` on); Previews do not (one poll loop per
  account). Make a polling Preview only with production's loop off, and never
  leave one running.

Steps:

1. Work committed and `pnpm check` green.
2. Relay: `CLOUDFLARE_API_TOKEN=proxy-injected pnpm --filter @hum/live deploy:prod`
   (on Daniel's machine without the variable). Then `curl <url>/health`.
   Deploy the Worker **before** the web app whenever the wire format changes.
3. Website: `pnpm --filter @hum/web publish:prod` runs `tools/publish-web.mjs main`.
   It refuses a dirty tree, builds with `VITE_LIVE_URL` pointing at the
   production `hum-live`, and publishes to `https://hum-673.pages.dev`.
4. Undo: redeploy the previous commit with the same two commands.
   `wrangler rollback` stays Daniel's.
5. Note the commit SHA and the time in PROGRESS.md.

## What needs Daniel (ask once, then note it in PROGRESS.md)

| Need                             | Who                                                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare account               | Daniel. **Free plan only** (docs/SPEC.md §10, Q1): never enable a paid plan or paid add-on                                                               |
| Wrangler login on his machine    | Daniel: `npx wrangler login`                                                                                                                             |
| Secrets for a Preview            | Daniel: `npx wrangler preview base-config secret put INGEST_TOKEN` (all new Previews) or `npx wrangler preview secret put INGEST_TOKEN --name <preview>` |
| Production secrets               | Daniel: `npx wrangler secret put INGEST_TOKEN` (the Worker calls no upstream API, so it holds no TfL or NR key)                                          |
| Custom domain, rollback          | Daniel                                                                                                                                                   |
| Local secrets for `wrangler dev` | Daniel copies `workers/live/.dev.vars.example` to `.dev.vars` and fills it in                                                                            |

Never ask Daniel to paste a secret into chat.

## Worker (workers/live) preview

Version URLs (`wrangler versions upload --preview-alias`) do **not** work for
Workers with Durable Objects. Use **Worker Previews** (Wrangler ≥ 4.135):

1. `wrangler.jsonc` must have a `previews` block; DO classes and migrations stay
   top level. Each Preview gets its own DO namespace and storage.
   ✅ (2026-12-20) The `env.LIVE` binding is **not** inherited: it must be repeated
   under `previews.durable_objects.bindings`, or every request throws
   ("reading 'getByName'", error 1101). Read exceptions with the Workers
   observability API (`POST accounts/{id}/workers/observability/telemetry/query`,
   filter `$workers.scriptName`).
2. Checks first: `pnpm typecheck && pnpm lint && pnpm test`, then
   `pnpm --filter @hum/live deploy:dry`.
3. Deploy: `pnpm --filter @hum/live exec wrangler preview --name <phase-n>`.
   The URL is printed (`<name>-hum-live.<subdomain>.workers.dev`).
4. Smoke test: `curl -sS <url>/health`, `curl -sS <url>/snapshot | wc -c`,
   and a WebSocket connect from the web client.
5. A Preview has no data until something pushes to it. Once the push exists
   (Phase 2.3; neither the command nor the replay feeder is built yet), run
   `pnpm --filter @hum/ingest dev` locally with `INGEST_URL` set to the Preview's
   `/ingest` and the Preview's token, or point the replay feeder at it.
6. Clean up old Previews: `wrangler preview delete --name <old>`.

## Web app (apps/web)

On **Cloudflare Pages**, project `hum` (`hum-673.pages.dev`; SPEC §15 C2,
changed 2026-12-19 at Daniel's request). The production branch is `main`:
`--branch main` is a production deploy (see Production above).

1. Preview from anywhere: `node tools/publish-web.mjs <phase-n>` builds against
   `https://<phase-n>-hum-live.<subdomain>.workers.dev` (it looks the subdomain
   up) and publishes to `https://<phase-n>.hum-673.pages.dev`.
2. Or from Daniel's machine, which avoids the Worker-request cost below: build
   with `VITE_LIVE_URL` set, then from outside `workers/live` (Wrangler otherwise
   picks up that Worker's config):
   `wrangler pages deploy apps/web/dist --project-name hum --branch <phase-n>`.
3. The Worker's `previews.vars.ORIGINS` already allows `https://*.hum-673.pages.dev`.

⚠️ Wrangler ≥ 4.17x hands `pages project create` to Workers; the `hum` project
was created once with `--force` (plain Pages). Don't pass `--force` again.

## Worker secrets

The guard hook blocks Claude from writing any Worker secret, Previews included.
Daniel sets `INGEST_TOKEN` per Preview:
`pnpm --filter @hum/live exec wrangler preview secret put INGEST_TOKEN --name <phase-n>`
(any 64-hex value: `openssl rand -hex 32`). To feed that Preview from a cloud
session without the token entering the chat, he also saves the same value as
the environment's network secret for the Preview host (the credential form):
the proxy then injects it, and ingest runs here with a dummy `INGEST_TOKEN`.

## From a cloud session

The `hum` cloud environment holds a Cloudflare API token as a network secret
for `api.cloudflare.com`. Least privilege: a **custom** token with only
Account · Workers Scripts · Edit, on Daniel's account only, no zone or user
permissions, with an expiry (Wrangler then needs `CLOUDFLARE_ACCOUNT_ID`, since
it cannot list memberships). The Worker itself has no bindings beyond what the
SPEC lists (Phase 2.3: the `london` DO and the `INGEST_TOKEN` secret; R2 logging
runs on the OptiPlex with its own bucket-scoped token, not in the Worker).
Run Wrangler with a placeholder; the proxy replaces the header:

```sh
CLOUDFLARE_API_TOKEN=proxy-injected pnpm --filter @hum/live exec wrangler preview --name <phase-n>
```

⚠️ Found 2026-12-19: the proxy overwrites **every** `Authorization` header to
`api.cloudflare.com`, including the upload JWT that the Workers Assets upload
(`/workers/assets/upload`) needs, so any deploy that uploads assets fails with
401 from a cloud session. Stopgap used for `phase-1`: a preview-only Worker that
embeds `apps/web/dist` as Data modules (scratch script, not in the repo; 474 KiB
gz, under the 3 MB free limit). It costs Worker requests, unlike assets, so it
is for previews only. Real fix: Daniel runs the preview command locally, or
connects Workers Builds to the repo. If `wrangler whoami` fails, stop and ask
Daniel to run the preview command locally: give him the exact command.

Since Phase 2.3 the Worker has no assets, so `wrangler preview` works from a
cloud session as it is. Pages has the same upload-JWT problem
(`/pages/assets/check-missing` → `8000013`, even with zero assets). Workaround,
now `tools/publish-web.mjs`: one `_worker.js` that embeds `apps/web/dist` as
strings (≈ 0.7 MB gz), sent straight to
`POST /accounts/:id/pages/projects/hum/deployments` as multipart
(`manifest={}`, `branch`, commit hash, `_worker.js` file). Every page request
then runs a Worker and counts against the account's free 100k requests a day,
shared with Daniel's other Workers (≈ 7 per first visit, fewer on return
visits thanks to the immutable cache headers). Past the limit, Workers on the
account fail until 00:00 UTC. Proper fix, one dashboard step for Daniel:
connect the repo with Cloudflare's Git integration so Cloudflare builds and
serves the static files itself (free and unmetered).

The preview hosts (`<name>-hum-live.<subdomain>.workers.dev`, `<name>.hum-673.pages.dev`) need adding to
the environment's allowed hosts before a smoke test from the session. The repo
is public: keep the account id and workers.dev subdomain out of committed files.

## Report back

Send Daniel: the URL, the commit SHA, what to look at, and known issues, in
plain words (he is not technical).
