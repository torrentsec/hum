# Hum: prediction research notes

Methods we may use to improve positions, arrival times, ranges and alerts. Each
entry: what it is, how we adapt it, how we evaluate it, status. Data and logging:
docs/SPEC.md §14. Rules (SPEC §14.4): pure code in `packages/engine`, behind a
feature flag, live only after beating the baseline on the replay harness.

References are cited from memory and were not fetched (paywalled ones
deliberately). Check the DOI or arXiv id before quoting any detail.

## 0. Baseline and evaluation

**Baseline** = the SPEC §5 engine: TfL `expectedArrival`, smoothed (α = 0.5),
monotonic forward progress, scheduled or fallback `runS`.

**Replay harness** (Phase 2b, `pnpm replay --from --to --algo <name>`): streams the
R2 logs (or the OptiPlex's local copy) through an algorithm exactly as ingest would, with
`now` taken from the log. Offline only. Output: a markdown + JSON report under
`reports/replay/` (gitignored), run through the `test-runner` agent.

Metrics, per line and overall:

| Metric                   | Definition                                                                                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Arrival MAE / p90        | predicted vs observed arrival at the next station; observed = first tick the train is "At Platform" / "At X" at N, or N drops off its list (interpolated between ticks) |
| Error by horizon         | the same, bucketed by horizon (0–1, 1–2, 2–5, 5–10, 10–20 min), from the full 5-min frames                                                                              |
| Backward moves / train-h | displayed position steps that would go backwards before the monotonic clamp                                                                                             |
| Jump size                | p50 / p95 of position correction per tick (metres)                                                                                                                      |
| Coverage                 | share of trains with a position (and, for 3.3, share of observed arrivals inside the range)                                                                             |

Data notes: the holiday period (24 Dec – 2 Jan) is atypical and excluded from
fitting and from headline numbers. The first normal weekday is Monday 4 January 2027. ✅ Absolute ETAs jitter by p10 −25 s / p90 +37 s between refreshes
(2026-12-19), which is the noise these methods have to beat.

## 3.1 Learned segment run times

- **What**: empirical run and dwell distributions per directed segment × day type
  (Mon, Tue–Thu, Fri, Sat, Sun/bank holiday) × 15-min slot: `count, median, p10,
p90`.
- **Adaptation**: from the logs, a segment traversal is the time between the
  arrival at P and the arrival at N for the same trip (arrivals as defined above,
  including interpolated skipped stations); dwell = "At X" span. Nightly job in
  `services/analytics` on the OptiPlex writes `segment-stats.json` next to the logs;
  ingest loads it at start and daily. Cells with `count < 20` fall back to the slot's day
  type, then to the scheduled `runS`.
- **Evaluate**: replay with learned `runS` vs scheduled `runS`: jump size and
  backward moves must drop, arrival MAE must not rise.
- **Status**: designed. Earliest start: about 2 normal weeks of logs (≈ 18 Jan 2027)
  for weekday daytime cells; weekend and early-morning cells fill over ≈ 4 weeks.

## 3.2 Kalman filter for position and speed

- **Reference**: F. W. Cathey and D. J. Dailey, "A prescription for transit
  arrival/departure prediction using automatic vehicle location data",
  _Transportation Research Part C_ 11(3–4), 2003. TheTransitClock (open source,
  formerly Transitime) uses Kalman-filtered travel times in production.
- **Adaptation**: per trip, state `[s, v]` along the pattern (metres, m/s) with two
  modes, RUNNING and DWELLING. Measurement from each prediction: the implied
  position `s_N − v·remaining`, with noise from the measured ETA jitter.
  Constraints: `s` never decreases (project the update onto `s ≥ s_prev`); a parsed
  `currentLocation` (SPEC §5.9) snaps `s` to that segment or, if far off,
  re-initialises the filter; "At X" switches to DWELLING. Output `s, v, σ`. The
  wire stays the same: `eta` = remaining distance ÷ `v`, so the client animates at
  the filtered speed.
- **Evaluate**: must beat the baseline on **both** arrival MAE and backward
  moves per train-hour on ≥ 2 weeks of replay; ships otherwise never.
- **Status**: designed. Earliest start: harness + 1 normal week (≈ 11 Jan 2027);
  earliest ship decision ≈ 25 Jan 2027.

## 3.3 Split conformal arrival ranges

- **References**: V. Vovk, A. Gammerman, G. Shafer, _Algorithmic Learning in a
  Random World_, Springer 2005; J. Lei, M. G'Sell, A. Rinaldo, R. J. Tibshirani,
  L. Wasserman, "Distribution-free predictive inference for regression", _JASA_
  113(523), 2018; A. N. Angelopoulos and S. Bates, "A gentle introduction to
  conformal prediction and distribution-free uncertainty quantification",
  arXiv:2107.07511.
- **Adaptation**: calibration set = last 7 normal days of (predicted, observed)
  arrivals, stratified by mode × horizon bucket (and line where data allows).
  Nonconformity = signed error; the 10th and 90th percentile residuals give an
  80 % interval around the point prediction, shown as "3–5 min" in the station
  panel. Recalibrated nightly.
- **Evaluate**: empirical coverage on the following week within **80 % ± 3 %** per
  stratum, with the median interval width reported.
- **Status**: designed. Earliest start ≈ 18 Jan 2027 (1 week calibration + 1 week
  test).

## 3.4 Bayesian online changepoint detection (BOCPD) for disruptions

- **Reference**: R. P. Adams and D. J. C. MacKay, "Bayesian online changepoint
  detection", arXiv:0710.3742, 2007.
- **Adaptation**: signal per line × direction × branch = log gap ratio
  (`log(gap / expected headway)`, SPEC §5.8) at each arrival. Normal-Gamma prior,
  constant hazard (start at 1/200 arrivals), run-length pruning (drop run lengths
  with probability < 1e-4, cap at 500). Alert rule: P(changepoint) > threshold for
  2 consecutive updates **and** gap ratio > 1.5. UI copy: "Unusual gaps between
  trains", never a cause.
- **Evaluate**: against logged line-status changes (severity < 10) as ground truth
  with a ±10 min window: precision, recall, lead time. **Off by default** until
  precision ≥ 0.8 on 2 weeks of replay.
- **Status**: designed; scheduled with Phase 4. Earliest evaluation ≈ 18 Jan 2027.

## 3.5 National Rail delay prediction

- **References**: F. Corman and P. Kecman, "Stochastic prediction of train delays
  in real-time using Bayesian networks", _Transportation Research Part C_ 95, 2018;
  P. Kecman and R. M. P. Goverde, "Predictive modelling of running and dwell times
  in railway traffic", _Public Transport_ 7(3), 2015, and "Online data-driven
  adaptive prediction of train event times", _IEEE Trans. ITS_ 16(1), 2015.
- **v1** (empirical conditional model): for each (service pattern, timing point),
  the distribution of delay at the next points given the current delay bucket and
  time of day, from logged TRUST; output p10 / median / p90 of delay ahead.
- **v2** (Bayesian network): only after a design note here, if v1's p90 misses
  coverage or the network structure clearly helps.
- **Evaluate**: MAE and p10–p90 coverage of delay at the next 3 timing points vs
  "current delay persists".
- **Status**: after Phase 3 plus 4 weeks of TRUST logs (≈ mid/late February 2027).

## 3.6 Crowding nowcast

- **Adaptation**: estimated loading = NUMBAT typical level (SPEC §13.1) × today's
  live / typical ratio for the stations along the segment (SPEC §13.2). Labelled
  "estimated", never live.
- **Evaluate**: rank correlation against Darwin `formationLoading` where the Darwin
  join is reliable (SPEC §13.4), per segment and slot.
- **Status**: Phase 4, after B1, B2 and B4; ≈ 2 weeks of `crowd` logs needed
  (earliest ≈ March 2027). Logging `crowd` from Phase 2 would bring this forward.
  This is baseline B2 of the Phase 7 loading model (MODELS.md §2.2), where it gains a
  capacity cap (B2c); `crowd` logging is now a Phase 7a prerequisite (MODELS §0.5).

## 3.7 Graph neural networks (out of scope)

Spatio-temporal GNNs (e.g. graph convolution over the rail network for delay
propagation; Heglund et al., IEEE ITSC 2020, as recalled) need far more history
and compute than this project has, and need GPUs to train in reasonable time. Not
planned. Revisit only if 3.2 and 3.5 plateau and a year of logs exists.

## Status summary

| Method          | Phase | Earliest start (data-limited)              | Ships when                                   |
| --------------- | ----- | ------------------------------------------ | -------------------------------------------- |
| Replay harness  | 2b    | logs + 3 days; ≈ 7 Jan 2027 on normal days | –                                            |
| 3.1 run times   | 2b    | ≈ 18 Jan 2027                              | lower jump size, MAE not worse               |
| 3.2 Kalman      | 2b    | ≈ 11 Jan 2027                              | beats baseline on MAE **and** backward moves |
| 3.3 conformal   | 2b    | ≈ 18 Jan 2027                              | coverage 80 % ± 3 %                          |
| 3.4 BOCPD       | 4     | ≈ 18 Jan 2027 (evaluation)                 | precision ≥ 0.8 on 2 weeks                   |
| 3.5 NR delay v1 | 3+    | Phase 3 + 4 weeks                          | beats "delay persists"                       |
| 3.6 crowding    | 4     | Phase 4 + 2 weeks                          | rank correlation with Darwin                 |
| 3.7 GNN         | –     | out of scope                               | –                                            |
| M1 duration     | 7b    | ≈ 3 months of status logs; late March 2027 | beats B1 and B2 on replay (MODELS §1.8)      |
| M2 loading      | 7c    | `crowd` logs + Darwin ingest; mid 2027     | beats B2c (and B3) on held-out lines         |
| M3 platforms    | 7d    | after M2; stop-point logs                  | beats B3 on closures and Darwin top bins     |
| M4 routing      | 7e    | after Phase 6 and M2                       | measured saving on Darwin legs vs Phase 6    |

Dates assume the interim logger runs from 21 December 2026 (Q8, SPEC §14.1), which
gives three normal weekdays (21–23 Dec) before the holiday period; each date slips
day for day if logging starts later.

## R. Routing references (Phase 6, docs/ROUTING.md)

Cited from memory like the rest of this file. Check the DOI or arXiv id before
quoting detail.

- **RAPTOR / McRAPTOR**: D. Delling, T. Pajor, R. F. Werneck, "Round-Based Public
  Transit Routing", ALENEX 2012; journal version in _Transportation Science_ 49(3), 2015. Used in 6b (ROUTING §3.1).
- **Restricted / fuzzy Pareto sets**: D. Delling, J. Dibbelt, T. Pajor, D. Wagner,
  R. F. Werneck, "Computing Multimodal Journeys in Practice", SEA 2013. The source
  of the slack bound and ε-dominance (ROUTING §3.1).
- **Connection Scan Algorithm**: J. Dibbelt, T. Pajor, B. Strasser, D. Wagner,
  "Connection Scan Algorithm", arXiv:1703.05997 (2017); first published as
  "Intriguingly Simple and Fast Transit Routing", SEA 2013.
- **Plan B / minimum expected arrival time (MEAT)**: J. Dibbelt, B. Strasser,
  D. Wagner, "Delay-Robust Journeys in Timetable Networks with Minimum Expected
  Arrival Time", ATMOS 2014. Used in 6c (ROUTING §3.2).
- **ULTRA**: M. Baum, V. Buchhold, J. Sauer, D. Wagner, T. Zündorf, "UnLimited
  TRAnsfers for Multi-Modal Route Planning: An Efficient Solution", ESA 2019,
  arXiv:1906.04832. Code: kit-algo/ULTRA, MIT (repository page checked
  2026-12-19). Evaluated in 6d (ROUTING §2.2).
- **Trip-Based routing** (performance fallback): S. Witt, "Trip-Based Public
  Transit Routing", ESA 2015, arXiv:1504.07149.
- **Survey**: H. Bast, D. Delling, A. Goldberg, M. Müller-Hannemann, T. Pajor,
  P. Sanders, D. Wagner, R. F. Werneck, "Route Planning in Transportation
  Networks", arXiv:1504.05140.
- **Waiting time under irregular headways**: a passenger arriving at random waits
  E[H²] / 2E[H] (renewal theory, the inspection paradox). Classic transit
  treatment: E. E. Osuna and G. F. Newell, "Control strategies for an idealized
  public transportation system", _Transportation Science_ 6(1), 1972.
- **Calibration**: G. W. Brier, "Verification of forecasts expressed in terms of
  probability", _Monthly Weather Review_ 78(1), 1950 (Brier score; reliability
  diagrams). Journey arrival ranges reuse the split conformal method of 3.3.

