---
name: deploy
description: Preview deploy steps for Hum on Cloudflare (Worker Previews for workers/live, plus the web app), and which steps need Daniel. Use at the Phase 2+ checkpoints when asked for a preview URL, or when touching wrangler config.
---

# Deploying Hum previews

Claude deploys **previews only**. Production (`wrangler deploy` without
`--dry-run`, `wrangler versions deploy`, Pages to `main`) is Daniel's: the
guard hook and settings deny list block it.

## What needs Daniel (ask once, then note it in PROGRESS.md)

| Need                             | Who                                                                                                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare account               | Daniel. **Free plan only** (docs/SPEC.md §10, Q1): never enable a paid plan or paid add-on                                                               |
| Wrangler login on his machine    | Daniel: `npx wrangler login`                                                                                                                             |
| Secrets for a Preview            | Daniel: `npx wrangler preview base-config secret put INGEST_TOKEN` (all new Previews) or `npx wrangler preview secret put INGEST_TOKEN --name <preview>` |
| Production secrets               | Daniel: `npx wrangler secret put INGEST_TOKEN` (the Worker calls no upstream API, so it holds no TfL or NR key)                                          |
| Production deploy, custom domain | Daniel                                                                                                                                                   |
| Local secrets for `wrangler dev` | Daniel copies `workers/live/.dev.vars.example` to `.dev.vars` and fills it in                                                                            |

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
5. A Preview has no data until something pushes to it. Once the push exists
   (Phase 2.3; neither the command nor the replay feeder is built yet), run
   `pnpm --filter @hum/ingest dev` locally with `INGEST_URL` set to the Preview's
   `/ingest` and the Preview's token, or point the replay feeder at it.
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

The preview hosts (`<name>-hum-live.<subdomain>.workers.dev`) need adding to
the environment's allowed hosts before a smoke test from the session. The repo
is public: keep the account id and workers.dev subdomain out of committed files.

## Report back

Send Daniel: the preview URL, the commit SHA, what to look at, and known issues.
