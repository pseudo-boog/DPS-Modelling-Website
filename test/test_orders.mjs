// Orders tab: rates, fits and rate ratios against the numpy/scipy reference analysis of the synthetic DPS and
// OFAT runs in make_orders_ref.py (ref/orders/expected_*.json), plus edge cases.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as E from "../engine.js";
import * as O from "../orders.js";

const REF = fileURLToPath(new URL("./ref/orders", import.meta.url));
const read = (p) => fs.readFileSync(path.join(REF, p), "utf8");
let fails = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`); if (!ok) fails++; };
const close = (a, b, rel, abs = 0) => Math.abs(a - b) <= Math.max(rel * Math.abs(b), abs);

const load = (stem) => {
  const table = E.parseCsv(read(stem + ".csv"), stem + ".csv");
  const raPath = path.join(REF, stem + "_re_add.json");
  const raw = fs.existsSync(raPath) ? E.parsePyJson(fs.readFileSync(raPath, "utf8")) : [];
  const events = O.additionEvents(raw.length ? E.prepareReAdditions(raw, 0).events : []);
  return { name: stem, table, events };
};
// the script's analysis: rate from product formation; ArBr and PhMgBr measured, Cat charged; [I] = product
const SPEC = {
  rate: { species: "Prod", sign: 1 },
  terms: [{ species: "ArBr", source: "measured" }, { species: "PhMgBr", source: "measured" }, { species: "Cat", source: "charged" }],
  binders: [{ species: "Prod", source: "measured" }],
  minRate: 2e-5, minConc: 2e-3, minInhib: 1e-3, window: 2, // the reference analysis' thresholds (M, min)
};
const MODEL = { power: "power", power_inh: "pow:Prod", sat_inh: "sat:Prod" };

// 1. linear algebra
{
  const A = [[1, 2, 3], [4, 5, 6.5], [7, 8.5, 9], [1, 0, 1], [2, 2, 2]];
  const { U, s, V } = O.svd(A);
  let worst = 0;
  for (let i = 0; i < A.length; i++) for (let j = 0; j < 3; j++) {
    let v = 0; for (let k = 0; k < 3; k++) v += U[i][k] * s[k] * V[j][k];
    worst = Math.max(worst, Math.abs(v - A[i][j]));
  }
  check("SVD reconstructs the matrix", worst < 1e-12, worst.toExponential(1));
  const fit = O.lstsq([[1, 0], [1, 1], [1, 2], [1, 3]], [1, 3, 5, 7.2]);
  check("least squares on a line", close(fit.beta[0], 0.96, 1e-12) && close(fit.beta[1], 2.06, 1e-12), fit.beta.join(", "));
}

// 2. rate intervals = the reference's, run by run
const refIv = JSON.parse(read("expected_intervals.json"));
for (const [stem, want] of Object.entries(refIv)) {
  const f = load(stem);
  const rows = O.rateIntervals(f.table, f.events, SPEC).filter((r) => r.used);
  let worst = 0;
  const same = rows.length === want.length;
  if (same) rows.forEach((r, i) => [r.t, r.R, r.x[0], r.x[1], r.x[2], r.b[0]].forEach((v, q) => { worst = Math.max(worst, Math.abs(v - want[i][q]) / Math.max(Math.abs(want[i][q]), 1e-12)); }));
  check(`intervals ${stem}`, same && worst < 1e-12, `${rows.length} vs ${want.length}, max rel dev ${worst.toExponential(1)}`);
}

// 3. fits and rate ratios = the reference's (DPS runs on their own, OFAT runs pooled)
const refFits = JSON.parse(read("expected_fits.json"));
const cache = {};
for (const ref of refFits) {
  const res = cache[ref.set] || (cache[ref.set] = O.analyseDataSet(ref.files.map(load), SPEC));
  if (ref.model === "rate_ratio") {
    const rr = res.rateRatio;
    const ok = rr && rr.solved && ref.orders.every((v, i) => close(rr.orders[i], v, 1e-9, 1e-12));
    check(`${ref.set} rate ratio`, ok, rr ? `${rr.orders.map((v) => v.toFixed(4)).join(" ")} vs ${ref.orders.map((v) => v.toFixed(4)).join(" ")}` : "missing");
    continue;
  }
  const fit = res.fits.find((f) => f.model === MODEL[ref.model]);
  const got = [...fit.orders, ...fit.binding.map((b) => b.value)];
  const gse = [...fit.se, ...fit.binding.map((b) => b.se)];
  // saturating inhibition: an iterative fit on both sides (golden section over K here, scipy's trust region there)
  const sat = ref.model === "sat_inh";
  const tol = sat ? 1e-6 : 1e-9;
  const ok = fit.n === ref.n && fit.p === ref.p && close(fit.bic, ref.bic, 1e-9, 1e-9) && close(fit.sse, ref.sse, sat ? 1e-10 : 1e-9)
    && got.every((v, i) => close(v, ref.orders[i], tol, 1e-9)) && gse.every((v, i) => close(v, ref.se[i], tol, 1e-9));
  check(`${ref.set} ${ref.model}`, ok, `orders ${got.map((v) => v.toFixed(4)).join(" ")} (${ref.orders.map((v) => v.toFixed(4)).join(" ")}) BIC ${fit.bic.toFixed(3)} (${ref.bic.toFixed(3)})`);
}

// 4. edge cases
{
  // one run without additions: the charged catalyst is constant, so its order is left out (not fitted)
  const f = load("sys1_OFAT_std");
  const res = O.analyseDataSet([f], SPEC);
  const p = res.fits.find((x) => x.model === "power");
  check("single OFAT run: catalyst order not identifiable", p.dropped.includes(2) && Number.isNaN(p.orders[2]) && Number.isFinite(p.orders[0]) && p.p === 3, `dropped ${p.dropped}`);
  check("single OFAT run: no rate-ratio solution", res.rateRatio === null);
  // no inhibitor: only the power law
  const r2 = O.analyseDataSet([f], { ...SPEC, binders: [] });
  check("no inhibitor: power law only", r2.fits.length === 1 && r2.fits[0].model === "power");
  // K -> 0 when the data have no inhibition: simulated power-law data
  const T = [], Pc = [], A = [], B = [];
  let a = 0.1, b = 0.15, pr = 0;
  for (let i = 0; i <= 40; i++) { T.push(i * 2); A.push(a); B.push(b); Pc.push(pr); for (let s = 0; s < 200; s++) { const r = 0.5 * a * b * 0.01; a -= r; b -= r; pr += r; } }
  const tab = { columns: ["time", "A", "B", "P"], nrows: T.length, data: { time: Float64Array.from(T), A: Float64Array.from(A), B: Float64Array.from(B), P: Float64Array.from(Pc) } };
  const spec = { rate: { species: "P", sign: 1 }, terms: [{ species: "A", source: "measured" }, { species: "B", source: "measured" }], binders: [{ species: "P", source: "measured" }], minRate: 0, minConc: 0, minInhib: 0 };
  const rs = O.analyseDataSet([{ name: "sim", table: tab, events: [] }], spec);
  const sat = rs.fits.find((x) => x.model === "sat:P");
  const pw = rs.fits.find((x) => x.model === "power");
  check("no inhibition in the data: saturating model costs BIC over the power law", sat.bic > pw.bic, rs.fits.map((x) => `${x.model} ${x.bic.toFixed(1)}`).join(", "));
  check("no inhibition in the data: K small or -> 0", sat.binding[0].limit === "zero" || sat.binding[0].value < 1, `K ${sat.binding[0].value} ${sat.binding[0].limit}`);
  check("finite differences of A·B data give orders near 1, 1", Math.abs(pw.orders[0] - 1) < 0.05 && Math.abs(pw.orders[1] - 1) < 0.05, pw.orders.map((v) => v.toFixed(3)).join(", "));
  // rate ratio needs as many additions as orders
  const d1 = load("sys1_DPS");
  const rr = O.rateRatioOrders(d1.table, d1.events, { ...SPEC, terms: [...SPEC.terms, { species: "Prod", source: "measured" }] });
  check("rate ratio with fewer additions than orders is not solved", !rr.solved && /needs 4 additions/.test(rr.problem), rr.problem);
  // charged concentration follows dilution and added amounts
  const ev = O.additionEvents([[{ species: "cat", rct_volume_ml: 30, added_vol_ml: 0.3, mmol: 0.06, time_re_add: "111" }, { species: "A", rct_volume_ml: 30, added_vol_ml: 0.5, mmol: 1, time_re_add: "111" }]].map((e) => e));
  const prepared = O.additionEvents(E.prepareReAdditions([[{ species: "cat", rct_volume_ml: 30, added_vol_ml: 0.3, mmol: 0.06, time_re_add: "111" }, { species: "A", rct_volume_ml: 30, added_vol_ml: 0.5, mmol: 1, time_re_add: "111" }]], 0).events);
  const c = O.chargedConcentration(0.01, prepared, "cat", 120);
  check("charged catalyst after a two-species addition", close(c, (0.01 * 30 + 0.06) / 30.8, 1e-14), `${c}`);
  check("charged value before the addition is unchanged", O.chargedConcentration(0.01, ev, "cat", 100) === 0.01);
  // defaults: product found by name, consumed species otherwise
  const cands = O.orderCandidates([d1]);
  check("candidates: Cat is charged only, the others measured", cands.find((x) => x.species === "Cat").measured === false && cands.filter((x) => x.measured).length === 3);
  check("default rate species: Prod formed", JSON.stringify(O.defaultRateSpecies(cands)) === JSON.stringify({ species: "Prod", sign: 1 }));
  const noP = O.orderCandidates([{ table: { ...d1.table, columns: ["time", "ArBr", "PhMgBr", "Cat"] }, events: d1.events }]);
  check("default rate species without a product: consumption of a substrate", O.defaultRateSpecies(noP).sign === -1, JSON.stringify(O.defaultRateSpecies(noP)));
}

// 5. rate windows, automatic thresholds, several species binding the catalyst
{
  const f = load("sys1_DPS");
  const rows = O.rateIntervals(f.table, f.events, { ...SPEC, window: 3 });
  const T = f.table.data.time, P = f.table.data.Prod;
  const r0 = rows[0], idx = [0, 1, 2];
  const tm = (T[0] + T[1] + T[2]) / 3, pm = (P[0] + P[1] + P[2]) / 3;
  const slope = idx.reduce((a, i) => a + (T[i] - tm) * (P[i] - pm), 0) / idx.reduce((a, i) => a + (T[i] - tm) ** 2, 0);
  check("window of 3 samples: least-squares slope and mean concentration", close(r0.R, slope, 1e-12) && close(r0.x[0], (f.table.data.ArBr[0] + f.table.data.ArBr[1] + f.table.data.ArBr[2]) / 3, 1e-12) && r0.n === 3);
  check("windows never contain an addition", rows.every((r) => r.reason.startsWith("spans") || !f.events.some((e) => r.t0 < e.t && e.t <= r.t1)));
  check("neighbouring windows share their end sample", rows.filter((r) => !r.reason.startsWith("spans")).slice(0, 4).every((r, i, a) => i === 0 || r.t0 === a[i - 1].t1));
  // automatic thresholds don't depend on units: mM and seconds give the same orders as M and minutes
  const auto = { ...SPEC, minRate: "", minConc: "", minInhib: "" };
  const scaled = { ...f.table, data: { ...f.table.data, time: f.table.data.time.map((v) => v * 60) } };
  for (const c of ["ArBr", "PhMgBr", "Prod", "Cat"]) scaled.data[c] = f.table.data[c].map((v) => v * 1000);
  const ev2 = O.additionEvents(E.prepareReAdditions(E.parsePyJson(fs.readFileSync(path.join(REF, "sys1_DPS_re_add.json"), "utf8")).map((e) => e.map((x) => ({ ...x, mmol: Number(x.mmol) * 1000, time_re_add: Number(x.time_re_add) * 60 }))), 0).events);
  const a = O.analyseDataSet([f], auto), b = O.analyseDataSet([{ name: "scaled", table: scaled, events: ev2 }], auto);
  const fa = a.fits.find((x) => x.model === "sat:Prod"), fb = b.fits.find((x) => x.model === "sat:Prod");
  check("automatic thresholds: same intervals and orders in mM and seconds", a.used.length === b.used.length && fa.orders.every((v, i) => close(v, fb.orders[i], 1e-6)) && close(fa.binding[0].value, fb.binding[0].value * 1000, 1e-5),
    `${a.used.length}/${b.used.length} K ${fa.binding[0].value.toFixed(3)} vs ${(fb.binding[0].value * 1000).toFixed(3)}`);
  // two species binding the catalyst: R = k [A][B][cat] / (1 + K_A[A] + K_E[E]) with A + B -> E, K_A = 40, K_E = 15.
  // In one run E = A0 - A, so K_A and K_E can't be told apart; three runs with different A0 and E0, pooled, can.
  const cat = 0.002, k = 30, KA = 40, KE = 15, dt = 0.01;
  const run = (A, Bc, Ec, name) => {
    const tt = [], cols = { A: [], B: [], E: [] };
    for (let i = 0; i <= 60; i++) {
      tt.push(i * 5); cols.A.push(A); cols.B.push(Bc); cols.E.push(Ec);
      for (let s = 0; s < 500; s++) { const r = k * A * Bc * cat / (1 + KA * A + KE * Ec); A -= r * dt; Bc -= r * dt; Ec += r * dt; }
    }
    const table = { columns: ["time", "A", "B", "E", "cat"], nrows: tt.length, data: { time: Float64Array.from(tt), A: Float64Array.from(cols.A), B: Float64Array.from(cols.B), E: Float64Array.from(cols.E), cat: Float64Array.from(tt.map((_, i) => (i ? NaN : cat))) } };
    return { name, table, events: [] };
  };
  const runs = [run(0.1, 0.12, 0, "r1"), run(0.05, 0.12, 0.06, "r2"), run(0.15, 0.2, 0, "r3")];
  const spec2 = { rate: { species: "E", sign: 1 }, terms: [{ species: "A", source: "measured" }, { species: "B", source: "measured" }], binders: [{ species: "A", source: "measured" }, { species: "E", source: "measured" }], minRate: "", minConc: "", minInhib: "", window: 3 };
  const r2 = O.analyseDataSet(runs, spec2);
  const all = r2.fits.find((x) => x.model === "sat:all");
  const ids = r2.fits.map((x) => x.model).join(", ");
  check("binder models: power, × [E]^d, each K alone, both together", ids === "power, pow:E, sat:A, sat:E, sat:all", ids);
  check("both binders together fit best", all.delta === 0, r2.fits.map((x) => `${x.model} ${x.bic.toFixed(0)}`).join(", "));
  check("both binders: orders and K's recovered", Math.abs(all.orders[0] - 1) < 0.05 && Math.abs(all.orders[1] - 1) < 0.05 && Math.abs(all.binding[0].value / KA - 1) < 0.1 && Math.abs(all.binding[1].value / KE - 1) < 0.1,
    `A ${all.orders[0].toFixed(3)} B ${all.orders[1].toFixed(3)} K_A ${all.binding[0].value.toFixed(1)} ± ${all.binding[0].se.toFixed(1)} K_E ${all.binding[1].value.toFixed(1)} ± ${all.binding[1].se.toFixed(1)}`);
}

// 6. nested models are never worse than the models they contain: ÷ (1 + K[X]) is the power law at K = 0, and
// ÷ (1 + Σ K[X]) contains each binder alone. A binder that is also an order term makes K -> ∞ the same as the
// power law too, so the sum of squares has the power law's value at both ends of the K range.
{
  const ms = (s) => ({ species: s, source: "measured" }), ch = (s) => ({ species: s, source: "charged" });
  let checked = 0, worse = [];
  for (const stem of ["sys1_DPS", "sys2_DPS", "sys3_DPS2"]) {
    const f = load(stem);
    for (const binders of [["ArBr"], ["Prod"], ["PhMgBr", "Prod"], ["ArBr", "PhMgBr", "Prod"]]) for (const window of [2, 3]) {
      const spec = { rate: { species: "Prod", sign: 1 }, terms: [ms("ArBr"), ms("PhMgBr"), ch("Cat")], binders: binders.map(ms), minRate: "", minConc: "", minInhib: "", window };
      const res = O.analyseDataSet([f], spec);
      const pw = res.fits.find((x) => x.model === "power");
      for (const ft of res.fits) {
        if (!Number.isFinite(ft.sse)) continue;
        checked++;
        if (ft.sse > pw.sse * (1 + 1e-9)) worse.push(`${stem} ${binders} w${window} ${ft.model} vs power`);
        if (ft.model === "sat:all") for (const one of res.fits.filter((x) => x.kind === "sat" && x.model !== "sat:all")) if (ft.sse > one.sse * (1 + 1e-9)) worse.push(`${stem} ${binders} w${window} all vs ${one.model}`);
      }
    }
  }
  check("no fit is worse than a model it contains (power law, single binders)", worse.length === 0, `${checked} fits${worse.length ? ": " + worse.slice(0, 3).join("; ") : ""}`);
}

// 7. runs without additions in the mechanism fitting (OFAT): no events in the model, simulation runs
{
  const f = load("sys1_OFAT_std");
  const m = E.makeMechanism("base", [{ rct: "ArBr + Cat -> c1" }, { rct: "c1 + PhMgBr -> c2" }, { rct: "c2 -> Prod + Cat" }]);
  const sb = E.buildSbString(m, []);
  check("no additions: model has no events", !/at\(|event_/.test(sb));
  const prob = E.buildProblem(m, [{ name: f.name, table: f.table }], [], ["ArBr", "PhMgBr", "Prod"]);
  check("no additions: problem has no events, catalyst from the first row", prob.experiments[0].events.length === 0 && prob.experiments[0].y0[prob.species.indexOf("Cat")] === 0.001);
  const obj = E.createObjective(prob)(prob.fit.map(() => 1));
  check("no additions: objective is finite", Number.isFinite(obj), String(obj));
  // a "Time (min)" header is taken as the time column when asked
  const t = E.parseCsv("Time (min),A\n0,1\n1,0.5\n", "x.csv", { timeAlias: true });
  check("time column alias", t.columns[0] === "time" && t.renamedTime === "Time (min)" && t.data.time[1] === 1);
  let threw = false;
  try { E.parseCsv("Time (min),A\n0,1\n", "x.csv"); } catch { threw = true; }
  check("without the alias option a time column is still required (desktop rule)", threw);
}

// 8. fitting to the concentration curves, and catalyst deactivation: A + B -> P with R = k [A][B][cat], where
// the catalyst is lost by d[cat]/dt = -kd [P][cat]; A is added again half way. The late loss of rate is hard to
// see in rates between samples; the integrated rate law picks it up.
{
  const ms = (s) => ({ species: s, source: "measured" }), ch = (s) => ({ species: s, source: "charged" });
  let seed = 7;
  const noise = () => { seed = (seed * 16807) % 2147483647; return (seed / 2147483647 - 0.5) * 2; };
  const sim = (kd, name, A0 = 0.1, B0 = 0.2) => {
    const k = 2, cat0 = 0.005, dt = 0.05, tAdd = 600;
    let A = A0, B = B0, P = 0, c = cat0;
    const tt = [], cols = { A: [], B: [], P: [] };
    for (let i = 0; i <= 60; i++) {
      const t = i * 20;
      tt.push(t); cols.A.push(A * (1 + 0.003 * noise())); cols.B.push(B * (1 + 0.003 * noise())); cols.P.push(P + 0.0003 * noise());
      for (let s = 0; s < 400; s++) { const r = k * A * B * c; A -= r * dt; B -= r * dt; P += r * dt; c -= kd * P * c * dt; if (Math.abs(t + (s + 1) * dt - tAdd) < dt / 2) A += 0.1; }
    }
    const table = { columns: ["time", "A", "B", "P", "cat"], nrows: tt.length, data: { time: Float64Array.from(tt), A: Float64Array.from(cols.A), B: Float64Array.from(cols.B), P: Float64Array.from(cols.P), cat: Float64Array.from(tt.map((_, i) => (i ? NaN : cat0))) } };
    const events = O.additionEvents([[{ species: "A", rct_volume_ml: 30, added_vol_ml: 0, mmol: 3, time_re_add: String(tAdd) }]]);
    return { name, table, events };
  };
  const spec = { rate: { species: "P", sign: 1 }, terms: [ms("A"), ms("B"), ch("cat")], binders: [], deactivators: [ms("P")], minRate: "", minConc: "", minInhib: "", window: 2, fitTo: "curves" };
  const ids = O.orderModels(spec).map((m) => m.id).join(", ");
  check("deactivation models: power law, power law + deactivation", ids === "power, power+d", ids);
  const kd = 0.5;
  const res = O.analyseDataSet([sim(kd, "deact")], spec);
  const pw = res.fits.find((x) => x.model === "power"), pd = res.fits.find((x) => x.model === "power+d");
  check("curve fit: mode and one fitted value per measured point", res.mode === "curves" && pd.curve && pd.fitted.length === pd.points.length && pd.n === 61);
  check("curve fit: deactivation is chosen over the power law", pd.delta === 0 && pw.delta > 10, `ΔBIC power ${pw.delta.toFixed(1)}`);
  check("curve fit, one run: kd recovered", Math.abs(pd.deactivation[0].value / kd - 1) < 0.2, `kd ${pd.deactivation[0].value.toPrecision(3)} ± ${pd.deactivation[0].se.toPrecision(2)}`);
  // in one run [A] and [B] move together, so their orders need runs with other starting amounts, pooled
  const pool = O.analyseDataSet([sim(kd, "r1"), sim(kd, "r2", 0.15, 0.4), sim(kd, "r3", 0.2, 0.12)], spec);
  const pp = pool.fits.find((x) => x.model === "power+d"), d = pp.deactivation[0];
  check("curve fit, three runs pooled: orders and kd recovered", pp.delta === 0 && Math.abs(pp.orders[0] - 1) < 0.05 && Math.abs(pp.orders[1] - 1) < 0.05 && Math.abs(d.value / kd - 1) < 0.05,
    `A ${pp.orders[0].toFixed(3)} B ${pp.orders[1].toFixed(3)} kd ${d.value.toPrecision(3)} ± ${d.se.toPrecision(2)}`);
  check("curve fit: rates of the fitted model are given at each point", pd.rates && pd.rates.length === pd.n && pd.rates.every((v) => v > 0));
  // without deactivation the extra parameter isn't worth it, and the nested fit is never worse
  const res0 = O.analyseDataSet([sim(0, "none")], spec);
  const pw0 = res0.fits.find((x) => x.model === "power"), pd0 = res0.fits.find((x) => x.model === "power+d");
  check("curve fit, no deactivation: the power law is chosen", pw0.delta === 0, `ΔBIC +d ${pd0.delta.toFixed(2)}, kd ${pd0.deactivation[0].value.toPrecision(2)}`);
  check("curve fit: power law + deactivation is never worse than the power law", pd0.sse <= pw0.sse * (1 + 1e-9) && pd.sse <= pw.sse * (1 + 1e-9));
  // the same data fitted to rates still works (and reports rate mode)
  const rr = O.analyseDataSet([sim(kd, "deact")], { ...spec, fitTo: "rates" });
  check("rate fit with deactivation models runs", rr.mode === "rates" && rr.fits.every((f) => Number.isFinite(f.bic)), rr.fits.map((f) => `${f.model} Δ${f.delta.toFixed(1)}`).join(", "));
}

// 9. off-cycle loss of the catalyst: cat + E -> cat1 (k1), cat1 + A -> cat + P (k2), cat1 <=> catX + L (k3, kr3),
// catX -> dead (k4). The loss is from cat1, so it competes with A (κ = k3/k2) and free L reverses it (Krev = kr3/k4).
{
  const ms = (s) => ({ species: s, source: "measured" }), ch = (s) => ({ species: s, source: "charged" });
  const k1 = 23.3, k2 = 21, k4 = 0.102;
  const sim = (name, E0, A0, L0, { k3 = 0.0279, kr3 = 2.46, kself = 0, cat0 = 0.005 } = {}) => {
    let y = [E0, A0, cat0, 0, 0, 0, L0]; // E A cat cat1 P catX L
    const f = ([E, A, c, c1, , cX, L]) => { const r1 = k1 * c * E, r2 = k2 * c1 * A, r3 = k3 * c1 - kr3 * cX * L; return [-r1, -r2, r2 - r1 - kself * c, r1 - r2 - r3 - kself * c1, r2, r3 - k4 * cX, r3]; };
    const N = 25, sub = 500, dt = 125 / (N - 1) / sub, tt = [], cols = { E: [], A: [], P: [] };
    for (let i = 0; i < N; i++) {
      tt.push(i * sub * dt); cols.E.push(y[0]); cols.A.push(y[1]); cols.P.push(y[4]);
      for (let s = 0; s < sub; s++) { const a = f(y), b = f(y.map((v, q) => v + a[q] * dt / 2)); y = y.map((v, q) => v + b[q] * dt); }
    }
    const one = (v) => Float64Array.from(tt, (_, i) => (i ? NaN : v));
    return { name, events: [], table: { columns: ["time", "E", "A", "P", "cat", "L"], nrows: N, data: { time: Float64Array.from(tt), E: Float64Array.from(cols.E), A: Float64Array.from(cols.A), P: Float64Array.from(cols.P), cat: one(cat0), L: one(L0) } } };
  };
  const four = (o = {}) => [sim("r1", 0.5, 0.5, 0.01, o), sim("r2", 0.5, 0.75, 0.015, o), sim("r3", 0.5, 0.75, 0, o), sim("r4", 0.75, 0.5, 0, o)];
  const spec = { rate: { species: "P", sign: 1 }, terms: [ms("E"), ms("A"), ch("cat")], binders: [ms("E"), ms("A")], deactivators: [], selfDecay: true, competitors: [ms("A")], reversers: [ch("L")], catalyst: "cat", minRate: "", minConc: "", minInhib: "", window: 2, fitTo: "curves" };
  const ids = O.orderModels({ ...spec, binders: [] }).map((m) => m.id).join(", ");
  check("off-cycle loss models", ids === "power, power+self, power+via:A, power+self+rev, power+via:A+rev", ids);
  const res = O.analyseDataSet(four(), spec), f = res.fits.find((x) => x.model === "sat:all+via:A+rev"), d = f.deactivation[0];
  const next = Math.min(...res.fits.filter((x) => x !== f && Number.isFinite(x.delta)).map((x) => x.delta));
  check("off-cycle loss: the loss that competes with A and is reversed by L is chosen", f.delta === 0 && next > 10, `next model ΔBIC ${next.toFixed(0)}`);
  check("off-cycle loss: orders, κ = k3/k2 and Krev = kr3/k4 recovered", Math.abs(f.orders[0] - 1) < 0.05 && Math.abs(f.orders[1] - 1) < 0.05 && Math.abs(d.kappa / (0.0279 / k2) - 1) < 0.1 && Math.abs(f.reversal[0].value / (2.46 / k4) - 1) < 0.3, // Krev comes out low: catX takes 1/k4 = 10 time units to build up
    `E ${f.orders[0].toFixed(3)} A ${f.orders[1].toFixed(3)} κ ${d.kappa.toPrecision(3)} (${(0.0279 / k2).toPrecision(3)}) Krev ${f.reversal[0].value.toFixed(1)} (${(2.46 / k4).toFixed(1)})`);
  const self = O.analyseDataSet(four({ k3: 0, kr3: 0, kself: 0.02 }), spec), sb = self.fits.find((x) => x.delta === 0), sf = self.fits.find((x) => x.model === "sat:all+self");
  check("a catalyst lost on its own: spontaneous loss is chosen and kd recovered", sb.model.startsWith("sat:all+self") && Math.abs(sf.deactivation[0].value / 0.02 - 1) < 0.1, `${sb.model}, kd ${sf.deactivation[0].value.toPrecision(3)}`);
  // runs that differ by 1-2% in catalyst loading (weighing, or noise on the first row) give no catalyst order
  const uneven = [0.00505, 0.00494, 0.00502, 0.00498].map((cat0, i) => { const r = four()[i]; r.table.data.cat[0] = cat0; return r; });
  const pu = O.analyseDataSet(uneven, { ...spec, selfDecay: false, competitors: [], reversers: [], binders: [] }).fits[0];
  check("nearly equal catalyst loadings count as constant", pu.dropped.includes(2) && Number.isNaN(pu.orders[2]));
  const rates = O.analyseDataSet(four(), { ...spec, fitTo: "rates" });
  check("rate fits say that competing loss needs the curve", /curve/.test(rates.fits.find((x) => x.model === "power+via:A").problem) && rates.fits.some((x) => x.delta === 0));
}

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
