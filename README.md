# RE-ADD Modeler (web)

**Open it: https://pseudo-boog.github.io/DPS-Modelling-Website/** (nothing to install)

A browser version of the [RE-ADD Modeler](https://gitlab.com/heingroup/re_add_modeler) desktop app:
fit kinetic mechanisms to reaction time courses that include re-additions (species added part-way through a run),
then compare the mechanisms. Everything runs in your browser; your files are never uploaded.

## What it does
- **Data**: drop time-course `.csv`/`.txt` files (a `time` column plus one column per species), add re-additions per file
  (from the same JSON the desktop app uses, or by hand), drop outlier points, and write mechanisms as reactions
  (`A + cat -> cat1`, `k`/`kN` start values, `$0` to fix a constant). `model.json` files from the desktop app load directly.
- **Model**: shows the Antimony model sent to COPASI (identical to the desktop app's `sb_string.txt`) and fits every
  mechanism with any of COPASI's 17 parameter-estimation methods: Current Solution Statistics, Differential Evolution,
  Evolution Strategy (SRES), Evolutionary Programming, Genetic Algorithm, Genetic Algorithm SR, Hooke & Jeeves,
  Levenberg-Marquardt, Nelder-Mead, NL2SOL, Particle Swarm, Praxis, Random Search, Scatter Search, Simulated Annealing,
  Steepest Descent and Truncated Newton. Each fit runs copy_number × pe_number (default 3 × 10) independent estimations
  in parallel background workers.
- **Results**: data vs. model with an error band, fitted constants, every reported fit (`k_result.csv`), model
  selection by BIC across all fitted mechanisms, per-file statistics (SSE, R², adjusted R², χ², reduced χ²) and
  F-tests against the mechanism named `base`.
- **Orders**: reaction orders straight from the rates, with no mechanism (below). Uses the same files and re-additions.
- **Design**: which experiment to run next in order to tell the fitted mechanisms apart (below). Starts from their
  fitted constants, proposes conditions, and says what each would settle.

Runs with re-additions (DPS) and without (OFAT) both work everywhere: a file without additions is simulated without
events, and the Orders tab pools such runs. A `Time`, `Time (min)`, ... column is taken as the time column.

## Model selection (BIC)
The Results tab ranks every fitted mechanism by the Bayesian information criterion, BIC = k ln N − 2 ln L (lower wins):
- N is every data point of the training files for the species picked in Statistics, and k is the mechanism's number of
  fitted constants, counted once (not once per species).
- By default the noise of each species is estimated from that mechanism's residuals (σ_s² = SSE_s/n_s), which gives
  BIC = Σ_s n_s(ln(2π·SSE_s/n_s) + 1) + k ln N. An extra step pays for itself only if it lowers the SSE by more than
  its k ln N penalty. A *Noise σ* box takes a known measurement noise instead (in the data's units); a σ much larger than
  the real noise makes every mechanism fit "equally well" and BIC then picks the one with the fewest constants.
- ΔBIC to the best mechanism, BIC weights exp(−ΔBIC/2)/Σ, and the Kass & Raftery evidence scale (0–2 weak, 2–6
  positive, 6–10 strong, >10 very strong) are shown and saved as `results/model_selection.json`.
- SSE always falls when a mechanism gains steps, so compare mechanisms with BIC (or the F-test), not SSE alone.

## Orders (rate-law regression)
The rate law R = k Π[Y]ⁿ (÷ (1 + Σ K_i [X_i])) is fitted to a DPS run (each addition changes the concentrations
independently) or to several OFAT runs pooled together (one k), by least squares with standard errors, in one of two
ways (**Fit to**):
- **the curve** (default, integral method): the rate law is integrated between samples and fitted to the measured
  concentration of the rate species, each stretch between additions from its own fitted starting value (k and the
  starting values are solved exactly for every set of orders, K's and kd's). It uses every sample, so slow effects late
  in a run (catalyst deactivation) still count. The plot shows the measured curve with the fitted one.
- **rates** (differential method, the reference script's): every rate between samples that does not span an addition
  gives one equation ln R = ln k + Σ n_j ln[Y_j] (− ln(1 + Σ K_i [X_i])).

Settings and output:
- **Rate law panel**: the species the rate is taken from (formed or consumed) and, for every species, whether it gets
  an order, whether it may **bind the catalyst** (product inhibition, a substrate that saturates the catalyst, an
  additive: fast and reversible), its part in **losing the catalyst** (below), and whether its concentration is *measured* (mean of the samples) or *charged* (first-row
  value, e.g. the catalyst loading, carried through every addition's dilution and added amount, the same arithmetic
  as the model's events). Defaults: rate from the product, orders in the species present at the start and the catalyst (charged),
  the product may bind the catalyst.
- **Models**: the power law k Π[Y]ⁿ; for each species that may bind the catalyst, × [X]ᵈ (if it has no order) and
  ÷ (1 + K[X]); with several, all together ÷ (1 + Σ K[X]) (a species can have an order and a K). If a species binds
  the catalyst reversibly, the free catalyst is the fraction 1/(1 + Σ K[X]) of the total. For fixed K's the model is
  linear, so the sum of squares is minimised over ln K only (one K: grid + golden section; several: Levenberg-Marquardt
  from several starts); K → 0 and K → ∞ are reported as limits (K → ∞: only ratios of K's are determined).
  For each species that may deactivate the catalyst, the power law and each binder model are also fitted with
  deactivation (one kd per species; kd → 0 means no sign of it). Every model is started from the fits of the models it
  contains, so it fits at least as well as they do; the fits run in a Web Worker.
  BIC = n ln(SSE/n) + p ln n compares the models within a data set; all models of a data set use the same points
  (curve: the measured concentrations, p counting k and the starting values; rates: the rates).
- **Catalyst loss**: the active catalyst decays over the run and replaces the catalyst term. Each way is its own model:
  - a species *causes it* (slow or irreversible binding, decomposition): d[cat]/dt = −kd[X][cat];
  - the catalyst is lost *on its own* (the checkbox): −kd[cat];
  - a species *competes* with it: the loss is from the intermediate that the species turns over. In cat + E → cat1,
    cat1 + A → cat + P, cat1 → cat′ + L → dead, the rate is k₂[cat1][A], so the loss k₃[cat1] is κ R/[A] with
    κ = k₃/k₂ (concentration units): no more constants than first-order loss, and no mechanism fit;
  - a species *reverses it* (free ligand brings cat′ back before it dies): the loss is divided by 1 + Krev[L], with
    Krev = k₋₃/k₄. If L is charged rather than measured, the ligand the catalyst has released (one per catalyst lost)
    is added. Krev needs runs, or an addition, with different amounts of L; it assumes cat′ is short-lived.
  The last two need *Fit to: the curve*. A small ΔBIC between ways of losing the catalyst means the data can't tell
  them apart, even when loss itself is certain: runs with a large excess of each substrate do.
- **Nearly equal catalyst loadings** (charged, runs without additions, within 5%) count as constant.
- **Samples per rate** (rates, rate table and rate ratios): 2 = consecutive samples (finite differences); 3–7 = the
  slope of a straight line through that many samples, for noisy data.
- **Thresholds**: rates and concentrations at or below them are left out. Empty = automatic, relative to each file
  (2% of the largest rate, 2% of each ordered species' largest value, 1% of each binder's), so they work in any units.
- **Rate ratio** (DPS runs): the rate just before and just after each addition, ln(R₂/R₁) = Σ n ln(Y₂/Y₁),
  solved exactly for as many additions as orders (least squares if more).
- **Data sets**: by default runs with additions are fitted one by one and runs without additions are pooled. A
  concentration that is constant in a data set (the catalyst of a single OFAT run) is reported as n/a, since its order
  can't be separated from k.
- Downloads `order_regression.csv` and `rate_intervals.csv` (also in the saved session's `results/`).
- With the product standing in for a by-product formed with it, product and by-product inhibition can't be told apart
  (an experiment with the by-product added can, via *charged*).

## Design (the next experiment)
Once two or more mechanisms are fitted and the data in hand cannot choose between them, the Design tab asks which
experiment would. It takes the fitted constants, simulates every mechanism under candidate conditions, and reports the
separation that would **survive the rival mechanisms refitting their own constants**.

- **What it may vary**: starting concentrations (including catalyst loading), re-addition times, amounts and volumes,
  how long the run goes on, how many time points and where they sit, and which species are followed. Type a range and
  it is searched (Latin hypercube over the ranges); leave a single value and it is held fixed.
- **Anything can be charged into the reactor**, whether or not the base experiments had a column for it and whether or
  not every candidate mechanism knows about it. Charging a species a mechanism does not contain is that mechanism's
  prediction that it is a spectator, which is often the whole experiment — adding free ligand against a mechanism in
  which ligand plays no part. The Conditions panel lists every species of every selected mechanism and every column of
  the loaded runs, marks which mechanisms have each, and has a box to name one that is in neither (a species in no
  mechanism is marked as such, since charging it changes nothing until a mechanism uses it). Only species every
  mechanism shares can be *followed*, since the others have nothing to predict for them.
- **Separation.** For mechanisms a and b, Λ = Σ ((y_a − y_b)/σ)² over the measured species and sampling times: the
  squared distance between their predicted curves, in units of the measurement noise. σ comes from the noise percentage,
  taken as a percentage of the largest value each species reaches, so Λ is unit-free. Λ adds up over experiments.
- **The rival gets to refit.** The raw distance badly overstates how distinguishable mechanisms are, because a rival
  with adjustable constants bends towards the data. The screen therefore projects out the part of the gap the rival
  could absorb, to first order in its own log-constants (the lack-of-fit non-centrality with the rival's constants as
  nuisance parameters). The ranked table shows both, so a condition whose curves look far apart but whose separation
  collapses once the rival refits is visible as such — that is the common case, and the reason a promising-looking plot
  can settle nothing.
- **ΔBIC.** The leading sets are then checked properly: each mechanism in turn is taken as true, every rival is
  refitted (Levenberg–Marquardt on log-constants, several starts — including, where the rival has constants the truth
  does not, a start with those at their lower bound, so a mechanism that contains another is seen to contain it) to the
  data that mechanism would produce **together with the runs already done**, and the two are compared exactly as the Results tab would,
  ΔBIC = (SSE_rival − SSE_truth) + (k_rival − k_truth) ln N with SSE in noise units. Anchoring on the earlier runs
  matters: left free, almost any mechanism can be bent to match another at a single new condition. Both directions are
  reported, because they differ whenever one mechanism contains another — if the simpler one is true, the richer one
  reproduces its data and loses only the penalty for its extra constants, so ΔBIC there is (Δk) ln N and no experiment
  will do better. A ΔBIC at or below zero is reported as "not resolved: the rival fits as well", never as a win.
- **Uncertain constants.** Constants are drawn from the region the data already collected cannot rule out
  (SSE ≤ SSE_min (1 + χ²_p/(n−p)), proposed from the linearised covariance in log space and kept only if they still
  fit), and the leaders are re-scored against every pairing of those draws. Ranking by the worst case picks conditions
  that work even if the fit is somewhat off.
- **1 to 8 follow-ups.** Experiments are chosen to be complementary: each addition goes after the pairs the earlier ones
  left together. Two constructions are run — best for the weakest pair overall, and best for whichever single pair is
  weakest — each improved by swapping members against the pool, and the stronger kept. The table of set sizes shows what
  a further experiment would buy, so you can stop when it stops buying anything.
- **Sampling times** are placed where the mechanisms part rather than spread evenly, which for the same number of
  samples can roughly double the separation. The per-species table shows what following each species would be worth,
  including ones you may not be able to follow.
- **Back to the bench, and back again**: each designed run can be added to the Data tab as a time course with its
  sampling times, loading and re-additions already in place. Run it, fill in the measured columns, refit on the Model
  tab, and come back to design the next one.

The search runs in a Web Worker (`design-worker.js`, falling back to the page). The maths is in `design.js` and uses no
DOM.

## Sessions
*Save session* writes a zip with the desktop app's `output/<date>` layout (`time_courses/`, `models/`, `results/`);
*Open session* reads it back, or a zipped desktop `output/<date>` folder.

## How it relates to the desktop app
- Same model building (okin rules), same re-addition events, same COPASI fitting problem (initial values from the first
  data row, mean-squared weights normalised per experiment) and the same statistics code, ported to JavaScript.
- The optimizers are **COPASI's own source code** (COPASI 4.48) compiled to WebAssembly, see [`copasi-wasm/`](copasi-wasm/).
  The model is simulated by this page's stiff solver (Rodas4) instead of COPASI's LSODA, so results match COPASI's
  closely but not digit for digit.
- Differences on purpose: statistics use each model's own fitted constants (the desktop app reused the displayed model's),
  the model always includes the current re-additions, the manual re-addition form works, F-tests show p values,
  and model selection uses BIC over all training data instead of the per-file AIC.
- Not included: ChemDraw (`.cdxml`) reaction import.
- The Orders and Design tabs have no desktop counterpart.

## Checks
`node test/test_engine.mjs` compares against reference output of the real desktop app and COPASI in `test/ref/`
(model text, simulations, COPASI's objective, statistics, F-tests). `node test/test_orders.mjs` checks the Orders tab's
rates, fits, standard errors, BIC and rate ratios against a numpy/scipy analysis of synthetic DPS and OFAT runs
(`test/make_orders_ref.py`, `test/ref/orders/`), and that two catalyst-binding species are recovered from simulated data. `node test/test_methods.mjs` runs every optimizer
next to real COPASI's results; `copasi-wasm/xcheck.py` shows that, driven by COPASI's own objective, the compiled
optimizers reproduce python-copasi 4.48 runs to 10 digits.

`node test/test_design.mjs` checks the Design tab: the dilution arithmetic of a designed re-addition, the projection
and eigen-decomposition against reference values, that a mechanism containing another gets ΔBIC equal to the penalty
for its extra constants while the reverse direction stays large, that drawn constants still fit the collected data,
that placed sampling times beat even spacing, that a set of experiments comes out complementary rather than three
copies of the best single one, and that a designed run simulates identically once it has been added back to the Data
tab. The reference values come from an independent numpy/scipy implementation,
`node test/make_design_ref.mjs > /tmp/js_out.json && python3 test/make_design_ref.py /tmp/js_out.json`: the simulation
with its re-addition matches scipy's LSODA to 1.8e-9 relative, the eigenvalues match numpy `eigh` to 2.7e-15, the
projection is identical to numpy `lstsq`, and the refit finds the same optimum as scipy `least_squares` over six
starts.

## Hosting your own copy
It is a static site: serve this folder from any web server (GitHub Pages here), or locally with
`python3 -m http.server` and open http://localhost:8000. No build step; `copasi-opt.wasm` is prebuilt
(rebuild instructions in `copasi-wasm/README.md`).

## Updating the live site
GitHub Pages serves the `gh-pages` branch. After committing to `main`, publish with
`git push origin main main:gh-pages` (or switch **Settings → Pages** to serve `main` and delete `gh-pages`).
The page loads in about a minute after a push; visitors may need a reload to get the new version.

## License
MIT for the web app (see `LICENSE`, which also credits the original RE-ADD Modeler by Finn Bork). COPASI code:
Artistic License 2.0 (PRAXIS routines: LGPL). Bundled libraries in `vendor/`: htm/Preact, plotly.js, JSZip.