Routing has its own ship rule (ROUTING §4.3): reliability % shown only when
calibrated within ± 5 points in every bucket with ≥ 200 samples.

## M. Phase 7 model references (docs/MODELS.md)

Cited from memory like the rest of this file; volumes, titles and author lists
marked ❓ are the least certain. Check the DOI or arXiv id before quoting detail.
One line each: citation, what we adapt, status (as of the reviewed design).

**M1, disruption duration**

- D. Rizopoulos et al., dynamic predictions from joint longitudinal–survival models, arXiv:1306.6479 ❓ title — the dynamic-prediction integral over random effects (MODELS §1.5) — **dropped** for the 3-month horizon; revisit with a year of logs.
- D. Rizopoulos, "The R package JMbayes for fitting joint models for longitudinal and time-to-event data using MCMC", _J. Stat. Softw._ 72(7), 2016, arXiv:1404.7625 — reference implementation for the same — **dropped** with it.
- H. C. van Houwelingen, "Dynamic prediction by landmarking in event history analysis", _Scand. J. Stat._ 34(1), 2007 — the landmark super-model with smooth landmark effects (§1.5) — **comparator** to the main model.
- E. J. Candès, L. Lei, Z. Ren, "Conformalized survival analysis", _JRSS-B_ 85(1), 2023 — censored conformal lower bounds; the reason our upper bounds rely on administrative censoring instead (§1.6) — **reference**.
- M. Sesia, V. Svetnik, "Doubly robust conformalized survival analysis with right-censored data", arXiv:2412.09729 — doubly robust lower bound if non-administrative censoring matters (§1.6) — **fallback**.
- Y. Romano, E. Patterson, E. J. Candès, "Conformalized quantile regression", NeurIPS 2019 — the single pooled CQR score for the 80 % range (§1.6) — **adopted**.
- H. Uno, T. Cai, M. J. Pencina, R. B. D'Agostino, L. J. Wei, "On the C-statistics for evaluating overall adequacy of risk prediction procedures with censored survival data", _Stat. Med._ 30(10), 2011 — time-dependent IPCW C-index (§1.8) — **adopted**.
- E. Graf, C. Schmoor, W. Sauerbrei, M. Schumacher, "Assessment and comparison of prognostic classification schemes for survival data", _Stat. Med._ 18(17–18), 1999 — IPCW integrated Brier score (§1.8) — **adopted**.
- J. G. Ibrahim, M.-H. Chen, "Power prior distributions for regression models", _Statistical Science_ 15(1), 2000 — discounted transfer of NR delay-attribution history (§1.10) — **adopted** for the NR variant.
- From Daniel's research doc (Hum's M1 notes; checked there, not here): Nam & Mannering 2000 (hazard-based incident duration, the AFT family); Louie et al. 2017 and Diab & Shalaby 2017 (Toronto subway delay durations); Zilko et al. 2016 and Ghaemi et al. 2018 (railway disruption length, Netherlands); Li, Pereira & Ben-Akiva 2018 (incident duration review); Ishwaran et al. 2008 (random survival forests); Lee et al. 2018 and 2019 (DeepHit, Dynamic-DeepHit) — survival family choice and the order "KM → AFT → richer model" — **background**; forests and deep models not planned at this data volume.

