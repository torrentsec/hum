# Hum: research models (Phase 7)

Design for four probabilistic models of London rail, and the simulator that tests them:

| Id  | Question                                                 | Sub-phase | Baselines it must beat                                                    |
| --- | -------------------------------------------------------- | --------- | ------------------------------------------------------------------------- |
| M1  | How long will this disruption last?                      | 7b        | B1 Kaplan–Meier per cause class; B2 log-logistic AFT (B2 must beat B1)    |
| M2  | How full is each train?                                  | 7c        | B1 NUMBAT typical; B2 gap- and busyness-adjusted; B2c the same with a cap |
| M3  | How crowded is the platform; can I board the next train? | 7d        | B1 Little's law; B2 capped deterministic queue; B3 gap-and-load rule      |
| M4  | Which journey is quietest, done properly?                | 7e        | Phase 6 "Quietest" on typical loads, and the same fed with B2c loads      |
| Sim | A synthetic London that knows the truth M2 and M3 can't  | 7a        | none: a code and identifiability check (§5, `services/sim`)               |

Status: **design, reviewed once** (§6). Models are built when Daniel says go (PROGRESS.md,
Phase 7). References: docs/RESEARCH.md §M. Rules shared by every model: §0.

Contents

- §0 Ground rules, data, logging prerequisites, architecture, evaluation protocol
- §1 M1 Disruption duration
- §2 M2 Train loading nowcast
- §3 M3 Platform crowding and left-behind risk
- §4 M4 Crowding-aware routing
- §5 Synthetic London (`services/sim`)
- §6 Review log: findings S1–S15 and what changed
- §7 What the data supports, and what is aspirational
- §8 Effort per sub-phase

## 0. Ground rules, data, architecture, evaluation

### 0.1 What we actually observe

The academic versions of M2 and M3 assume individual smart-card taps (automatic fare
collection, AFC: entry and exit station and time per card) joined to train tracking.
**Hum has no individual data and will never collect any.** It has aggregates, and some of them
are not logged yet (§0.5):

| Source                                   | Resolution                       | What it measures                                                                                         | What it does not, and logging state                                                                                                                           |
| ---------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live station busyness (SPEC §13.2)       | per station, every 5 min         | a percentage of a station baseline (❓ exact definition: flow or occupancy, lag, smoothing)              | direction, entries vs exits vs interchanges, absolute counts. Tube only. **Not logged yet** (§0.5)                                                            |
| TfL typical busyness curve (SPEC §13.2)  | per station, 15 min, by day type | the same index on a typical day                                                                          | anything about today. **Not versioned**: a replay would see a later, re-estimated curve (§0.5)                                                                |
| NUMBAT (SPEC §13.1)                      | 15 min, typical autumn day type  | modelled entries, exits, interchanges and link loads (counts; no 1–6 scale, Hum derives its own level)   | today; it is itself a model output, so its error is unknown to us. No National Rail link loads                                                                |
| Hum train positions and gaps (SPEC §5)   | per train, 30 s                  | where each train is, headways, dwell ("At X" spans), held trains                                         | loads; trains Hum could not place (≈ 6 % uncertain)                                                                                                           |
| Darwin coach loading (SPEC §13.4)        | per coach, per departure         | a loading percentage on some operators (Elizabeth line expected ❓)                                      | whether it is **measured** (load-weigh) or **forecast** from history ❓. **Not ingested yet** (Phase 4)                                                       |
| Line status (SPEC §14.1)                 | per line, every 2 min            | severity, free-text reason                                                                               | cause code, exact section, true recovery time. **Logged on change only, with no poll heartbeat; validity periods, category and `created` dropped** (§0.5, S1) |
| Stop-point disruptions                   | per station, on change           | messages such as "closed to avoid overcrowding" or "station closed": a real, rare crowding signal for M3 | anything quantitative. **Not logged yet** (§0.5, S12)                                                                                                         |
| Network Rail delay attribution (2015 on) | per incident                     | cause codes, delay minutes, locations                                                                    | London Underground; the status a passenger saw; it is not a status episode (§1.10)                                                                            |
| Hum's own logs (SPEC §14)                | 30 s                             | everything above that is logged, as it happened, replayable                                              | anything before 21 Dec 2026. `obs/` is deleted after 100 days by the R2 lifecycle rule (SPEC §14.3) unless exempted (§0.5)                                    |

Each model section says what it gives up for lack of AFC data.

### 0.2 Rules for every model

1. **Probabilistic outputs only.** Every number shown has an interval, and the copy says
   "estimated" or "typical", never "live count" or "real time". Where coverage has not been
   checked on independent real data, a label is shown instead of a number (§2.8, §3.4).
