# Hum

A calm, ambient live map of the trains moving across Greater London: every train a
soft dot gliding along the real track, on one dark map.

Hum is an independent project. It is not affiliated with or endorsed by any
transport operator.

- **Live app**: <https://hum-673.pages.dev>
- **Where things stand**: [PROGRESS.md](PROGRESS.md) (current phase, next step, open
  questions)
- **How it is designed**: [docs/SPEC.md](docs/SPEC.md)

## What you see

- **Every train as a dot.** Positions are estimated from live arrival predictions,
  refreshed every 30 seconds, and the dots glide between updates along track
  geometry from OpenStreetMap. A train can be a little ahead of or behind where it
  really is.
- **Trams from the timetable**, as softer dots: live tram predictions are not
  published.
- **Lines**: hide and show lines. The address in the browser keeps the view and the
  lines chosen, so a link opens the same map for someone else.
- **Long gaps glow warm**: where the wait since the last train is well above what
  the timetable plans, the line glows amber, then orange, then red. Tube and DLR,
  whose timetables are published. It can be turned off under Lines.
- **Tap a train** to see where it is going, where it is now, its next stops with
  platforms and minutes, and how close the trains in front and behind are. Trams
  show their timetable.
- **Map or diagram**: one button switches between the real map and a schematic with
  straight lines and evenly spaced stations, with the same live trains. The diagram is
  Hum's own, computed from the network data; it is not to scale.
- **Search**: find a station by name, small typing mistakes forgiven; the map flies
  there and opens its times. "/" opens it from a keyboard.
- **Station times**: zoom in and tap a station for its next trains, per line and
  platform, from the same live predictions (no extra request to the data
  provider). Tram stops list the next trams from the timetable. Tube and
  Elizabeth line stations also say how busy they are now and how busy they
  usually are at that time (an estimate about ten minutes old, checked every
  ten minutes for all of them at once, not per visitor).
- **One station, one name**: where a station has several stops (Liverpool Street
  has the Tube, the Elizabeth line and the main line station), the map shows one
  name and joins the stops with a soft line, and tapping any of them opens one
  sheet with every line there. Farringdon's Elizabeth line platforms reach
  Barbican and Liverpool Street's reach Moorgate, so those sheets list the
  Elizabeth line too.
- **About**: what the map shows, and the data credits.
- **Installable**: add it to a phone's home screen or a desktop as an app.
- Quiet status lines when it matters: the feed is paused, nothing is running
  overnight, or the map was updated and needs a reload.

## How it works

```mermaid
flowchart LR
  API["Transport data API<br/>arrival predictions"] -->|"one request per line,<br/>constant whatever the audience"| DO
  subgraph CF["Cloudflare, free plan"]
    DO["Durable Object 'london'<br/>poll · position engine · gap heat"]
    Pages["Pages<br/>the web app"]
  end
  DO -->|"snapshot, then a delta<br/>every 30 s (WebSocket)"| Web["Browser<br/>MapLibre + deck.gl"]
  Pages --> Web
```

- A **Durable Object** polls the arrivals feed itself, a few lines per alarm so
  that each run stays inside the free plan's 10 ms of CPU, and merges them every
  30 seconds into one snapshot and delta (SPEC §4.4).
- The **position engine** (`packages/engine`) is pure TypeScript: it groups
  predictions into trips, places each train on a segment of the network, follows
  it from poll to poll, and records when it reaches each station (SPEC §5).
- **Gap heat** compares the time since the last train on each stretch with the
  published timetable's trains per hour, scaled by how much of each line's plan
  was actually seen in the last hour, so a line running a reduced service, or
  only partly visible in the data, does not glow from end to end. Stretches the
  live data never shows (trains just leaving some end stations are listed only
  a stop or two later) stay dark rather than glowing all day (SPEC §5.8).
- The **web app** (`apps/web`) draws the map with MapLibre and the trains with
  deck.gl, and keeps itself up to date over one WebSocket. Browsers never call
  the transport APIs: the upstream load does not grow with the audience.
- Static data (network, tram timetable, headways) is built ahead of time by
  `packages/geo` and committed under `apps/web/public/geo/`.
- A home-server service (`services/ingest`) logs the raw feeds for research and
  is the planned home of the National Rail feeds (SPEC §3, §14).

Cost: Cloudflare's free plan plus a home server; nothing paid (SPEC §10).

## Repository

