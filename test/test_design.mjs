// Design tab: separation maths, the rival refit, the greedy set, and the round trip back to the
// Data tab. Reference numbers marked "scipy" were reproduced by an independent numpy/scipy
// implementation (test/make_design_ref.py).
import * as E from "../engine.js";
import * as D from "../discriminate.js";
import { EXAMPLE } from "../example.js";

let fails = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!ok) fails++; };
const close = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

// ---------------------------------------------------------------- 1. conditions -> experiments

{
  const species = ["A", "B", "P", "cat"];
  const cond = {
    y0: { A: 0.1, B: 0.2, cat: 0.01, P: 0 }, volumeMl: 10,
    adds: [{ t: 100, volMl: 2, species: [{ name: "B", mmol: 0.5 }] }, { t: 200, volMl: 1, species: [{ name: "A", mmol: 0.3 }] }],
    times: [0, 50, 100, 200, 300], measured: ["P"],
  };
  const exp = D.designExperiment(species, cond);
  check("y0 lands on the right species", exp.y0[0] === 0.1 && exp.y0[1] === 0.2 && exp.y0[3] === 0.01);
  check("t = 0 is always a sampling time", exp.times[0] === 0);
  // volume compounds: the second addition goes into 12 mL, not 10
  check("the reactor volume compounds across additions", exp.events[0].rct === 10 && exp.events[1].rct === 12,
    `rct ${exp.events[0].rct} then ${exp.events[1].rct}`);
  check("dilution ratio is volume before / volume after", close(exp.events[0].ratio, 10 / 12, 1e-12) && close(exp.events[1].ratio, 12 / 13, 1e-12));
  const t0 = D.designExperiment(species, { ...cond, adds: [{ t: 0, volMl: 1, species: [{ name: "A", mmol: 1 }] }] });
  check("an addition at t = 0 never fires (as in the sb string)", t0.events.length === 0);
}

// ---------------------------------------------------------------- 2. separation maths

{
  // the projection is a linear least-squares residual; checked against numpy lstsq
  const gap = [1.5, -0.4, 2.2, 0.8, -1.1, 0.3, 1.9, -0.7];
  const S = [
    [0.2, 0.1, -0.3, 0.4, 0.15, -0.05, 0.25, 0.1],
    [1.0, 0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3],
    [-0.1, 0.2, -0.2, 0.1, -0.15, 0.05, -0.25, 0.2],
  ];
  const raw = gap.reduce((a, g) => a + g * g, 0);
  const proj = D.projectedLambda(gap, S);
  check("raw separation is the squared gap", close(raw, 13.29, 1e-12), raw.toFixed(6));
  check("projected separation matches numpy lstsq (scipy ref 6.233291984)", close(proj, 6.233291984, 1e-8), proj.toFixed(9));
  check("the rival can only help, never hurt", proj <= raw + 1e-12);
  check("no free constants leaves the raw separation", close(D.projectedLambda(gap, []), raw, 1e-12));
  // a gap the rival can reproduce exactly vanishes
  const inSpan = S[1].map((v, i) => 2 * v - 0.5 * S[0][i]);
  check("a gap inside the rival's reach projects to zero", D.projectedLambda(inSpan, S) < 1e-16, String(D.projectedLambda(inSpan, S)));
}

{
  // symmetric eigen-decomposition, checked against numpy eigh
  const A = [4, 1, -2, 1, 1, 3, 0.5, -1, -2, 0.5, 5, 0.3, 1, -1, 0.3, 2];
  const { values, vectors } = D.jacobiEigen(A, 4);
  const want = [0.37177454, 3.14506429, 3.88106225, 6.60209891];
  const got = Array.from(values).sort((a, b) => a - b);
  check("eigenvalues match numpy eigh", got.every((v, i) => close(v, want[i], 1e-7)), got.map((v) => v.toFixed(6)).join(" "));
  let worst = 0;
  for (let k = 0; k < 4; k++) {
    for (let i = 0; i < 4; i++) {
      let s = 0;
      for (let j = 0; j < 4; j++) s += A[i * 4 + j] * vectors[j * 4 + k];
      worst = Math.max(worst, Math.abs(s - values[k] * vectors[i * 4 + k]));
    }
  }
  check("eigenvectors satisfy A v = lambda v", worst < 1e-10, worst.toExponential(2));
}

// ---------------------------------------------------------------- 3. the shipped example

