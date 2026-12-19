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
