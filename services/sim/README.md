# Synthetic London (`@hum/sim`)

A mesoscopic passenger simulator for Hum's research models (docs/MODELS.md §5). It moves
individual synthetic passengers over the real network file on scheduled or logged trains, and
writes two things:

- **`obs/`**: what the real world shows Hum (busyness index, train calls, coach loading), with
  noise;
- **`truth/`**: what it never shows (every train's load, platform queues, left-behind counts,
  whole journeys).

The Phase 7 models are fitted on `obs/` and scored against `truth/`.

**What a pass on the sim means.** It is a code and identifiability check (simulation-based
calibration), not evidence of real-world accuracy. The sim shares the model's network,
capacities and, until §5.3's calibration is done, its demand shapes. No model ships on sim
results alone (MODELS.md §0.4, review finding S2).

## Run

```sh
pnpm --filter @hum/sim sim -- --from 06:30 --to 10:00 --out runs/base
pnpm --filter @hum/sim sim -- --out runs/vic --disrupt victoria@08:00-08:30 --typical runs/base
```

| Option             | Default         | Meaning                                                                                                                                                                                     |
| ------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--from`, `--to`   | `06:30`–`10:00` | Window in which passengers enter (local time). Start 30 min early so trains are loaded by 07:00.                                                                                            |
| `--end`            | `--to` + 90 min | Hard stop. Passengers still travelling are `stranded`.                                                                                                                                      |
| `--seed`           | `1`             | One seed for demand, boarding and observation noise.                                                                                                                                        |
| `--trips`          | 1,500,000       | Gravity stand-in: trips entering 07:00–10:00 (❓, scaled from annual journeys).                                                                                                             |
| `--scale`          | 1               | Multiplies any demand model (misspecification runs).                                                                                                                                        |
| `--od <csv>`       | gravity         | OD by 15-min slot: `origin,destination,slot,trips` (station ids, `HH:MM`). The prior OD of MODELS.md §2.3 writes this.                                                                      |
| `--visits <jsonl>` | scheduled       | Trains from a logged day: `{"train","line","stops":[{"station","t"}]}`, `t` in seconds after local midnight.                                                                                |
| `--disrupt`        | none            | `line@HH:MM-HH:MM[:share]` removes that share of the line's trains calling in the window (1 = suspended). Repeatable. Scheduled trains only: logged days already contain their disruptions. |
| `--boarding`       | `random`        | Order among the people a train can take: `random` or `fifo`.                                                                                                                                |
| `--basis`          | `flow`          | Busyness index from gate flows (`flow`: entries + exits) or people waiting (`stock`). The real definition is unknown (MODELS.md §2.5).                                                      |
| `--typical <dir>`  | none            | Earlier run whose `truth/stations.csv` is the typical day: `obs/busyness.csv` then has a `ratio` column.                                                                                    |
| `--tph-scale`      | 1               | Multiplies every line's peak frequency.                                                                                                                                                     |
| `--network <file>` | committed file  | Network file.                                                                                                                                                                               |

## How it works

- **Network.** Day patterns from `apps/web/public/geo/network.v1.json`. A platform is (stop, line,
  direction); patterns without a direction take the one they share most segments with.
  Interchange complexes come from the stops' hub ids.
- **Trains.** `scheduledTrains`, a stand-in: each pattern repeats at its line's peak trains per
  hour (`src/params.ts`, ❓), scaled so the line's busiest section gets exactly that frequency,
  with run times from the network's `runS`. `readVisits` replaces it with a logged day once the
  log replay can write visits (7a). Capacity and coach count per line are ❓ placeholders.
- **Demand.** `DemandModel` gives expected trips per origin and a destination sampler per 15-min
  slot. Trips are Poisson per origin and slot, with entry seconds uniform in the slot.
  `GravityDemand` is a stand-in with no London data in it: station weight ∝ the capacity calling
  there, AM productions weighted to outer stations and attractions to central ones, and
  exp(−0.06 · minutes) deterrence on the router's cost. `OdCsvDemand` reads a real prior.
- **Routes.** `Router` is the seam for the Phase 6 router. `LeastTimeRouter`, the stand-in, uses
  Dijkstra over ride, wait and station nodes. Cost = access + half the platform's headway + ride
  time + (walk + half headway + 5 min) per change. A ride run is cut wherever no single pattern
  serves it, which gives changes like the Northern line's at Camden Town. There is one fixed route
  per OD pair, chosen on the undisrupted service: no route spread and no re-routing during a
  disruption yet.
- **Passengers** are individual rows in typed arrays. MODELS.md §5 first said cohorts, but at
  minute resolution almost every (OD, minute) cell holds a single trip, so cohorts saved nothing.
  Each passenger walks from the gate to the platform in 2 min, then joins the platform's queue.
- **Boarding.** A calling train first lets off riders whose leg ends there. Riders whose train
  ends short of their stop are put back on that platform. The train then takes queued people it
  serves (their leg's end is later in its calling list) up to `cap − load`, in random or FIFO
  order. Everyone else it could have taken is left behind and counted.
- **Interchanges.** Walk 2 min within a stop and 4 min between stops of one complex (❓ until
  TfL's interchange times are loaded); 30 s to wait on the same platform for a later train of
  the same line.
- **Time** steps by the second. Platform arrivals go in a bucket per second (a linked list
  through the passenger arrays, so no allocation); train calls are pre-sorted.

## Outputs

All times are seconds after local midnight.

| File                        | Rows                 | Columns                                                                                             |
| --------------------------- | -------------------- | --------------------------------------------------------------------------------------------------- |
| `obs/trains.csv`            | train call           | `train,line,station,t`, with t ± N(0, 10 s) (❓)                                                    |
| `obs/busyness.csv`          | station × 5-min bin  | `station,bin_start,index[,ratio]`: activity × lognormal(0.1) (❓)                                   |
| `obs/coach.csv`             | coach-line departure | `train,station,t,c1…cN`: % in 10-point bins, capped at 100, one bin off 10 % of the time (❓)       |
| `truth/stops.csv`           | train call           | `train,line,station,k,t,alighted,boarded,left_behind,load,cap,queue_before,queue_after`             |
| `truth/stations.csv`        | station × 5-min bin  | `station,bin_start,entries,exits,interchanges,occupancy` (mean people waiting, from minute samples) |
| `truth/journeys_sample.csv` | 1 % of passengers    | `origin,destination,enter,exit,legs,left_behind,wait` (`exit` −1 stranded, −2 no route)             |
| `run.json`                  | one                  | options, network hash, demand and train sources, summary statistics, timings, peak memory           |

## Performance

The profile came first; the result is that TypeScript on Node 22 is fast enough, so there is no
C++/Rust core. Measured in this repo's container (4 vCPU, Node 22), whole network, default
demand:

| Window                        | Trips  | Trains | Calls  | Time  | Peak RSS |
| ----------------------------- | ------ | ------ | ------ | ----- | -------- |
| 06:30–10:00 entries, to 11:30 | 1.65 M | 4,824  | 94,734 | 4.6 s | 362 MB   |

Against the target of under 5 min on the OptiPlex, that leaves room for about 60 runs inside the
budget, or ensembles. Where the time goes (V8 CPU profile, self time):

- boarding and alighting scans (`call`): 47 %;
- the per-second loop with minute occupancy samples (`simulate`): 21 %;
- routes (`build`, `tree`): 12 %;
- sampling destinations: 4 %;
- GC: 4 %.

## Stand-in output, uncalibrated

On the default stand-ins, 19.6 % of passengers are left behind at least once and 4.1 % of calls
leave full. That is plausible in shape (the Elizabeth, District and Bakerloo lines saturate
first), but too high overall and wrong in detail: the Victoria line never fills here.

Calibrating demand to NUMBAT link loads and entries/exits (MODELS.md §2.3), loading TfL's
interchange times and measured capacities, and matching demand noise to real busyness (review
finding S2) are the first 7a tasks. Until then, numbers from this sim say nothing about London.

## Tests

`pnpm --filter @hum/sim test` covers:

- the RNG (Poisson moments, alias frequencies);
- toy-network routes and changes;
- capacity binding with exact left-behind counts;
- FIFO order;
- mean wait = half the headway, and Little's law at the platform;
- stranding and conservation;
- OD CSV sampling and logged-visit reading;
- on the real network: known routes (Victoria end to end; Northern branches via Camden Town),
  reachability, determinism, a suspension, and the output files.