2. **Privacy.** No individual tracking, no device data, nothing about users except optional
   on-device preferences (M4's crowding sensitivity). All inputs are aggregates.
3. **Offline fitting** on the OptiPlex in Python (NumPyro/JAX or PyMC; scikit-survival,
   lifelines, statsmodels), in a new `services/models` folder with its own lockfile. **Online
   inference** in a new `services/nowcast` container on the OptiPlex. Nothing is fitted or
   inferred on Cloudflare (free plan: 10 ms CPU, SPEC §10).
4. **Ship rule.** A model goes live only behind a feature flag, only after beating its named
   baselines on **replay of logged days**, with a model card here. The simulator is a code and
   identifiability check and is **never sufficient on its own** (S2). Reports go to `reports/`
   (gitignored) via the `test-runner` agent.
5. **Split by time only; choose inside the fit weeks.** Train on earlier weeks, test on a later
   block. Every modelling choice (terms, priors, landmark set, taxonomy, model family) is made
   by **blocked cross-validation inside the fit weeks**; the test block is touched **once**,
   for the ship decision (S7). No random splits.
6. **Features as of prediction time.** Every feature, including the reason text and its cause
   class, is the version available at that moment (`as_of` joins in the replay harness, S7).
   Typical curves and NUMBAT tables are used in the version that was current that day.
7. **Local time.** Slots, day types and joins are in Europe/London local time. Clock changes,
   bank holidays, school holidays and strike days are flagged covariates or exclusions, and a
   test block containing one says so (Easter and BST both start on 28 Mar 2027, S8).

### 0.3 Architecture

```
services/nowcast (OptiPlex) ── every 60 s ──► services/ingest ── next push ──► DO "london"
  M1 hazards, M2/M3 smoother     local HTTP     envelope.overlays.nowcast      stores, fans out
```

A deliberate change from the brief (D5): nowcast results ride ingest's existing push
(`overlays`, SPEC §4.2) instead of a second POST to the Worker. Same data, no second secret, no
extra Worker requests against the free 100k/day. The DO stores the latest `nowcast` block with
its `ts`. If `now − ts > 3 min`, or the block is missing, the DO's `/snapshot` and hello carry
`nowcast: null`; the client falls back to typical (NUMBAT) values and **says so** ("Typical for
this time; live estimate unavailable").

Budget per block (gzipped): M1 ≈ 0.5 KB (lines with an active episode), M2 ≈ 2.5 KB (600 trains ×
3 quantiles as `Uint8` load factors × 100, base64), M3 ≈ 3 KB (≈ 1,200 platforms × 3 bytes).
Within the 40 KB push budget (SPEC §8).

### 0.4 Shared evaluation tools

- **Replay** (RESEARCH §0): logged days streamed through a model exactly as live, `now` from
  the log. The only evidence that counts for shipping (§0.2 rule 4).
- **Sim** (§5): for M2/M3. Truth is known. Used as **simulation-based calibration** (does the
  code recover parameters drawn from its own prior?) and as a **robustness** bench
  (misspecification the model does not share, §5). Passing says the code works, not that
  London behaves like the model (S2).
- **Scores**: proper scoring rules (CRPS, log score, Brier/IBS), interval coverage, calibration
  plots per stratum. Differences between a model and a baseline are tested on paired per-day
  scores with a **permutation test**, and intervals use a **week-block bootstrap** (a day-block
  bootstrap over ≈ 21 test days is anti-conservative, S15).

### 0.5 Logging prerequisites (first 7a task, before any model)

The review found that the logs as built cannot rebuild the models' own definitions (S1, S12,
S14). Every day without these is lost history, so they come first, and are time-critical
because the interim logger starts on 21 Dec 2026. They change the log format, so SPEC §14 is
updated first, as for any design change.

| Change                                                                                                                   | Why                                                                      | Size    |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ------- |
| A heartbeat row on **every** status poll: `["h", tickMs, httpStatus, ok]`                                                | failed polls look like "no change" today; censoring needs them (S1)      | ≈ 1 h   |
| Status rows keep `validityPeriods` (from, to, `isNow`), `created`, `disruption.category`, and a hash of the reason text  | planned vs unplanned, and the text as of each poll (S1, S7)              | ≈ 2 h   |
| Line state rule: the **worst** concurrent severity per line (documented in SPEC §14.1)                                   | a line can show several statuses at once (S1)                            | in spec |
| Poll live busyness (`crowd`) every 5 min, keyed on its `timeUtc`                                                         | M2's main measurement; RESEARCH 3.6 already asked for it (S14)           | ≈ 2 h   |
| Weekly snapshot of the typical busyness curves and NUMBAT tables, hashed, with the hash in each day's header             | replay must use the curve that was current, not a re-estimated one (S14) | ≈ 2 h   |
| Poll stop-point disruptions on change (station closures, "to avoid overcrowding")                                        | the only real crowding signal M3 has (S12)                               | ≈ 2 h   |
| Exempt `obs/status`, `obs/crowd` and the stop-point stream from the 100-day R2 lifecycle rule (≈ 0.02 GB/month together) | M1 needs more than 3 months; otherwise history is deleted (S1)           | Daniel  |

## 1. M1 Disruption duration (Phase 7b)

### 1.1 Events, states and censoring

Line state from `statusSeverity`, the **worst** severity among the line's concurrent statuses
(mapping ❓ to check against logged codes):

```latex
\mathcal{S} = \{G,\ \mathrm{Mi},\ \mathrm{Se},\ \mathrm{PS},\ \mathrm{S}\}
\quad G = \text{Good (10)},\ \mathrm{Mi} = \text{Minor (9)},\ \mathrm{Se} = \text{Severe / Reduced (6, 7)},
\ \mathrm{PS} = \text{Part suspended (3)},\ \mathrm{S} = \text{Suspended (2, 16)}
```

Planned closures (codes 4, 5, 11, 20, and any status whose validity period was **logged before
its onset**, which needs §0.5) are excluded and handled as a known schedule.

- **Unit of analysis**: a line, or a section of it when the reason text names one ("between A
  and B"; the parser of SPEC §5.9 is reused).
- **Episode**: from the first non-G real-time state to the return to G, merging returns to G
  shorter than 5 min (flicker).
- **Time is discrete**: status is polled every 2 min, so the natural unit is the 2-min interval.
  A short stay is interval-censored at that grid, which a discrete-time model handles directly
  (S9).
- **Censoring**: an episode running when the data ends, or cut by **two or more failed polls in
  a row** (from the heartbeat rows, §0.5), is right-censored at the last good poll. Never
  treated as cleared. §1.9 tests whether censoring is informative.
- **Label**: the observed return to G in Hum's logs. Never TfL's `toDate` (the end of a validity
  window, not a recovery time).

### 1.2 Baselines

**B1, conditional Kaplan–Meier** per cause class (per cause class × line where a cell has ≥ 30
episodes in the fit weeks). For an episode already `s` minutes old:

```latex
\hat S(t \mid s) = \frac{\hat S(s + t)}{\hat S(s)}, \qquad
\hat S(t) = \prod_{t_i \le t} \Bigl(1 - \frac{d_i}{n_i}\Bigr)
```

Median remaining time = the smallest `t` with `Ŝ(t | s) ≤ 0.5`; beyond the 120-min horizon it is
reported as "more than 2 h", not extrapolated.

**B2, log-logistic AFT** on episode duration `T`, covariates of §1.4 at onset:

```latex
\log T = \mu + x^\top \beta + \sigma \varepsilon, \quad \varepsilon \sim \mathrm{Logistic}(0, 1)
\;\Rightarrow\;
S(t \mid x) = \Bigl[1 + \bigl(t\, e^{-(\mu + x^\top\beta)}\bigr)^{1/\sigma}\Bigr]^{-1}
```

Conditioning on elapsed `s` as in B1. Maximum likelihood with censoring (lifelines); a random
line intercept only if blocked cross-validation inside the fit weeks prefers it (S7). **B2
replaces B1 as the comparator only if it beats B1** (S15).

### 1.3 Main model: discrete-time competing risks with partial pooling

The draft's continuous-time hierarchical semi-Markov model is replaced (S9): most episodes are
one Minor → Good stay, where episode time equals time in state, so its episode-clock and
hazard-shape terms were confounded; its closed-form likelihood also did not hold with
covariates updated each poll. The replacement handles time-varying covariates, interval
censoring and landmarks directly.

For episode `i` in 2-min interval `t`, in state `j = j_{it}`, the outcome is "stay" or one of
the exit types `c` allowed from `j`:

```latex
\mathcal C(\mathrm{Mi}) = \{\text{clear}, \text{escalate}\},\quad
\mathcal C(\mathrm{Se}) = \mathcal C(\mathrm{PS}) = \{\text{clear}, \text{improve}, \text{escalate}\},\quad
\mathcal C(\mathrm S) = \{\text{clear}, \text{improve}\}
\\
P(Y_{it} = c \mid \text{at risk}) =
  \frac{\exp \eta_{itc}}{1 + \sum_{c' \in \mathcal C(j)} \exp \eta_{itc'}},\qquad c \in \mathcal C(j)
\\
\eta_{itc} = \alpha_{jc} + f_c(u_{it}) + \gamma_c\, \log(1 + v_{it})
          + x_{it}^\top \beta_c + b^{\text{line}}_{\ell c} + b^{\text{cause}}_{k c}
```

- `u` = minutes in the current state, `f_c` a natural cubic spline (4 knots): the hazard shape.
- `v` = minutes **before** entering the current state (0 for a first stay): unlike total episode
  time, it is not collinear with `u`, so `γ` is learnt only from multi-state episodes, as it
  should be.
- The destination after improve or escalate: an ordinal logit over the reachable states.
- **Not included until a year of data** (S9): line × cause effects, month, weather. Cause enters
  as a pooled random effect; line likewise.

**Likelihood.** Person-period rows (≈ 2,000 episodes × ≈ 15 intervals ≈ 30k rows a quarter):

```latex
\mathcal L = \prod_i \prod_{t \le T_i} \prod_{c \in \{0\} \cup \mathcal C(j_{it})}
             P(Y_{it} = c)^{\mathbf 1\{y_{it} = c\}}
```

with `c = 0` "stay". Censored episodes simply stop contributing rows; landmark conditioning is
free (rows before the landmark are not used for prediction, only for fitting).

**Partial pooling and priors** (covariates standardised; non-centred):

```latex
b^{\text{line}}_{\ell c} \sim \mathcal N(0, \tau_{\text{line},c}^2),\quad
b^{\text{cause}}_{k c} \sim \mathcal N(0, \tau_{\text{cause},c}^2),\quad
\tau_{\cdot} \sim \text{Half-Normal}(0, 0.5)
\\
\beta, \gamma \sim \mathcal N(0, 0.5^2),\quad
\alpha_{jc} \sim \mathcal N\bigl(\mathrm{logit}(2/\bar d_{c}),\ 1\bigr)
```

`d̄_c` a prior mean stay in minutes per exit type (20 for clear). NUTS in NumPyro, 4 chains,
R̂ < 1.01, no divergences, effective sample size > 400 for every reported quantity. A penalised
maximum-likelihood fit (statsmodels) is the fast cross-check.

**Prior predictive check** (before any fit): simulate episodes from the priors with the real
covariate mix. Pass if the implied median episode lies between 5 and 90 min for ≥ 90 % of cause
classes, fewer than 1 % of episodes exceed 24 h, and the exit split is not degenerate.

**Predictions** by forward simulation of the discrete chain from the current state, `u` and
`v`, covariates held at their last value, 200 paths per posterior draw:

- `P(back to G by s + t)` for `t = 15, 30, 60, 120` min;
- the median remaining time, with its interval (§1.6);
- `P(escalation within 30 min)`: from a single pooled logistic model if fewer than ≈ 100
  escalations are logged (§1.9).

### 1.4 Covariates

All as of the prediction time:

- **Cause class** from the reason text **as it read at that poll** (later versions say things
  like "earlier signal failure", S7). Rules first (signal failure, train fault, customer
  incident, person on the track, fire alert, power, staff availability, engineering overrun,
  weather, other), then a sentence embedding from a small local model (a MiniLM-class model on
  the OptiPlex; no external API), reduced by PCA to 4–8 dimensions fitted on the fit weeks.
  The taxonomy is **frozen** before the test block. A text change is an event covariate.
- Line, affected section length (stations), signalling type (a hand table per line ❓), time of
  day (cyclic spline), day type, concurrent disruptions elsewhere (count).
- **Live markers** on the affected section, defined in every state (S10): `log(1 + min(gap
ratio, 10))` (current headway ÷ typical, capped), the number of trains running on the section
  (0 when suspended, which makes the gap ratio undefined), and a changepoint probability
  (RESEARCH 3.4).

### 1.5 Dynamic prediction

The discrete-time model is dynamic by construction: each poll updates its covariates and
markers. Its comparator is a **landmark super-model** at `s ∈ {0, 10, 20, 40, 60}` min: B2 fitted
to the residual time `T − s`, administratively censored at `s + 120`, with smooth landmark
effects `β(s) = β_0 + β_1 s/60 + β_2 (s/60)^2`. Stacked landmark rows reuse episodes, so its
uncertainty is **clustered by episode** (S10).

**Joint model dropped** for the 3-month horizon (S10). The draft's reason was wrong: joint
models do not need proportional hazards (AFT joint models exist, and NUTS can integrate by
quadrature). The real reasons are data volume and a comparison that would confound hazard shape
with method. Revisit with a year of logs, with the same hazard family on both sides.

**Endogeneity.** The markers are consequences of the disruption, not causes. Using them to
predict the future is valid; no output is worded as causal.

### 1.6 Calibrated ranges (conformal)

The draft built two one-sided bounds and claimed the upper one was conservative under
censoring. That was backwards: scores on `min(T, C)` give conservative **lower** bounds and
anti-conservative **upper** bounds, and the cited censored-conformal methods (Candès, Lei & Ren;
Sesia & Svetnik) target lower bounds (S8). The revision uses the structure of our censoring:

- Censoring here is almost all **administrative** (the `s + 120` horizon, the end of data) plus
  logging gaps. For an upper bound `q ≤ s + 120`, whether `T ≤ q` is observed for every episode
  not cut by a logging gap, so **plain split conformal is valid**. Episodes cut by gaps are
  excluded from calibration and counted (the informative-censoring check of §1.9).
- One **conformalized quantile regression** (CQR) score from the model's 10th and 90th
  percentiles, normalised by the predicted spread and **pooled across landmarks** with the
  landmark as a model input:

```latex
E_i = \max\Bigl(\frac{\hat q_{0.1}(x_i) - T_i}{\hat q_{0.9}(x_i) - \hat q_{0.1}(x_i)},\
                \frac{T_i - \hat q_{0.9}(x_i)}{\hat q_{0.9}(x_i) - \hat q_{0.1}(x_i)}\Bigr),\qquad
\hat Q = E_{(\lceil (n+1) 0.8 \rceil)}
```

giving `[q̂_0.1 − Q̂·w, q̂_0.9 + Q̂·w]` with `w` the spread, marginal coverage ≥ 80 % and at most
80 % + 1/(n+1). An upper end beyond the horizon is shown as "over 2 h".

- **Rolling recalibration** on the most recent 4 weeks, because exchangeability across seasons
  is doubtful. Coverage per landmark and cause group is a **diagnostic**, not a stratified
  guarantee: Mondrian strata would need ≈ 3,000 episode-landmarks, and a quarter holds a few
  hundred (S8).
- The doubly robust lower bound of Sesia & Svetnik stays the reference for a lower bound if
  non-administrative censoring turns out to matter.

### 1.7 Outputs and copy

- "Minor delays: likely back to normal 08:55–09:20 (80 % range)", "about 7 in 10 similar
  disruptions clear within 30 min". "Risk of suspension in the next 30 min: low / medium / high"
  from `P(escalate)` cut at 0.1 and 0.3 (labels: the least calibrated output).
- Nothing where the cause class has fewer than 30 past episodes: "not enough history yet".

### 1.8 Evaluation

Time-ordered blocks: fit weeks (with blocked cross-validation inside them for every choice),
then a test block touched once. Per landmark and per cause group:

- time-dependent concordance (Uno's IPCW C-index at 15/30/60/120 min);
- integrated Brier score with IPCW (Graf), against B1 and B2;
- calibration at each horizon (predicted vs observed `P(cleared by t)`, deciles);
- 80 % range coverage (≥ 80 %, and not above 83 %) and median width (share of ranges under
  30 min wide);
- `P(escalate)`: Brier score and reliability diagram.

Ship if the integrated Brier score beats the better of B1 and B2 at every landmark, with the
paired permutation test (by day) at 10 % and the week-block bootstrap interval excluding zero,
and coverage within target. Otherwise the better baseline ships.

### 1.9 Can the data support it? (checked in 7b's first week)

- **Volume.** TfL publishes no incident history, so everything comes from Hum's logs from
  21 Dec 2026. Expected ≈ 1,000–3,000 unplanned episodes a quarter across 20 lines (❓; counted
  after 4 weeks), so ≈ 600–1,800 in the fit weeks. Enough for B1, B2 and §1.3 as specified; not
  for line × cause effects, the joint model or stratified ranges (S9, S10, S8).
- **Escalations are rare.** Below ≈ 100 escalation exits, `P(escalate)` is one pooled logistic
  model.
- **Dependence.** Episodes on one day share causes (weather, power, staff). Intervals are by
  week block; residual within-day correlation is reported.
- **Informative censoring.** Compare the hazard just before logging gaps with the hazard
  elsewhere (needs the heartbeat, §0.5). If gaps cluster around disruptions (TfL API outages
  during incidents), the affected episodes are dropped and counted.

### 1.10 National Rail variant

NR has no line status like TfL's, so the target is defined in 7b from Darwin's disruption
messages (❓ which field marks an incident's start and end). Prior information from NR's
historic delay attribution (2015 on, via the Rail Data Marketplace) is a **different quantity**
(an attribution incident's end is not a passenger-facing episode), so it enters only through a
**power prior** on the cause-class hazard shapes with a discount `a_0 ∈ [0, 1]` estimated by
cross-validation, not the draft's arbitrary "widen × 2". The NR history used is **cut before
Hum's test block starts**, so the prior cannot contain test incidents (S11).

### 1.11 Failure modes

- Status lags operations: TfL may keep "Minor delays" after trains run normally. The model
  predicts the **status** change, which users see; markers help it anticipate the lag. Copy says
  "back to normal (as reported)".
- Reason text templates change; rules miss new wording. A weekly report tracks the "other"
  share; the taxonomy is revised only between test cycles, never inside one (S7).
- Long rare events (person on the track, major power failure) dominate errors; reported per
  class, with wide ranges by design.
- Network-wide events (strikes, weather) break per-line independence; strike days are flagged
  and excluded from training and from live predictions.

### 1.12 Model card (M1)

- **Intended use**: a calm, honest hint of how long a reported disruption may last, with a
  range, in the line sheet. Not for operational decisions.
- **Does not claim**: to know the cause, to know when trains actually recover, or to predict
  disruptions before they are reported.
- **Known biases**: trained on Hum's logging period only (seasons not yet seen are
  extrapolated); weighted to frequent causes; lines with few incidents get pooled, average
  behaviour; lines differ in status-reporting habits and the model learns those as if they
  were recovery behaviour.

## 2. M2 Train loading nowcast (Phase 7c)

### 2.1 What we give up without AFC, and the scope that follows

The academic method (Zhu, Koutsopoulos & Wilson 2017) assigns each tapped passenger to a train
using the entry and exit times on the card. Without taps we cannot assign individuals, cannot
observe today's OD matrix, and cannot see exits. What remains identifiable from our data:

1. **Supply effects** (gaps, held trains, short-forming): observed directly, and the largest
   source of train-to-train variation in load on a given day.
2. **Origin-side volume** at tube stations with live busyness, as a multiplier on typical.
3. **Absolute load** on the few trains with **measured** Darwin coach loading.

Destination choice, route choice, the split onto platforms and interchanges, and the split of
busyness into entries, exits and interchanges come from the prior OD (§2.3), not from today's
data. **Scope (S14)**: the demand filter runs on the tube (where busyness exists) and on lines
with measured Darwin loads. Every other mode gets B2c (§2.2), which needs no live demand data,
and says so.

### 2.2 Baselines

**B1 (the brief's baseline), NUMBAT typical.** For directed link `ℓ` and 15-min slot `k`:

```latex
\hat L^{B1}_{\ell k} = \frac{V_{\ell k}}{n_{\ell k}},\qquad
\mathrm{LF}^{B1}_{\ell k} = \hat L^{B1}_{\ell k} / C_{\text{line}}
```

with `V` the NUMBAT link load, `n` the NUMBAT train count in that slot, `C` the planning capacity
per line (SPEC §13.1, Q10).

**B2 (D1): headway- and busyness-adjusted NUMBAT.** For train `j` on link `ℓ`, with `h̄_j^w`
the boarding-weighted mean of its gaps at the upstream stations, `h̄_k` the typical gap,
`r/r̄` the live ÷ typical busyness ratio, and `w_i` the share of the train's typical load
boarded at `i` (from NUMBAT):

```latex
\hat L^{B2}_{j\ell} = \hat L^{B1}_{\ell k}\cdot \frac{\bar h_{j}^{w}}{\bar h_{k}}
\cdot \exp\Bigl(\sum_{i \in \mathrm{up}(j,\ell)} w_{i}\, \log\frac{r_{i t}}{\bar r_{i t}}\Bigr)
```

**B2c, the mechanism without the filter (S15).** B2's multipliers fed through the §2.6
recursion, so capacity caps loads and the people a full train leaves behind carry over to the
next one. B2 itself has neither, so on crowded lines it is easy to beat for the wrong reason.

**B3, on Darwin lines (S5).** B2c × the ratio of observed to B2c-expected load on the same
line's trains over the last 30 min. The honest "use the measurement directly" competitor.

M2 ships on a line only if it beats **B2c**, and B3 where Darwin exists.

### 2.3 Prior OD matrix, as an ensemble (offline, per day type and 15-min slot)

Entropy maximisation (Van Zuylen & Willumsen 1980) on NUMBAT. Unknowns `x_{od}` (flows `o → d`
in slot `k`, `k` dropped below), seed `q_{od}` from a gravity model on generalised cost `c_{od}`
(the Phase 6 router, or the simulator's stand-in router):

```latex
\min_{x \ge 0}\ \sum_{od} x_{od}\Bigl(\log\frac{x_{od}}{q_{od}} - 1\Bigr)
 + \frac{1}{2}\sum_{o}\frac{(\sum_d x_{od} - O_o)^2}{s_{O,o}^2}
 + \frac{1}{2}\sum_{d}\frac{(\sum_o x_{od} - D_d)^2}{s_{D,d}^2}
 + \frac{1}{2}\sum_{\ell}\frac{(\sum_{od} p^{\ell}_{od}\, x_{od} - V_\ell)^2}{s_{V,\ell}^2}
```

`O`, `D` NUMBAT entries and exits, `V` link loads, `p^ℓ_{od}` the share of `o → d` trips using
link `ℓ` (route choice fixed, so uncongested). Convex for fixed `p`; L-BFGS on the dual.
Interchange counts from NUMBAT check `p`; if they disagree by more than 20 % at major
interchanges, the router's change penalty is recalibrated first.

**The problem is underdetermined** (≈ 259k unknowns, ≈ 2k constraints per slot), so the seed and
the weights `s` decide most of `x̄`: destinations, alighting, the split onto platforms and the
interchange shares all echo the gravity seed (S6). The prior is therefore an **ensemble** of
≈ 20 solutions, varying the gravity exponent, the deterrence form, the weights `s_O, s_D, s_V`,
and NUMBAT perturbed by its rounding and an assumed 10 % model error ❓. Each filter member
draws its `x̄` from this ensemble, so the ranges carry the prior's uncertainty, not only the
state noise.

### 2.4 State-space model

Following Ashok & Ben-Akiva (2000): the state is the **deviation** of today's OD flows from the
prior, autoregressive in time. In log space and reduced:

```latex
\log x_{od,k} = \log \bar x^{(n)}_{od,k} + a_{o,k} + b_{d,k}
\\
a_k = A\,u_k + e^{a}_k,\quad b_k = B\,v_k + e^{b}_k,\qquad
u_k, v_k \in \mathbb R^{R}\ (R \approx 8\text{–}12),\ e_k \text{ station-level, small}
\\
s_{\tau+1} = \Phi_{1}\, s_\tau + w_\tau,\quad \Phi_1 = \Phi_{15}^{1/15},\quad w_\tau \sim \mathcal N(0, Q_1)
```

`x̄^(n)` the member's draw from the prior ensemble (§2.3). `A`, `B`: stations → ≈ 30 zones (by
borough and line corridor), then reduced to `R` factors by **PCA of real busyness ratios** from
the `crowd` logs, not of the simulator's own perturbations (S2). `Φ_15` diagonal (AR(1) per
component, `φ ≈ 0.9` per 15 min), applied per minute as `φ^{1/15}` with `Q_1` scaled to give the
same 15-min variance (S4). No OD interaction (§2.9). The state also carries a station bias `δ`
for busyness (§2.5).

### 2.5 Measurement models

**Busyness (revised, S3).** The draft divided by TfL's typical value, which measured deviations
from TfL's typical day while the state is a deviation from NUMBAT, and threw away what `r̄`
itself says. The revision:

```latex
\log r_{i,t} = \log c_i + \log A_{i,t}(x) + \delta_{i,t} + \epsilon_{i,t},\qquad
\delta_{i,t+1} = \psi\, \delta_{i,t} + \nu_{i,t},\quad \epsilon_{i,t} \sim \mathcal N(0, \sigma_r^2)
\\
A_{i,t}(x) = E_{i,t} + \kappa\, X_{i,t-\lambda} + \zeta\, I_{i,t} \quad\text{(flow)}
\qquad\text{or}\qquad
A_{i,t}(x) = \textstyle\sum_{p \in i} Q_{p,t} + \text{people walking} \quad\text{(stock)}
```

- `c_i`: the station's scale, fitted offline from `r̄` against NUMBAT-typical activity.
- `δ`: a slowly varying station bias in the filter state (AR(1)), so persistent station
  residuals are not treated as independent noise at every poll.
- `κ`, `ζ`, the lag `λ`: **global** or per station type, not per station (S3: per-station
  values are collinear).
- **Flow or stock is settled from data before fitting** (S3): logged busyness around long gaps
  and station closures that Hum observes. A stock index rises during a gap (people pile up),
  while a flow index dips. If it is a stock, the queue is part of `A` and the gap is counted
  **once**, through the queue: B2's separate gap multiplier is not stacked on top.
- `σ_r`, `ψ`, `Var(ν)` and `Q` are estimated from **filter innovations on replayed `crowd`
  logs**, not from the typical-curve regression (which measures between-station misfit, S3).
- Each 5-min busyness value is assimilated **once**, keyed on its `timeUtc`, not at every
  60-s step (S4).

**Darwin coach loading** (only where measured, not forecast; Phase 4 decides per operator). For
train `j` departing station `s`:

```latex
y^{D}_{js} = \frac{\sum_c \pi_{jsc}\, \mathrm{cap}_c}{\sum_c \mathrm{cap}_c}
           = \frac{L_{js}}{C_j} + \epsilon^D_{js},\qquad \epsilon^D \sim \mathcal N(0, \sigma_D^2),
\qquad \text{top bin: } P(y^D \ge 1) \text{ (censored)}
```

The published percentages are binned and capped, so the likelihood is **interval-censored** per
bin, and the top bin is censored above (S4): a Gaussian on capped values cannot learn excess
demand exactly where M3 needs it. `σ_D` and the capacity envelope are fitted on **fit-week
trains only** (S5).

**NUMBAT** enters only through the prior ensemble. It is **not** also a measurement: that would
count the same information twice (D2).

### 2.6 Assignment to trains (the mechanism that matters)

Adapted from Zhu, Koutsopoulos & Wilson's probabilistic passenger-to-train assignment, for
expected flows instead of individuals. Platform `p` (station, line, direction): arrivals at
rate `λ_p(t)` (entries routed to `p`, plus interchange inflow, §3.3). Train `j` departs at `t_j`
(observed by Hum), with load `L_j^{arr}`, alighting `D_j`, capacity `C_j`:

```latex
Q^{-}_{j} = Q^{+}_{j-1} + \int_{t_{j-1}}^{t_j} \lambda_p(t)\, dt
\qquad
R_j = C_j - (L^{arr}_j - D_j)
\qquad
B_j = \min(Q^{-}_j,\ R_j),\quad Q^{+}_j = Q^{-}_j - B_j
\\
L^{dep}_j = L^{arr}_j - D_j + B_j
```

`D_j` = boarders at earlier stations whose destination (or interchange) is here, carried along as
a composition vector by destination zone. A long gap raises `Q^-` and so the next train's load;
a full train leaves people behind (`Q^+ > 0`), which feeds M3.

### 2.7 Inference: an ensemble smoother over a lag window (revised, S4)

The draft's 60-s ensemble Kalman filter was not a Markov filter: queues, train compositions and
loads depend on the whole history of the state and were not in it, so members became
inconsistent after each update. The revision:

- **Ensemble smoother with multiple data assimilation** (ES-MDA, 4 iterations), every 60 s, over
  a **lag window** of the last 45 min (30–60 tested). The state updated is the window's
  initial condition (log-queues per platform and the train compositions at the window start)
  plus the demand deviations over the window. Each member **re-simulates** §2.6 across the
  window on the observed train movements, so loads and queues are always consistent with the
  member's demand. Cost: ≈ 150 members × 4 iterations × 45 network-minutes = 27,000
  minute-steps per update. The agent simulator would be far too slow for this (≈ 12.5 ms per
  network-minute, so ≈ 340 s per update); the smoother runs the **flow** recursion of §2.6
  instead (≈ 300 train calls per network-minute × ≈ 30-zone compositions ≈ 10⁴ operations), so
  ≈ 3·10⁸ operations per update, vectorised over members in JAX: seconds, not minutes ❓ (to
  profile in 7c; fewer members or a 30-min window if not).
- **Localisation in zone space** (Gaspari–Cohn on the distance between zone centroids), since
  network distance is undefined for global factors (S4). Multiplicative inflation tuned by
  innovation statistics on replayed logs, not on the sim.
- **Saturation**: the `min()` makes the gradient zero on full trains; the censored Darwin
  likelihood and the queue state are what let the smoother see excess demand. If rank
  histograms of the observations are badly non-uniform at saturation, a **particle smoother**
  over the reduced state replaces ES-MDA.

### 2.8 Outputs

Per train and segment: load factor `LF = L / C` (median, 10th–90th percentile), and standing
density

```latex
\rho_{js} = \frac{\max(0,\ L_{js} - \text{seats}_j)}{A^{\text{stand}}_j}\quad [\text{passengers}/\text{m}^2]
```

with seats and standing area per train type (a cited table in `packages/geo`; ❓ sources per
stock). `ρ` feeds M4. **Copy**: a label ("Estimated: busy") until 80 % coverage has been checked
on independent data (Darwin, whole lines held out, §2.10); only then a range ("likely 60–85 %
full", S6).

### 2.9 Identifiability, stated plainly

- Busyness (one number per station) cannot separate entries, exits and interchanges, nor origins
  from destinations at the same station. In the AM peak the prior does the separation; in the
  inter-peak it is genuinely ambiguous.
- No measurement informs destinations except Darwin loads on a few lines. Hence no OD
  interaction term in the state.
- The prior is underdetermined, so ranges must carry its uncertainty (§2.3) or they will
  under-cover in reality while looking calibrated on a sim centred on the same prior (S6).
- What the smoother can genuinely learn today: zonal origin volume multipliers on the tube, and
  (mechanically, no learning) the supply effect through the observed gaps.
- **B2c may capture most of the achievable gain.** M2 must show a gain over B2c larger than the
  test noise on real data, or it does not ship.

### 2.10 Evaluation

- **Sim, as SBC and robustness** (§5): recovery of parameters drawn from the prior; then
  misspecification the model does not share (S2): true OD away from the prior mean, other
  route choice, another busyness definition (stock vs flow, lag, smoothing), capacity ± 15 %,
  timed arrivals on low-frequency lines. CRPS and coverage of train loads by mode and load band;
  ablations (no busyness, no Darwin, no gaps).
- **Real data, the ship decision**: **whole lines held out** (S5). On evaluation days Darwin is
  switched off for the filter entirely, and the Elizabeth line stands in for a tube line with no
  load data: its published loads (only if measured) are compared with the predictions (CRPS,
  coverage). Holding out single trains, as drafted, measured interpolation between observed
  trains minutes apart.
- **Gain over B2c and B3**, paired by day, permutation test and week-block intervals.

### 2.11 Failure modes

- Busyness feed down or partial: the smoother falls back to prior plus gaps (B2c-like); flagged
  in `/health`.
- Special events (football, concerts): a pattern the factors cannot represent; the sim tests it.
  Mitigation later: an event calendar as a known input.
- Capacity table wrong for a stock: loads biased; Darwin envelopes check it where available.
- Engine positions wrong (uncertain trains): gaps wrong, so loads wrong. Uncertain trains get
  wider intervals (arrival time jittered across members).

### 2.12 Model card (M2)

- **Intended use**: an estimated fullness label (later a range) for tube trains and trains on
  measured-Darwin lines, and the input to M3 and M4.
- **Does not claim**: to count anyone, to know where people are going, or to be live measurement
  (except measured Darwin loads, labelled as such). On other modes it is a typical value
  adjusted for gaps, and says so.
- **Known biases**: inherits NUMBAT's typical-autumn-day bias (holidays, summer, post-pandemic
  office-day shifts) through the prior ensemble; stations without live busyness follow the
  prior; capacity is the planning figure, so "full" means planning-full, not crush.

## 3. M3 Platform crowding and left-behind risk (Phase 7d)

### 3.1 What we give up, and what we still see

Zhu, Koutsopoulos & Wilson and Mu, Wang & Xiong infer left-behind passengers from tap-in and
tap-out times. **We have no taps, so we observe no left-behind passenger, no queue and no
platform count.** The draft concluded that M3 has no real-world check at all (D4). The review
showed that is wrong (S12). There are weak but real signals:

- stop-point messages: "closed to avoid overcrowding", "station closed due to congestion"
  (to be logged, §0.5);
- **dwell extension**: Hum's "At X" spans lengthen when crowds slow boarding, measurable after
  long gaps;
- **measured Darwin departure loads at central Elizabeth line stations**: a departure in the top
  bin means people were probably left behind.

Without them, M3's `P(can't board)` would be set entirely by the assumed capacity spread, the
prior platform splits and the walking times. With them, it can at least be scored.

### 3.2 Baselines

**B1 (brief), Little's law without capacity.** For platform `p` with arrival rate `λ_p` and the
last departure at `t_0`:

```latex
\hat N^{B1}_p(t) = \lambda_p\,(t - t_0),\qquad
\mathbb E[W] = \frac{\mathbb E[H^2]}{2\,\mathbb E[H]}
```

**B2 (D3): capacity-capped deterministic queue.** §3.3 at typical (NUMBAT) values, no
uncertainty.

**B3 (S12): a rule.** "Busy, you may not board" when the current gap ratio exceeds 1.5 and the
typical load factor on the next departing link exceeds 0.8. If M3 cannot beat a two-threshold
rule, its machinery is not worth shipping.

### 3.3 Bulk-service queue, coupled to M2

The §2.6 recursion per platform inside the same smoother members, so queues and loads stay
consistent. Arrivals: entries routed to `p`, plus interchange inflow:

```latex
\lambda_p(t) = \lambda^{\text{entry}}_p(t)
  + \sum_{p'} \sigma_{p' \to p} \sum_{j' \text{ at } p'} D_{j'}\, f_{w,p'p}(t - t_{j'})
```

`σ` the interchange split (from the prior ensemble) and `f_w` the walking-time density between
platforms (Phase 6a change times, with a spread).

**Who boards.** Both rules run on the sim; the default is random boarding:

- FIFO: the first `R_j` in the queue board;
- **random boarding**: everyone waiting boards with probability `π_j = min(1, R_j / Q_j^-)`.

Under random boarding, a passenger arriving just after a departure fails to board the next `m`
trains with probability

```latex
P(\text{denied } m) = \prod_{i=0}^{m-1} (1 - \pi_{j+i})\cdot \pi_{j+m}
\qquad
P(\text{can't board next}) = 1 - \pi_{j}
\\
\mathbb E[\text{extra wait}] = \sum_{m \ge 1} P(\text{denied} \ge m)\,(t_{j+m} - t_{j+m-1})
```

each averaged over smoother members. Effective capacity per stock is lognormal around the
planning figure; its spread is **fitted** from the Darwin load envelope where available, not
fixed at σ ≈ 0.1, and every M3 output is reported with its sensitivity to ± 15 % capacity (S12).

### 3.4 Outputs and copy

- Per platform: people waiting (median, 10–90 %), `P(can't board next)`, expected extra wait.
- **Shown** only as a three-level label with "estimate": "Platform: busy (estimate)", "You may not
  get on the next train (estimate)" when `P ≥ 0.5`. Never a count or a probability.

### 3.5 Evaluation

- **Real, weak, decisive for shipping** (S12): event precision and recall of the "may not board"
  label against overcrowding closures and Darwin top-bin departures; correlation of predicted
  queue with dwell residuals after gaps. Against B3 and B2.
- **Sim, SBC and robustness**: recovery of queue length and left-behind counts per train (CRPS,
  coverage), Brier score of `P(can't board next)` against the sim's truth; the sim's boarding
  behaviour varied (FIFO, random, platform-end concentration, people letting a full train go)
  while M3 keeps its default.

### 3.6 Failure modes

- Circular validation on the sim; the real weak signals are the guard.
- Very sensitive to capacity near saturation; hence labels and the reported sensitivity.
- Interchange flows depend on walking times and splits nobody measures live.

### 3.7 Model card (M3)

- **Intended use**: a coarse warning that a platform is likely crowded and boarding the next
  train may fail.
- **Does not claim**: any measured count; validation beyond rare closure events and Darwin
  departures on one line.
- **Known biases**: everything from M2, plus the boarding rule and capacity assumptions; likely
  too optimistic where crowding is uneven along the platform.

## 4. M4 Crowding-aware routing (Phase 7e, extends Phase 6)

### 4.1 Baselines

The Phase 6 "Quietest": among journeys within the slack of the fastest, minimise the peak
**typical** loading level (NUMBAT) over the journey's legs (docs/ROUTING.md). And the same
algorithm fed with **B2c** loads: M4's gain must come from the model, not from using live gaps.

### 4.2 Expected generalised journey time

For a journey with legs `a` (in-vehicle time `T_a`), waits `W`, walks `X`, `n` changes:

```latex
\mathrm{GJT} = \sum_a m_a\, T_a + \omega_W \sum W + \omega_X \sum X + \omega_C\, n
```

Crowding multiplier on in-vehicle time, from Hörcher, Graham & Anderson (TR Part B 95, 2017;
London revealed preference). Figures as given in the Phase 7 brief, to verify against the
paper before use ❓:

```latex
m(\rho, \text{seated}) = 1 + \theta_s \rho, \qquad
m(\rho, \text{standing}) = 1 + 0.265 + 0.119\,\rho
```

(`θ_s` to be read from the paper ❓). National Rail legs use Wardman & Whelan's (2011) multipliers
by load factor.

**Expectation over the distribution, per boarding passenger (S13).** Seats go to the people
already on board first, so the chance a boarder gets a seat is not `P(L < seats)` for the train
but, per member,

```latex
P^{(n)}(\text{seat}) = \min\Bigl(1,\ \frac{\max(0,\ \text{seats} - (L^{arr} - D))}{B}\Bigr),
\qquad
\mathbb E[m_a] = \frac{1}{N}\sum_n \Bigl[P^{(n)}(\text{seat})(1 + \theta_s \rho^{(n)})
                 + (1 - P^{(n)}(\text{seat}))(1.265 + 0.119\,\rho^{(n)})\Bigr]
```

held for the leg (seats freed later are ignored: conservative).

**Left-behind** adds `ω_W · E[extra wait]` at each boarding. The reliability criterion is
computed **per member, then averaged**, so correlated denials (one gap affects every boarding
downstream) are kept (S13):

```latex
P(\text{denied somewhere}) = \frac{1}{N}\sum_n
  \Bigl[1 - \prod_{b}\bigl(1 - P^{(n)}(\text{can't board})_b\bigr)\Bigr]
```

**Later legs need forecasts** (S13): a leg boarding `h` minutes from now uses the smoother's
`h`-step forecast (state propagated with `Φ_1^h`, §2.6 run forward on Hum's predicted train
times), and the evaluation scores it at that horizon.

### 4.3 In the router

McRAPTOR labels: arrival time, expected generalised time (crowding included), reliability
(`P(denied)` and the Phase 6 connection reliability), changes, walking. **Quietest** = lowest
expected crowding cost `Σ (E[m_a] − 1) T_a` among journeys arriving within `X` min of the fastest
(`X` = 10 by default; 5/10/20). Ties: earlier arrival.

Scenarios: Hörcher (2017) is the central case; the post-pandemic London RP study
(Transportation, 2023) is the **upper** scenario. The two give `κ_high`, below.

### 4.4 Personalisation (on device only)

A "how much do crowds bother you" control scales the crowding part within the published range:

```latex
m_\kappa(\rho) = 1 + \kappa\,\bigl(m(\rho) - 1\bigr),\qquad \kappa \in [0.5,\ \kappa_{\text{high}}]
```

stored in local storage only, never sent. Inspired by Bansal, Hörcher & Graham's dynamic
latent-class model; we estimate no classes, the person chooses.

### 4.5 Evaluation (revised, S13)

The draft scored "Quietest" with M2's own smoother: picking the minimum of noisy estimates and
grading it with the same model shows savings even if M2 is wrong (winner's curse). Instead:

- **Headline only on legs with independent measurement** (measured Darwin loads): replay with
  sampled OD queries weighted by the prior; for each, the fastest journey and the Quietest
  journeys from M4, from Phase 6 Quietest on typical loads, and from the same fed with B2c.
- **Every member of the final Pareto set is re-scored** with the measured loads, not only the
  chosen one, so the selection effect is visible.
- Report minutes added vs measured crowding saved, by `X`. Elsewhere, results are labelled
  "model-estimated" and are not evidence.

### 4.6 Failure modes and model card (M4)

- If M2 is biased, Quietest moves people onto trains that are not quieter; at scale it could
  crowd them (negligible at this audience; noted).
- **Intended use**: an option, never the default, for people who prefer space to speed.
- **Does not claim**: that a journey will be uncrowded; that the time cost is exact.
- **Known biases**: valuations from London commuters (pre- and post-pandemic RP, smart card),
  mostly in the peak; tourists and occasional travellers may differ.

## 5. Synthetic London (`services/sim`, Phase 7a)

Built (skeleton) and documented in `services/sim/README.md`. Following Zhu, Koutsopoulos &
Wilson, who validated their assignment model on synthetic data, but positioned more modestly
after review (S2): **a code and identifiability check, plus a robustness bench**. The sim
shares the model's network and capacities and, until calibrated, its demand shapes; a model
that recovers the sim's truth has shown that its code works, not that London behaves as
assumed.

What exists:

- **Demand**: Poisson trips per origin and 15-min slot from a `DemandModel`: an OD CSV reader for
  the §2.3 prior, and a gravity stand-in weighted by the capacity calling at each station.
- **Routes**: one least generalised time route per OD pair behind a `Router` interface (the
  Phase 6 router plugs in); rides are cut where no single pattern serves them.
- **Trains**: scheduled from the network's patterns (each line's peak frequency on its busiest
  section), or read from logged visits. Disruptions remove trains on a line for a window, on
  scheduled trains **only**: logged days already contain their disruptions, so thinning them
  again would count them twice (S2; the CLI refuses the combination).
- **Passengers**: individual rows in typed arrays (cohorts saved nothing: almost every
  OD × minute cell holds one trip). Boarding limited by remaining capacity, random or FIFO;
  left-behind counted; interchange walks by station or complex.
- **Emits** `obs/` (busyness index as flow or stock with noise, train calls with time noise,
  coach loading in capped 10-point bins) and `truth/` (every call's load and queue, station
  activity and occupancy, a 1 % journey sample).
- **Performance**: the whole network, 1.65 M trips entering 06:30–10:00, in 4.6 s and 362 MB
  (TypeScript on Node 22, measured in this repo's container). Target was < 5 min on the
  OptiPlex, so there is no native core.

What 7a adds before any model uses it (S2):

1. Demand calibrated to NUMBAT entries, exits and link loads (then the §2.3 prior plugs in).
2. **Demand deviations** whose size, spatial covariance and autocorrelation match the real
   `log(r/r̄)` in the `crowd` logs, so sim and London have the same signal-to-noise ratio.
3. Misspecification switches: true OD away from the prior mean; another route choice (logit
   over k paths); busyness as stock vs flow, with lag and smoothing; capacity ± 15 %; timed
   arrivals on low-frequency lines; platform-end concentration.
4. Logged visits written by the replay harness, so real days drive the trains.

## 6. Review log

Reviewer: the `reviewer` agent, prompted as a sceptical senior transport statistician
(identifiability, leakage, data sufficiency, simpler alternatives, statistical errors,
evaluation optimism), on the draft of this file on 19 Dec 2026. Its findings in its own order,
and what changed:

| Id  | Severity | Finding (short)                                                                                                                                         | Change                                                                                                                                   | Where                         |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| S1  | blocking | Logs can't rebuild M1's definitions: no poll heartbeat, validity periods dropped, no state rule, `obs/` deleted                                         | Logging prerequisites first; worst-severity rule; censoring from heartbeats; retention exemption                                         | §0.5, §1.1                    |
| S2  | blocking | Sim validation is circular (shared router, OD seed, capacities, busyness operator; PCA on sim; double disruption)                                       | Sim repositioned as SBC + robustness; never sufficient to ship; real-data calibration and wider misspecification; no double thinning     | §0.2, §0.4, §5                |
| S3  | major    | Busyness model: wrong baseline, double-counted gaps if occupancy, wrong σ_r, collinear κ_i, ζ_i                                                         | `log r = log c_i + log A(x) + δ + ε`; stock vs flow from data; noise from innovations; global κ, ζ                                       | §2.5                          |
| S4  | major    | EnKF state not Markov; saturation; localisation undefined; φ per minute; each busyness value used 5 times                                               | ES-MDA smoother over a lag window with re-simulation; censored Darwin likelihood; zone localisation; φ^(1/15); assimilate once           | §2.4, §2.5, §2.7              |
| S5  | major    | Darwin held out by train leaks; B1, B2 get no Darwin; envelope fit may see test trains; forecast vs measured                                            | Whole lines held out; B3 baseline; fit-week-only envelope and σ_D; Darwin only if measured                                               | §2.2, §2.5, §2.10             |
| S6  | major    | Prior OD uncertainty not propagated; ranges too narrow                                                                                                  | Prior as an ensemble; members draw x̄; labels until coverage is checked on real data                                                      | §2.3, §2.8                    |
| S7  | major    | Choices on the test block; late reason text leaks; taxonomy sees the future                                                                             | Blocked CV inside fit weeks; test once; cause as of each poll; taxonomy frozen                                                           | §0.2, §1.4, §1.11             |
| S8  | major    | Conformal bounds backwards under censoring; over-coverage; too few for Mondrian; Easter and BST in the test block                                       | One pooled CQR score, valid because censoring is administrative; rolling recalibration; strata as diagnostics; local time and flags      | §0.2, §1.6                    |
| S9  | major    | Semi-Markov mostly prior-driven: γ vs α confounded, structural zeros, too many terms, likelihood wrong with time-varying covariates, interval censoring | Discrete-time competing-risks logit, allowed exits per state, `v` = time before the current state, no line × cause, month or weather yet | §1.3, §1.4                    |
| S10 | minor    | Joint model premise false; comparison confounded; gap ratio missing when suspended; stacked landmark rows                                               | Joint model dropped for now, premise corrected; markers defined in every state; clustered uncertainty                                    | §1.4, §1.5                    |
| S11 | major    | NR prior may contain test incidents; different quantity; × 2 arbitrary                                                                                  | NR history cut before the test block; power prior with estimated discount; target defined from Darwin                                    | §1.10                         |
| S12 | major    | "No real check for M3" is wrong; M3 is prior-driven                                                                                                     | Overcrowding closures, dwell residuals, Darwin top bins as real checks; B3 rule; capacity spread fitted                                  | §3.1–§3.5                     |
| S13 | major    | M4 grades itself (winner's curse); correlated denials; forecasts undefined; seat probability per train                                                  | Headline only on measured legs; Pareto set re-scored; per-member reliability; h-step forecasts; per-boarder seats                        | §4.2, §4.5                    |
| S14 | major    | M2 not supportable in 3 months: no crowd logs, unversioned curves, no Darwin, tube-only busyness, no NR links                                           | Crowd logging and curve snapshots now; M2 scoped to tube + measured-Darwin lines; B2c elsewhere                                          | §0.5, §2.1                    |
| S15 | minor    | Missing baselines (mechanism without filter; B2 vs B1); day-block bootstrap anti-conservative; broken references                                        | B2c; B2 must beat B1; permutation test and week blocks; RESEARCH §M added, unsupported claim removed                                     | §0.4, §1.2, §2.2, RESEARCH §M |

Pre-review design decisions (the draft's own labels) and the reviewer's verdict:

| Id (draft) | Decision                                           | Verdict                                                                                                                     |
| ---------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| D1 (R5)    | Add B2, gap- and busyness-adjusted NUMBAT          | accepted; needs a capped variant (now B2c)                                                                                  |
| D2 (R7)    | NUMBAT only as prior, not also a measurement       | right, but the real double counts were elsewhere (busyness re-assimilated, occupancy + gaps, sim thinning); all three fixed |
| D3 (R9)    | Add B2 for M3, capacity-capped deterministic queue | accepted                                                                                                                    |
| D4 (R10)   | M3 has no real-world check, so labels only         | **rejected** (S12): weak real checks exist                                                                                  |
| D5 (R12)   | Nowcast rides ingest's push, not a second POST     | fine, on cost                                                                                                               |

The reviewer's verdicts per model are §7's starting point.

## 7. What the data supports, and what is aspirational

| Model | Supported by the data we will have                                                                                           | Aspirational (needs data we don't have, or more of it)                                                                                                 |
| ----- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M1    | KM, AFT and the discrete-time competing-risks model, with pooled conformal ranges, from ≈ 3 months of logs (once §0.5 lands) | line × cause effects, seasonality and weather (a year of logs); the joint model; stratified ranges; per-state escalation                               |
| M2    | the supply effect (B2c): mechanical, needs no live demand data, every mode                                                   | the demand smoother: needs `crowd` logs, a settled busyness definition, an honest prior ensemble, and measured Darwin to check it; tube only even then |
| M3    | a label from B2c's queues plus the B3 rule, scored against closures and Darwin top bins                                      | calibrated `P(can't board)` and queue counts: nothing observes them; they stay assumption-driven                                                       |
| M4    | the router mechanics with borrowed valuations, fed by B2c                                                                    | a demonstrated benefit over Phase 6: needs M2 to work and independent loads to measure it                                                              |
| Sim   | as an SBC and robustness bench, today                                                                                        | as evidence about London: only after calibration to NUMBAT and real busyness, and even then indirect                                                   |

In short: **M1 is the one model the data genuinely supports**, and it should be built first.
M2's honest core is B2c; the Bayesian demand filter is a research bet that may lose to B2c.
M3 and M4 are worth building as mechanisms on top of B2c, but their probabilistic outputs
should be presented as labels and model estimates indefinitely.

## 8. Effort per sub-phase

Focused working days for one person with Claude, assuming the prerequisites are met. Calendar
time is mostly waiting for logs.

| Sub-phase | Work                                                                                                                     | Effort     | Earliest start (data-limited)                                                        |
| --------- | ------------------------------------------------------------------------------------------------------------------------ | ---------- | ------------------------------------------------------------------------------------ |
| 7a        | Logging prerequisites (§0.5): heartbeat, validity periods, `crowd`, curve snapshots, stop-point disruptions, spec update | 1–2 days   | **now** (logs start 21 Dec 2026; every day without is lost)                          |
| 7a        | Sim: NUMBAT calibration, demand-deviation calibration, misspecification switches, visits from replay                     | 4–6 days   | needs NUMBAT tables (Phase 4) and ≈ 4 weeks of `crowd` logs                          |
| 7a        | Prior OD ensemble (§2.3) and the `services/models` Python setup                                                          | 4–5 days   | needs NUMBAT tables                                                                  |
| 7b        | M1: KM, AFT, discrete-time model, conformal, evaluation, model card                                                      | 8–10 days  | ≈ 3 months of status logs: fit late March 2027, test after Easter                    |
| 7b        | M1 NR variant                                                                                                            | 4–5 days   | Phase 3 + 3 months of Darwin logs                                                    |
| 7c        | M2: B2, B2c, B3; ES-MDA smoother; nowcast container; evaluation                                                          | 15–20 days | `crowd` logs ≈ 3 months, Darwin ingest (Phase 4) and its measured-or-forecast answer |
| 7d        | M3: queue outputs from the M2 smoother, B3, real weak checks, labels                                                     | 5–7 days   | after 7c; stop-point logs ≈ 3 months                                                 |
| 7e        | M4: expected GJT in McRAPTOR, forecasts, personalisation, evaluation                                                     | 6–8 days   | after Phase 6 ships, and after 7c                                                    |

Total ≈ 45–60 working days, spread over most of 2027 by the data calendar.