const files = EXAMPLE.files.map((f) => ({ name: f.name, table: E.parseCsv(f.csv, f.name) }));
const prep = E.prepareReAdditions(E.parsePyJson(EXAMPLE.additions[0].json), 0);
const reAdds = [{ file: EXAMPLE.additions[0].file, events: prep.events }];
const toMatch = ["A", "B", "P"];
const mechs = Object.entries(EXAMPLE.editorRows).map(([name, rows]) => {
  const m = E.makeMechanism(name, rows);
  const problem = E.buildProblem(m, files, reAdds, toMatch);
  const fit = EXAMPLE.fits[name];
  const params = problem.paramNames.map((k, i) => (k in fit.rows[0].k ? fit.rows[0].k[k] : problem.values[i]));
  return { name, problem, params, nk: m.k_to_fit.length, train: problem };
});
const base = mechs.find((m) => m.name === "base");
const inh = mechs.find((m) => m.name === "Inhibition");
check("the example has both fitted mechanisms", !!base && !!inh);

const cond = {
  y0: { A: 0.1, B: 0.15, cat: 0.01, P: 0 }, volumeMl: 30, adds: [], tEnd: 300,
  times: D.evenTimes(300, 12), measured: ["P"], label: "test",
};

{
  // "Inhibition" contains "base" (its extra step switches off), so if base were true Inhibition
  // reproduces its data and loses only the penalty for two more constants; the other way round
  // base cannot follow at all. Both directions matter, and the pair takes the harder one.
  const sigma = D.sigmaVector(["A", "B", "P"], [mechs.map((m) => D.simulateConditions(m.problem, m.params, [cond])).flat()], { rel: 0.02 });
  const v = D.verifySet([base, inh], [cond], sigma, { nStarts: 2, maxIter: 30 });
  const nested = v.rows.find((r) => r.truth === "base" && r.rival === "Inhibition");
  const other = v.rows.find((r) => r.truth === "Inhibition" && r.rival === "base");
  check("the containing mechanism reproduces the simpler one's data", nested.lambda < 1, `misfit left ${nested.lambda.toExponential(2)}`);
  const penalty = (inh.nk - base.nk) * Math.log(nested.nPoints);
  check("so its dBIC is just the penalty for the extra constants", close(nested.dBic, penalty, 0.02),
    `dBIC ${nested.dBic.toFixed(2)} vs ${(inh.nk - base.nk)} ln ${nested.nPoints} = ${penalty.toFixed(2)}`);
  check("the simpler mechanism cannot reproduce the richer one", other.lambda > 50 && other.lambda > 100 * Math.max(nested.lambda, 1e-6),
    `misfit left ${other.lambda.toFixed(0)}, against ${nested.lambda.toExponential(2)} the other way`);
  check("the pair is scored on the harder direction", close(v.worstDBic, Math.min(nested.dBic, other.dBic), 1e-9));
  check("a refit never makes the rival fit worse than its own constants did",
    v.rows.every((r) => !r.ok || r.lambda <= r.lambdaNoRefit + 1e-6));
}

{
  // the screen is an upper bound on what the refit leaves
  const byMech = [base, inh].map((m) => D.candidateSensitivities(m.problem, m.params, cond));
  check("sensitivities computed for both mechanisms", byMech.every((x) => x.ok));
  const idx = cond.times.map((_, i) => i);
  const sigma = D.sigmaVector(["P"], [byMech.map((e) => e.run)], { rel: 0.02 });
  const sep = D.separationAt(byMech, idx, ["P"], sigma, D.pairList(2))[0];
  check("the screen sits between zero and the raw difference", sep.projected >= 0 && sep.projected <= sep.raw + 1e-9,
    `projected ${sep.projected.toFixed(2)} of raw ${sep.raw.toFixed(2)}`);
  const v = D.verifySet([base, inh], [{ ...cond, measured: ["P"] }], sigma, { nStarts: 2, maxIter: 30, anchor: false });
  const worstFull = Math.min(...v.rows.filter((r) => r.ok).map((r) => r.lambda));
  // the screen is the linearised version of the refit: they should agree to well within the raw
  // difference, which is what the screen exists to discount
  check("the screen agrees with a full refit, far below the raw difference",
    Math.abs(sep.projected - worstFull) <= 0.05 * sep.raw + 1e-3 && sep.projected < 0.5 * sep.raw,
    `screen ${sep.projected.toFixed(3)}, refit ${worstFull.toFixed(3)}, raw ${sep.raw.toFixed(1)}`);
}

{
  // constants drawn from the region the collected data cannot rule out must still fit that data
  const r = D.drawParams(base.train, base.params, { nDraws: 6, rand: D.makeRand(5) });
  check("draws come back", r.draws.length > 0, `${r.info.accepted}/${r.info.tried} accepted, ${r.info.mode}`);
  const obj = E.createObjective(base.train, {});
  const worst = Math.max(...r.draws.map((p) => obj(base.train.fitIndex.map((i) => p[i]))));
  check("every draw still fits the data already collected", worst <= r.info.threshold * (1 + 1e-9),
    `worst SSE ${worst.toExponential(3)} vs threshold ${r.info.threshold.toExponential(3)}`);
  check("the threshold is above the best fit", r.info.threshold > r.info.sseMin);
}