| Path              | What it is                                                                       |
| ----------------- | -------------------------------------------------------------------------------- |
| `apps/web`        | The web app: Vite, MapLibre, deck.gl; no UI framework                            |
| `workers/live`    | Worker and Durable Object `london`: polling, snapshot, WebSocket fan-out, health |
| `packages/engine` | Pure position logic, no I/O; `now` is always passed in                           |
| `packages/geo`    | Build scripts for the network, tram and headway files in `apps/web/public/geo/`  |
| `services/ingest` | Home-server logger and engine (Docker); see its README                           |
| `services/sim`    | Simulator for the research models (docs/MODELS.md)                               |
| `tools/`          | Repository tooling: web publishing, icon rendering, and tests for both           |
| `docs/`           | SPEC (design), RESEARCH (algorithms), MODELS (research models), ROUTING          |

## Getting started

Requires Node 22.19 or later and pnpm 10 (`corepack enable` picks the version in
`package.json`).

```sh
pnpm install
pnpm check          # typecheck, lint, format check and every test: run before each PR
```

Other commands:

```sh
pnpm typecheck | pnpm lint | pnpm test | pnpm format
pnpm --filter @hum/<package> test    # engine, geo, web, live, ingest, sim
pnpm --filter @hum/web dev           # the web app on a local Vite server
pnpm --filter @hum/live dev          # the Worker locally (wrangler dev)
pnpm --filter @hum/live deploy:dry   # bundle the Worker without deploying
```

The web app connects to the live Worker named by `VITE_LIVE_URL` at build time, or
to its own origin when that is unset. The local Worker reads its settings from
`workers/live/.dev.vars`, which is never committed (copy `.dev.vars.example`).

### Rebuilding the static data

The files in `apps/web/public/geo/` are committed; rebuild them only when the
network or timetables change. Each `fetch:` script saves raw responses under
`fixtures/raw/` (not committed); each `build:` script writes the file and prints a
short report. An optional `TFL_APP_KEY` in the environment speeds up fetching.

```sh
pnpm --filter @hum/geo fetch:tfl                  # stop order of every line
pnpm --filter @hum/geo fetch:osm                  # track geometry (one Overpass query)
pnpm --filter @hum/geo build:tfl                  # network.v1.json, from both
pnpm --filter @hum/geo fetch:tram && pnpm --filter @hum/geo build:tram          # trams.v1.json
pnpm --filter @hum/geo fetch:headways && pnpm --filter @hum/geo build:headways  # headways.v1.json
```

`apps/web/public/geo/NOTICE.md` describes each file, its sources and licence.

## Conventions

- TypeScript strict everywhere, ES modules, no enums or namespaces; workspace
  libraries export their source (no build step).
- Tests use Vitest. The engine is written test-first against recorded, trimmed
  feed data (`packages/engine/test/fixtures/`).
- Small conventional commits (`feat(engine): …`, `fix(web): …`), one branch per
  phase, a pull request at the end of each.
- Secrets live only in `.dev.vars`, Wrangler secrets and `services/ingest/.env`;
  they are never committed or logged.
- Design changes to the engine or the Durable Object go into docs/SPEC.md first.

## Deploying

Production is the Worker `hum-live` and the Pages project `hum`. **Every merge to
`main` deploys itself**: once CI passes, `.github/workflows/deploy.yml` runs the
same two commands that can also be run by hand, after `pnpm check`, from a
committed tree:

```sh
pnpm --filter @hum/live deploy:prod
pnpm --filter @hum/web publish:prod
```

The workflow needs one repository secret, `CLOUDFLARE_API_TOKEN`, set once by the
owner:

1. Cloudflare dashboard → My Profile → API Tokens → Create Token → Custom token.
   Permissions: Account · Workers Scripts · Edit, and Account · Cloudflare Pages ·
   Edit. Account resources: your account. Create it and copy it.
2. GitHub → this repository → Settings → Secrets and variables → Actions → New
   repository secret. Name `CLOUDFLARE_API_TOKEN`, value the token.

Without it the workflow deploys nothing and says why. To deploy again without a
merge: Actions → Deploy → Run workflow. Other secrets (`TFL_APP_KEY` on the
Worker), custom domains and project settings are set by the owner in the
Cloudflare dashboard. The Worker polls TfL itself in production, so Previews do
not (one poll loop per account); see `.claude/skills/deploy/SKILL.md`.

## Licence

The code is under the [MIT License](LICENSE). It does not cover the data files in
`apps/web/public/geo/`: `network.v1.json` and `diagram.v1.json` are under the Open
Database License 1.0, and the timetable files keep their source's terms
([NOTICE.md](apps/web/public/geo/NOTICE.md)). The recorded feed samples used in tests
are also the source's data.

## Data and credits

- Powered by TfL Open Data.
- Contains public sector information licensed under the Open Government Licence
  v3.0.
- © OpenStreetMap contributors. `network.v1.json` contains track geometry derived
  from OpenStreetMap and is published under the Open Database License 1.0.
- Map tiles: OpenFreeMap © OpenMapTiles Data from OpenStreetMap.

Line names and the lines' colours are shown as plain text and colour only; Hum
uses no operator names, roundels or logos as its own.