**M2 and M3, loading and left-behind**

- K. Ashok, M. E. Ben-Akiva, "Alternative approaches for real-time estimation and prediction of time-dependent origin–destination flows", _Transportation Science_ 34(1), 2000 — OD deviations from a prior as an autoregressive state (§2.4) — **adopted**, in reduced zonal form.
- H. J. van Zuylen, L. G. Willumsen, "The most likely trip matrix estimated from traffic counts", _Transportation Research B_ 14(3), 1980 — entropy-maximising prior OD from counts (§2.3) — **adopted**, as an ensemble because the problem is underdetermined.
- Y. Zhu, H. N. Koutsopoulos, N. H. M. Wilson, "A probabilistic passenger-to-train assignment model based on automated data", _Transportation Research B_ 104, 2017 — assignment of flows to trains with capacity and carry-over (§2.6), and validation on synthetic data (§5) — **adapted** to expected flows without taps.
- Y. Zhu, H. N. Koutsopoulos, N. H. M. Wilson, "Inferring left behind passengers in congested metro systems from automated data", _Transportation Research C_ 94, 2018 ❓ volume — left-behind as denied boardings (§3.3) — **adapted**: we infer nothing from taps, only simulate.
- Mu, Wang & Xiong, _Transportation Planning and Technology_ 48(1), 2025 ❓ title (left-behind passengers from automated data) — denied-boarding probabilities under random boarding (§3.3) — **adapted** as a mechanism, not an estimator.
- A. A. Emerick, A. C. Reynolds, "Ensemble smoother with multiple data assimilation", _Computers & Geosciences_ 55, 2013 — ES-MDA over a lag window (§2.7) — **adopted** after review (S4).
- G. Gaspari, S. E. Cohn, "Construction of correlation functions in two and three dimensions", _QJRMS_ 125(554), 1999 — localisation taper, here in zone space (§2.7) — **adopted**.
- S. Talts, M. Betancourt, D. Simpson, A. Vehtari, A. Gelman, "Validating Bayesian inference algorithms with simulation-based calibration", arXiv:1804.06788 — what the simulator can and cannot show (§0.4, §5) — **adopted** after review (S2).

**M4, crowding-aware routing**

- D. Hörcher, D. J. Graham, R. J. Anderson, "Crowding cost estimation with large scale smart card and vehicle location data", _Transportation Research B_ 95, 2017 — in-vehicle time multipliers by seated/standing and density (§4.2) — **adopted**, central scenario; figures to verify ❓.
- Post-pandemic London crowding valuation, _Transportation_ (2023), doi:10.1007/s11116-023-10420-1 ❓ authors — higher post-pandemic crowding aversion (§4.3) — **adopted** as the upper scenario.
- M. Wardman, G. Whelan, "Twenty years of rail crowding valuation studies: evidence and lessons from British experience", _Transport Reviews_ 31(3), 2011 — load-factor multipliers for National Rail legs (§4.2) — **adopted**.
- P. Bansal, D. Hörcher, D. J. Graham, "A dynamic choice model to estimate the user cost of crowding with large-scale transit data", _JRSS-A_ 185(2), 2022 — heterogeneity in crowding aversion, as a user-chosen κ (§4.4) — **inspiration only**: no classes estimated.