// ---------------------------------------------------------------- 4. sampling times

{
  // two mechanisms that agree early and part late: the chosen times should go where they part
  const long = { ...cond, tEnd: 600, times: D.evenTimes(600, 120), measured: ["P"] };
  const runs = [base, inh].map((m) => D.simulateConditions(m.problem, m.params, [long])[0]);
  const sigma = D.sigmaVector(["P"], [runs], { rel: 0.02 });
  const chosen = D.optimizeTimeIndices(runs, ["P"], sigma, 8, { keepEnd: true });
  const even = D.evenIndices(long.times.length, 8);
  const lam = (idx) => {
    let L = 0;
    for (const i of idx) { const d = (runs[0].P[i] - runs[1].P[i]) / sigma.P; L += d * d; }
    return L;
  };
  check("placed sampling times separate at least as well as even spacing", lam(chosen) >= lam(even) - 1e-9,
    `placed ${lam(chosen).toFixed(0)} vs even ${lam(even).toFixed(0)}`);
  check("the number of sampling times is respected", chosen.length === 8, String(chosen.length));
  check("t = 0 and the end of the run are kept", chosen[0] === 0 && chosen[chosen.length - 1] === long.times.length - 1);
}

// ---------------------------------------------------------------- 5. the greedy set

{
  // three mechanisms: experiment 0 splits pair 0 only, experiment 1 splits pair 1 only,
  // experiment 2 is a weak all-rounder. One experiment can never separate every pair.
  const pool = [
    { cond: { label: "splits pair 0" }, lambda: [100, 0, 0] },
    { cond: { label: "splits pair 1" }, lambda: [0, 100, 0] },
    { cond: { label: "weak all-rounder" }, lambda: [5, 5, 5] },
    { cond: { label: "splits pair 2" }, lambda: [0, 0, 100] },
  ];
  const sets = D.greedySet(pool, 3, 4, { allowRepeat: true });
  check("one experiment cannot separate all three pairs", sets[0].worst <= 5, `worst ${sets[0].worst}`);
  check("the set grows to cover every pair", sets[2].worst >= 100, `three experiments: worst ${sets[2].worst}`);
  const picks = sets[2].picks.map((i) => pool[i].cond.label);
  check("the experiments chosen are complementary, not three of the best single one",
    new Set(picks).size === 3, picks.join(" + "));
  check("a bigger set is never weaker than a smaller one", sets.every((s, i, a) => !i || s.worst >= a[i - 1].worst - 1e-12),
    sets.map((s) => s.worst).join(" -> "));
  const noRepeat = D.greedySet([{ cond: {}, lambda: [10, 10, 10] }], 3, 3, { allowRepeat: false });
  check("replicates can be switched off", noRepeat.length === 1, `${noRepeat.length} set(s) from one candidate`);
  const repeat = D.greedySet([{ cond: {}, lambda: [10, 10, 10] }], 3, 3, { allowRepeat: true });
  check("and switched on, a replicate doubles the separation", close(repeat[1].worst, 20, 1e-12), String(repeat[1].worst));
}

// ---------------------------------------------------------------- 6. round trip to the Data tab

{
  const withAdds = {
    y0: { A: 0.12, B: 0.2, cat: 0.008, P: 0 }, volumeMl: 30,
    adds: [{ t: 90, volMl: 0.5, species: [{ name: "A", mmol: 1.2 }] }, { t: 180, volMl: 0.4, species: [{ name: "cat", mmol: 0.05 }] }],
    tEnd: 400, times: D.evenTimes(400, 9), measured: ["P"], label: "trip",
  };
  const cols = ["A", "B", "P", "cat"];
  const csv = D.templateCsv(withAdds, cols);
  const table = E.parseCsv(csv, "design_1.csv");
  check("the template has the designed sampling times", table.nrows === D.designExperiment(cols, withAdds).times.length, `${table.nrows} rows`);
  check("the template carries the loading in its first row",
    close(table.data.A[0], 0.12, 1e-12) && close(table.data.cat[0], 0.008, 1e-12));
  check("later rows are left empty to be filled in", Number.isNaN(table.data.A[1]));

  // the additions JSON must be the shape the Data tab reads, and must mean the same thing
  const json = D.additionsJson(withAdds);
  const prepped = E.prepareReAdditions(json, 0);
  check("the plan's additions parse as Data tab re-additions", prepped.events.length === 2);
  check("the volume each addition goes into compounds the same way",
    Number(String(json[0][0].rct_volume_ml)) === 30 && Number(String(json[1][0].rct_volume_ml)) === 30.5,
    `${json[0][0].rct_volume_ml} then ${json[1][0].rct_volume_ml}`);

  // simulate the design directly, and again the way the app would after the file is loaded
  const direct = D.simulateConditions(inh.problem, inh.params, [withAdds])[0];
  const viaData = E.buildProblem(E.makeMechanism("Inhibition", EXAMPLE.editorRows.Inhibition),
    [{ name: "design_1.csv", table }], [{ file: "design_1.csv", events: prepped.events }], ["P"]);
  const back = E.simulateProblem(viaData, inh.params, {})[0];
  let worst = 0;
  direct.P.forEach((v, i) => { worst = Math.max(worst, Math.abs(v - back.P[i]) / Math.max(1e-9, Math.abs(v))); });
  check("the designed run simulates identically once it is back on the Data tab", worst < 1e-9, `largest relative difference ${worst.toExponential(2)}`);
}

