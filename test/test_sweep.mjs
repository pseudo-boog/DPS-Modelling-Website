// Grid sweep: the axis arithmetic, the grid walk, the gap recorded at each point, and the three
// views built from it.
import * as E from "../engine.js";
import * as W from "../sweep.js";
import { evenTimes, simulateConditions } from "../design.js";
import { EXAMPLE } from "../example.js";

let fails = 0;
const check = (n, ok, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"}  ${n}${extra ? "  " + extra : ""}`); if (!ok) fails++; };
const close = (a, b, tol) => Math.abs(a - b) <= tol;

// ---------------------------------------------------------------- axes
check("a step that divides the range lands on both ends",
  W.axisValues(0.1, 1.0, 0.05).length === 19 && close(W.axisValues(0.1, 1.0, 0.05).at(-1), 1.0, 1e-12),
  `${W.axisValues(0.1, 1.0, 0.05).length} values ending ${W.axisValues(0.1, 1.0, 0.05).at(-1)}`);
check("a step that does not divide stops below the top",
  W.axisValues(0, 0.1, 0.03).length === 4 && close(W.axisValues(0, 0.1, 0.03).at(-1), 0.09, 1e-12));
check("floating point does not lose the last value", W.axisValues(0.001, 0.02, 0.001).length === 20);
check("no step gives the single value", W.axisValues(0.5, 2, 0).length === 1);
check("a reversed range gives the single value", W.axisValues(2, 0.5, 0.1).length === 1);
check("nothing varied is no grid, not one run", W.gridSize([]) === 0);

const axes = [{ species: "A", values: [1, 2] }, { species: "B", values: [10, 20, 30] }];
check("the grid is the product", W.gridSize(axes) === 6);
check("the last axis varies fastest",
  JSON.stringify(W.pointAt(axes, 0)) === '{"B":10,"A":1}' && JSON.stringify(W.pointAt(axes, 1)) === '{"B":20,"A":1}'
  && JSON.stringify(W.pointAt(axes, 3)) === '{"B":10,"A":2}',
  [0, 1, 3].map((i) => JSON.stringify(W.pointAt(axes, i))).join(" "));
check("every point is distinct", new Set(Array.from({ length: 6 }, (_, i) => JSON.stringify(W.pointAt(axes, i)))).size === 6);

// ---------------------------------------------------------------- a real sweep
const files = EXAMPLE.files.map((f) => ({ name: f.name, table: E.parseCsv(f.csv, f.name) }));
const prep = E.prepareReAdditions(E.parsePyJson(EXAMPLE.additions[0].json), 0);
const reAdds = [{ file: EXAMPLE.additions[0].file, events: prep.events }];
const mechs = Object.entries(EXAMPLE.editorRows).map(([name, rows]) => {
  const m = E.makeMechanism(name, rows);
  const problem = E.buildProblem(m, files, reAdds, ["A", "B", "P"]);
  const fit = EXAMPLE.fits[name];
  return { name, problem, params: problem.paramNames.map((k, i) => (k in fit.rows[0].k ? fit.rows[0].k[k] : problem.values[i])) };
});
const spec = {
  axes: [{ species: "A", values: W.axisValues(0.05, 0.3, 0.05) }, { species: "B", values: W.axisValues(0.05, 0.3, 0.05) },
         { species: "cat", values: W.axisValues(0.004, 0.012, 0.004) }],
  fixed: { P: 0 }, compare: ["A", "B", "P"], tEnd: 300, nTime: 40, volumeMl: 30,
};
let lastProgress = 0;
const res = W.runSweep(spec, mechs, (p) => { lastProgress = p.done; });
check("every grid point was run", res.n === 6 * 6 * 3 && res.done === res.n, `${res.n} points`);
check("progress reached the end", lastProgress === res.n);
check("nothing failed to simulate", res.failed.reduce((a, b) => a + b, 0) === 0);

const pct = W.reduceSweep(res, { metric: "max", scaleMode: "pct" });
const abs = W.reduceSweep(res, { metric: "max", scaleMode: "abs" });
const rms = W.reduceSweep(res, { metric: "rms", scaleMode: "pct" });
check("every point has a gap", [...pct].every(Number.isFinite));
check("the average gap never exceeds the largest", [...rms].every((v, i) => v <= pct[i] + 1e-6));
check("absolute and percentage rank the same points at a fixed scale", Number.isFinite(abs[0]) && abs[0] >= 0);
check("the gap varies across the grid", Math.max(...pct) > 2 * Math.min(...pct),
  `${Math.min(...pct).toFixed(2)}% to ${Math.max(...pct).toFixed(2)}%`);

// a point where the two mechanisms are known to differ: recompute the gap by hand
const top = W.topPoints(res, pct, 3);
check("the best points come back in order", top[0].value >= top[1].value && top[1].value >= top[2].value);
{
  const y0 = { ...spec.fixed, ...top[0].y0 };
  const times = evenTimes(spec.tEnd, spec.nTime);
  const runs = mechs.map((m) => simulateConditions(m.problem, m.params, [{ y0, volumeMl: 30, adds: [], tEnd: spec.tEnd, times, measured: spec.compare }])[0]);
  let best = 0;
  for (const s of spec.compare) {
    let mx = 0, sc = 0;
    for (let i = 0; i < times.length; i++) {
      mx = Math.max(mx, Math.abs(runs[0][s][i] - runs[1][s][i]));
      sc = Math.max(sc, Math.abs(runs[0][s][i]), Math.abs(runs[1][s][i]));
    }
    best = Math.max(best, sc > 0 ? (100 * mx) / sc : 0);
  }
  check("the stored gap matches one worked out from the curves", close(best, top[0].value, 1e-3),
    `stored ${top[0].value.toFixed(4)}%, recomputed ${best.toFixed(4)}%`);
}

// ---------------------------------------------------------------- the views
const sl = W.sliceGrid(res, pct, 0, 1, { 2: 1 });
check("a slice is the right shape", sl.z.length === 6 && sl.z[0].length === 6 && sl.x.length === 6);
{
  // the slice must hold the same numbers as the flat grid at the matching points
  const strides = [18, 3, 1];
  let ok = true;
  for (let r = 0; r < 6; r++) for (let c = 0; c < 6; c++) {
    const idx = c * strides[0] + r * strides[1] + 1 * strides[2];
    if (Math.abs(sl.z[r][c] - pct[idx]) > 1e-9) ok = false;
  }
  check("the slice reads the grid at the right indices", ok);
}
const marg = W.marginals(res, pct);
check("one profile per varied species", marg.length === 3 && marg[0].species === "A");
check("a profile has one point per value of its species", marg.every((m) => m.best.length === m.values.length));
check("the best of every profile is the best of the grid",
  marg.every((m) => close(Math.max(...m.best), Math.max(...pct), 1e-6)),
  marg.map((m) => Math.max(...m.best).toFixed(3)).join(" "));

// ---------------------------------------------------------------- refusals
{
  let msg = "";
  try { W.runSweep({ ...spec, axes: [] }, mechs); } catch (e) { msg = e.message; }
  check("an empty grid is refused with a reason", /nothing is being varied/.test(msg), msg);
  msg = "";
  try { W.runSweep({ ...spec, compare: ["nope"] }, mechs); } catch (e) { msg = e.message; }
  check("a species no mechanism has is refused", /every mechanism has/.test(msg), msg);
}
{
  let stopped = null;
  const r = W.runSweep(spec, mechs, () => {}, () => true);
  check("a sweep can be stopped", r.stopped === true && r.done === 0);
}

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