// ---------------------------------------------------------------- 7. the whole run

{
  const res = D.runDesign({
    mechs: [base, inh].map((m) => ({ ...m })), trainProblems: [base.train, inh.train],
    template: { y0: { A: 0.1, B: 0.15, cat: 0.01, P: 0 }, volumeMl: 30, adds: [], tEnd: 300, measured: ["P"] },
    knobs: [{ kind: "conc", species: "B", lo: 0.02, hi: 0.6, log: true }, { kind: "tEnd", lo: 120, hi: 900 }],
    measured: ["P"], measureChoices: [["P"], ["A", "B", "P"]],
    noise: { rel: 0.02 }, nCandidates: 24, nRobust: 5, nVerify: 2, nDraws: 4,
    maxExperiments: 3, nPoints: 10, timePlacement: "optimized", seed: 11,
  }, () => {});
  check("a full run returns ranked candidates", res.candidates.length === 5, `${res.candidates.length} scored of ${res.screened}`);
  check("candidates are ranked best first", res.candidates.every((c, i, a) => !i || a[i - 1][res.rankBy] >= c[res.rankBy] - 1e-9));
  check("sets are built up to the number asked for", res.sets.length === 3 && res.sets[2].size === 3);
  check("a larger set never separates less", res.sets.every((s, i, a) => !i || s.worst >= a[i - 1].worst - 1e-9));
  check("the set the user would run is among those refitted", res.verify.some((v) => v.size === 3), res.verify.map((v) => v.size).join(","));
  check("every refitted set reports a dBIC per pair", res.verify.every((v) => v.byPair.every((p) => Number.isFinite(p.dBic))));
  check("sampling times come back with each designed run", res.sets[0].conds.every((c) => c.times.length === 10));
  check("the species breakdown is reported", res.candidates[0].bySpecies && Object.keys(res.candidates[0].bySpecies).length > 1);
  check("draws were used and recorded", res.haveDraws && res.draws.every((d) => d && d.accepted >= 0));
  const rerun = D.runDesign({
    mechs: [base, inh].map((m) => ({ ...m })), trainProblems: [base.train, inh.train],
    template: { y0: { A: 0.1, B: 0.15, cat: 0.01, P: 0 }, volumeMl: 30, adds: [], tEnd: 300, measured: ["P"] },
    knobs: [{ kind: "conc", species: "B", lo: 0.02, hi: 0.6, log: true }, { kind: "tEnd", lo: 120, hi: 900 }],
    measured: ["P"], measureChoices: [["P"], ["A", "B", "P"]],
    noise: { rel: 0.02 }, nCandidates: 24, nRobust: 5, nVerify: 2, nDraws: 4,
    maxExperiments: 3, nPoints: 10, timePlacement: "optimized", seed: 11,
  }, () => {});
  check("the same seed gives the same design", JSON.stringify(rerun.sets.map((s) => s.conds)) === JSON.stringify(res.sets.map((s) => s.conds)));
}

// ---------------------------------------------------------------- 8. refusals

{
  let msg = "";
  try {
    D.runDesign({ mechs: [base], trainProblems: [base.train], template: { y0: {}, tEnd: 10, measured: ["P"] }, knobs: [], manual: [] });
  } catch (e) { msg = e.message; }
  check("one mechanism is refused with a reason", /two fitted mechanisms/.test(msg), msg);
  msg = "";
  try {
    D.runDesign({ mechs: [base, inh], trainProblems: [], template: { y0: {}, tEnd: 10, measured: ["P"] }, knobs: [], manual: [] });
  } catch (e) { msg = e.message; }
  check("no candidate conditions is refused with a reason", /no candidate conditions/.test(msg), msg);
}

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
